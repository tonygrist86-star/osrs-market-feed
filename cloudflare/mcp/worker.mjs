import { OAuthProvider } from "@cloudflare/workers-oauth-provider";

const origin = "https://osrs-private-mcp.tony-grist86.workers.dev";
const resource = origin + "/mcp";
const scope = "osrs:read";
const owner = "osrs-owner";
const market = "https://osrs-market-v2.tony-grist86.workers.dev";
const noCache = { "Cache-Control": "no-store" };
const callback = /^https:\/\/chatgpt\.com\/(?:connector_platform_oauth_redirect|connector\/oauth\/[A-Za-z0-9_-]{1,128})$/;
const encode = new TextEncoder();

function json(body, status = 200) {
  return Response.json(body, { status, headers: noCache });
}

async function marketRead(env, path) {
  const response = await env.MARKET.fetch(market + path, {
    method: "GET", headers: { Authorization: `Bearer ${env.MARKET_READ_TOKEN}` },
  });
  if (!response.ok) throw new Error("Market data unavailable");
  return response.json();
}

const schema = (properties = {}, required = []) => ({
  type: "object", properties, required, additionalProperties: false,
});
const items = { type: "array", minItems: 1, maxItems: 10, items: { type: "integer", minimum: 1 } };
const limit = { type: "integer", minimum: 1, maximum: 15, default: 5 };
const definitions = [
  ["market_health", "Read Wiki feed freshness, recent scheduled runs and rolling-hour coverage.", schema()],
  ["latest_item_prices", "Read latest high and low trades and five-minute volume for up to ten OSRS item IDs.", schema({ item_ids: items }, ["item_ids"])],
  ["bulk_rankings", "Read top bulk opportunities with confidence, direction, transaction timestamps and two-sided volume.", schema({ limit })],
  ["equipment_rankings", "Read top equipment opportunities with confidence, direction, transaction timestamps and two-sided volume.", schema({ limit })],
  ["trading_dashboard", "Read the private dashboard snapshot for eight GE slots, inventory and realized profit. Check the snapshot timestamps before relying on it.", schema()],
];
const tools = definitions.map(([name, description, inputSchema]) => ({
  name, description, inputSchema, annotations: { readOnlyHint: true, openWorldHint: true, destructiveHint: false },
}));

async function runTool(name, args, env) {
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Invalid arguments");
  const definition = tools.find(tool => tool.name === name);
  if (!definition || Object.keys(args).some(key => !Object.hasOwn(definition.inputSchema.properties, key))) {
    throw new Error("Unknown tool or argument");
  }
  if (name === "market_health") {
    const status = await marketRead(env, "/api/health");
    return { feeds: status.feeds, rolling: status.rolling, ranking: status.ranking, recent_runs: status.runs?.slice(-5) };
  }
  if (name === "trading_dashboard") {
    const data = await env.OAUTH_KV.get("osrs:dashboard-snapshot", "json");
    if (!data) return { status: "unavailable" };
    const age = Math.floor((Date.now() - Date.parse(data.published_at)) / 1000);
    return { ...data, publication_age_seconds: age, recent_publication: age >= 0 && age <= 1200 };
  }
  if (name === "latest_item_prices") {
    const ids = args.item_ids;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 10 ||
        ids.some(id => !Number.isSafeInteger(id) || id < 1)) throw new Error("Supply 1–10 numeric item IDs");
    const [latest, five] = await Promise.all([marketRead(env, "/api/prices"), marketRead(env, "/5m")]);
    const ageSeconds = Math.floor((Date.now() - Date.parse(latest.refreshed)) / 1000);
    const fiveAge = Math.floor(Date.now() / 1000 - five.timestamp - 300);
    return { source: latest.source, fetched_at: latest.refreshed, latest_snapshot_age_seconds: ageSeconds,
      latest_snapshot_fresh: ageSeconds >= 0 && ageSeconds <= 150,
      volume_window_start_unix: five.timestamp, volume_window_fresh: fiveAge >= 0 && fiveAge <= 600,
      items: [...new Set(ids)].map(id => ({ item_id: id, last_trades: latest.data[id] ?? null,
        five_minute_market: five.data[id] ?? null })) };
  }
  const count = args.limit ?? 5;
  if (!Number.isInteger(count) || count < 1 || count > 15) throw new Error("Supply a limit from 1 to 15");
  const data = await marketRead(env, "/api/opportunities");
  const kind = name === "equipment_rankings" ? "equipment" : "bulk_consumables";
  return { scanned_at: data.scanned_at, validation: data.validation, hourly_source: data.hourly_source,
    rankings: data.rankings[kind].slice(0, count) };
}

const versions = ["2025-03-26", "2025-06-18", "2025-11-25", "2026-07-28"];
async function mcp(request, env, ctx) {
  if (new URL(request.url).pathname !== "/mcp") return json({ error: "Not found" }, 404);
  const callerOrigin = request.headers.get("Origin");
  if (callerOrigin && callerOrigin !== "https://chatgpt.com" && callerOrigin !== origin) {
    return json({ error: "Forbidden origin" }, 403);
  }
  if (!ctx.auth?.scope.includes(scope) || ctx.props?.owner !== owner) return json({ error: "Forbidden" }, 403);
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { ...noCache, Allow: "POST" } });
  const version = request.headers.get("MCP-Protocol-Version");
  if (version && !versions.includes(version)) return json({ error: "Unsupported MCP protocol version" }, 400);
  let message;
  try { message = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
  const reply = result => json({ jsonrpc: "2.0", id: message.id, result });
  const fail = (code, detail) => json({ jsonrpc: "2.0", id: message?.id ?? null, error: { code, message: detail } });
  if (message?.jsonrpc !== "2.0" || typeof message.method !== "string") return fail(-32600, "Invalid Request");
  if (!Object.hasOwn(message, "id")) return new Response(null, { status: 202, headers: noCache });
  switch (message.method) {
    case "initialize":
      return reply({ protocolVersion: versions.includes(message.params?.protocolVersion)
        ? message.params.protocolVersion : "2025-11-25", capabilities: { tools: {} },
        serverInfo: { name: "OSRS Market and Trading", version: "1.0.0" } });
    case "ping": return reply({});
    case "tools/list": return reply({ tools });
    case "tools/call":
      try {
        const data = await runTool(message.params?.name, message.params?.arguments ?? {}, env);
        return reply({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
      } catch (error) {
        return reply({ isError: true, content: [{ type: "text", text: error.message }] });
      }
    default: return fail(-32601, "Method not found");
  }
}

// The same-origin form POST needs its Origin header. Cross-origin redirects still omit the referrer.
const htmlHeaders = { ...noCache, "Content-Type": "text/html; charset=utf-8", "Referrer-Policy": "same-origin",
  "Content-Security-Policy": "default-src 'none'; form-action 'self' https://chatgpt.com; frame-ancestors 'none'; base-uri 'none'",
  "X-Content-Type-Options": "nosniff" };

async function matchesSecret(actual, expected) {
  if (!actual || !expected || actual.length > 128) return false;
  const hashes = await Promise.all([actual, expected].map(value => crypto.subtle.digest("SHA-256", encode.encode(value))));
  return crypto.subtle.timingSafeEqual(hashes[0], hashes[1]);
}

async function consentProof(query, expires, secret) {
  const key = await crypto.subtle.importKey("raw", encode.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, encode.encode(`osrs-consent-v1\n${expires}\n${query}`));
  return Array.from(new Uint8Array(signature), byte => byte.toString(16).padStart(2, "0")).join("");
}

async function publishDashboard(request, env) {
  if (request.method !== "PUT") return json({ error: "Method not allowed" }, 405);
  const header = request.headers.get("Authorization");
  if (!header?.startsWith("Bearer ") || !await matchesSecret(header.slice(7), env.DASHBOARD_PUBLISH_TOKEN)) {
    return json({ error: "Unauthorized" }, 401);
  }
  const raw = await request.text();
  if (raw.length > 100_000) return json({ error: "Snapshot too large" }, 413);
  let data;
  try { data = JSON.parse(raw); } catch { return json({ error: "Invalid snapshot" }, 400); }
  const stamp = Date.parse(data?.published_at);
  if (!(stamp > 0 && stamp <= Date.now() + 60_000) || !Array.isArray(data.slots) || data.slots.length !== 8 ||
      data.slots.some((row, i) => row.slot !== i + 1) || !Array.isArray(data.inventory) ||
      !Number.isSafeInteger(data.realized_profit_gp)) return json({ error: "Invalid snapshot" }, 400);
  const previous = await env.OAUTH_KV.get("osrs:dashboard-snapshot", "json");
  if (previous && Date.parse(previous.published_at) >= stamp) return new Response(null, { status: 204, headers: noCache });
  await env.OAUTH_KV.put("osrs:dashboard-snapshot", raw);
  return new Response(null, { status: 204, headers: noCache });
}

async function authorize(request, env) {
  const url = new URL(request.url);
  if (url.pathname === "/internal/dashboard-snapshot") return publishDashboard(request, env);
  if (url.pathname !== "/authorize") return json({ error: "Not found" }, 404);
  if (!env.MCP_OWNER_CODE) return json({ error: "Authorization unavailable" }, 503);
  if (!["GET", "POST"].includes(request.method)) return json({ error: "Method not allowed" }, 405);
  let auth;
  try { auth = await env.OAUTH_PROVIDER.parseAuthRequest(request); }
  catch { return json({ error: "Invalid authorization request" }, 400); }
  if (!callback.test(auth.redirectUri) || auth.responseType !== "code" ||
      auth.codeChallengeMethod !== "S256" || !auth.codeChallenge || !auth.state ||
      auth.scope.some(requested => requested !== scope)) return json({ error: "Invalid authorization request" }, 400);
  if (request.method === "GET") {
    const expires = Date.now() + 600_000;
    const consent = `${expires}.${await consentProof(url.search, expires, env.MCP_OWNER_CODE)}`;
    return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><title>OSRS read-only access</title>
      <h1>Connect OSRS Market to ChatGPT</h1><p>Allow this connection to read market rankings and your private trading dashboard, including orders, inventory and realized profit.</p>
      <form method="post"><input type="hidden" name="consent" value="${consent}">
      <label>OSRS owner code <input name="owner_code" type="password" required autocomplete="off"></label>
      <button type="submit">Approve read-only access</button></form></html>`,
    { headers: htmlHeaders });
  }
  if (request.headers.get("Origin") !== origin) return json({ error: "Invalid consent origin" }, 403);
  const form = await request.formData().catch(() => null);
  const proof = form?.get("consent");
  const parts = typeof proof === "string" && /^(\d{13})\.([a-f0-9]{64})$/.exec(proof);
  const code = form?.get("owner_code");
  if (!parts || Number(parts[1]) < Date.now() ||
      !await matchesSecret(parts[2], await consentProof(url.search, parts[1], env.MCP_OWNER_CODE))) {
    return json({ error: "Consent expired or invalid. Start a fresh connection from ChatGPT." }, 403);
  }
  if (typeof code !== "string" || !await matchesSecret(code, env.MCP_OWNER_CODE)) return json({ error: "Invalid owner code" }, 403);
  const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
    request: auth, userId: owner, metadata: {}, scope: [scope], props: { owner },
  });
  return new Response(null, { status: 302, headers: { ...noCache, Location: redirectTo,
    "Referrer-Policy": "no-referrer" } });
}

export default new OAuthProvider({
  apiRoute: "/mcp",
  apiHandler: { fetch: mcp },
  defaultHandler: { fetch: authorize },
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/oauth/token",
  clientRegistrationEndpoint: "/oauth/register",
  clientRegistrationCallback: ({ clientMetadata }) => {
    const redirects = clientMetadata.redirect_uris;
    if (!Array.isArray(redirects) || redirects.length !== 1 || !callback.test(redirects[0])) {
      return { code: "invalid_redirect_uri" };
    }
  },
  accessTokenTTL: 900,
  refreshTokenTTL: 30 * 24 * 3600,
  scopesSupported: [scope],
  requiredScopes: [scope],
  resourceMetadata: { resource, authorization_servers: [origin], resource_name: "OSRS Market" },
});
