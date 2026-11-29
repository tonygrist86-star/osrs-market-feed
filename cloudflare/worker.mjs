import { rankMarket, rollingHour } from "./ranking.mjs";

const upstream = "https://prices.runescape.wiki/api/v2/osrs";
const agent = "OSRS market snapshot (GitHub: tonygrist86-star/osrs-market-feed)";
const intervals = { latest: 1, "5m": 5, "1h": 60, mapping: 1440 };
const aliases = { "/": "latest", "/latest": "latest", "/5m": "5m", "/1h": "1h", "/mapping": "mapping" };
const minuteMs = 60_000;
const fiveSeconds = 300;

async function readWiki(route) {
  const reply = await fetch(`${upstream}/${route}`, {
    headers: { "User-Agent": agent, Accept: "application/json" }, signal: AbortSignal.timeout(8000),
  });
  if (!reply.ok) throw new Error(`HTTP ${reply.status}`);
  const body = (await reply.text()).trim();
  const data = JSON.parse(body);
  return { body, data };
}

async function authorized(request, secret) {
  const header = request.headers.get("Authorization");
  if (!secret || !header?.startsWith("Bearer ") || header.length > 512) return false;
  const encoder = new TextEncoder();
  const a = await crypto.subtle.digest("SHA-256", encoder.encode(header.slice(7)));
  const b = await crypto.subtle.digest("SHA-256", encoder.encode(secret));
  return crypto.subtle.timingSafeEqual(a, b);
}

function response(body, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    const object = env.MARKET.getByName("osrs");
    if (path === "/refresh") {
      if (request.method !== "POST") return response({ error: "POST required" }, 405);
      if (!env.MARKET_REFRESH_TOKEN) return response({ error: "Manual refresh disabled" }, 503);
      if (!await authorized(request, env.MARKET_REFRESH_TOKEN)) return response({ error: "Unauthorized" }, 401);
      return object.fetch("https://market.internal/refresh", { method: "POST" });
    }
    if (request.method !== "GET") return response({ error: "GET required" }, 405);
    const readRoutes = { "/api/prices": "/latest", "/api/opportunities": "/opportunities", "/api/health": "/status" };
    if (Object.hasOwn(readRoutes, path)) {
      if (!await authorized(request, env.MARKET_READ_TOKEN)) return response({ error: "Unauthorized" }, 401);
      return object.fetch(new URL(readRoutes[path], "https://market.internal"));
    }
    if (path === "/health") return new Response("OSRS Market Feed Online", { headers: { "Content-Type": "text/plain" } });
    if (path !== "/status" && path !== "/snapshot" && !Object.hasOwn(aliases, path)) {
      return response({ error: "Unknown route" }, 404);
    }
    return object.fetch(new URL(path, "https://market.internal"));
  },

  async scheduled(event, env) {
    const result = await env.MARKET.getByName("osrs").fetch("https://market.internal/refresh", {
      method: "POST", headers: { "Scheduled-Time": String(event.scheduledTime) },
    });
    // Keep the existing five-minute backup publication and scanner trigger.
    if (result.status !== 409 && Math.floor(event.scheduledTime / minuteMs) % 5 === 0 && env.GITHUB_TOKEN) {
      const dispatch = await fetch(
        "https://api.github.com/repos/tonygrist86-star/osrs-market-feed/actions/workflows/market-update.yml/dispatches",
        { method: "POST", headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, "User-Agent": agent,
          Accept: "application/vnd.github+json", "Content-Type": "application/json",
          "X-GitHub-Api-Version": "2022-11-28" }, body: '{"ref":"main"}', signal: AbortSignal.timeout(8000) },
      );
      if (!dispatch.ok) throw new Error(`Backup dispatch HTTP ${dispatch.status}`);
    }
    if (!result.ok && result.status !== 409) throw new Error(`Market refresh HTTP ${result.status}`);
  },
};

export class MarketSnapshot {
  constructor(context) {
    this.storage = context.storage;
    this.running = false;
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/refresh") {
      if (this.running) return response({ status: "refresh_in_progress" }, 409);
      this.running = true;
      try { return await this.refresh(request); }
      finally { this.running = false; }
    }
    if (path === "/status") {
      const status = await this.storage.get("status");
      const now = Date.now();
      const newest = status?.rolling?.window_starts?.at(-1);
      const endAge = newest === undefined ? null : Math.floor(now / 1000 - newest - fiveSeconds);
      return response({ ...status, rolling: { ...status?.rolling, window_count: status?.rolling?.window_starts?.length ?? 0,
        latest_window_end_age_seconds: endAge, usable: Boolean(status?.rolling?.complete && endAge >= 0 && endAge <= 600) },
        feeds: Object.fromEntries(Object.keys(intervals).map(route => {
        const entry = status?.feeds?.[route];
        return [route, entry ? { fetched_at: entry.fetchedAt, window_start: entry.window,
          download_age_seconds: Math.floor((now - Date.parse(entry.fetchedAt)) / 1000),
          window_age_seconds: entry.window ? Math.floor(now / 1000 - entry.window) : null } : null];
      })) });
    }
    if (path === "/opportunities") {
      const rankings = await this.storage.get("rankings");
      if (!rankings || Date.now() - Date.parse(rankings.scanned_at) > 150_000 ||
          rankings.validation === "rejected") return response({ error: "Fresh rankings unavailable" }, 503);
      return response(rankings);
    }
    if (path === "/snapshot") {
      const entries = await this.storage.get([...Object.keys(intervals), "rolling"]);
      const latest = entries.get("latest");
      if (!Object.keys(intervals).every(key => entries.has(key))) return response({ error: "Snapshot warming up" }, 503);
      const feeds = Object.keys(intervals).map(key => `${JSON.stringify(key)}:${entries.get(key).body}`);
      if (entries.get("rolling")) feeds.push(`"rolling_1h":${JSON.stringify(entries.get("rolling"))}`);
      return new Response(`{"source":"OSRS Wiki API v2","refreshed":${JSON.stringify(latest.fetchedAt)},${feeds.join(",")}}`,
        { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    }
    const route = aliases[path];
    const entry = await this.storage.get(route);
    if (!entry) return response({ error: "Snapshot unavailable" }, 503);
    const body = route === "latest"
      ? `{"source":"OSRS Wiki API v2","refreshed":${JSON.stringify(entry.fetchedAt)},${entry.body.slice(1)}`
      : entry.body;
    return new Response(body, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store",
      "X-Market-Snapshot": "scheduled-v1" } });
  }

  async refresh(request) {
    const now = Date.now();
    const minute = Math.floor(now / minuteMs);
    const scheduled = Number(request.headers.get("Scheduled-Time"));
    if (scheduled && Math.floor(scheduled / minuteMs) !== minute) {
      return response({ status: "late_schedule_skipped" }, 409);
    }
    const status = await this.storage.get("status") ?? { runs: [], attempted: {} };
    if (status.last_attempt_minute >= minute) return response({ status: "already_attempted" }, 409);
    if (status.last_attempt_at && now - status.last_attempt_at < (scheduled ? 40_000 : 60_000)) {
      return response({ status: "refresh_cooldown" }, 409);
    }
    status.last_attempt_minute = minute;
    status.last_attempt_at = now;
    const due = Object.entries(intervals).filter(([route, period]) => {
      const previous = status.attempted[route];
      return previous === undefined || Math.floor(previous / period) < Math.floor(minute / period)
        || (status.pending?.includes(route) && minute - previous >= (route === "mapping" ? 15 : route === "1h" ? 5 : 2));
    });
    for (const [route] of due) status.attempted[route] = minute;
    // Persist the lease before I/O so a restart cannot repeat upstream requests this minute.
    await this.storage.put("status", status);
    const outcomes = await Promise.all(due.map(async ([route, period]) => {
      try {
        const { body, data } = await readWiki(route);
        const aggregate = route === "5m" || route === "1h";
        if (body.length > 1_500_000 || (route === "mapping" ? !Array.isArray(data)
          : !data.data || Array.isArray(data.data) || typeof data.data !== "object")
          || (aggregate && !Number.isInteger(data.timestamp))) {
          throw new Error("Invalid upstream payload");
        }
        const previous = aggregate ? await this.storage.get(route) : null;
        if (aggregate && (data.timestamp % (period * 60) !== 0 || data.timestamp + period * 60 > now / 1000)) {
          throw new Error("Upstream window is unaligned or incomplete");
        }
        if (previous && data.timestamp < previous.window) throw new Error("Upstream window regressed");
        const expected = Math.floor(minute / period) * period * 60 - period * 60;
        return { route, pending: aggregate && data.timestamp < expected, value: {
          body, fetchedAt: new Date().toISOString(), window: data.timestamp ?? null,
        } };
      } catch (error) { return { route, error: error.message }; }
    }));
    const errors = Object.fromEntries(outcomes.filter(result => result.error).map(result => [result.route, result.error]));
    const run = { minute: new Date(minute * minuteMs).toISOString(),
      scheduled_at: scheduled ? new Date(scheduled).toISOString() : null,
      completed_at: new Date().toISOString(), latest_ok: !errors.latest, errors };
    status.runs = [...status.runs, run].slice(-30);
    status.pending = [...new Set([
      ...(status.pending ?? []).filter(route => !due.some(([name]) => name === route)),
      ...outcomes.filter(result => result.pending || (result.error && result.route !== "latest"))
        .map(result => result.route),
    ])];
    status.feeds ??= {};
    for (const { route, value } of outcomes) {
      if (value) status.feeds[route] = { fetchedAt: value.fetchedAt, window: value.window };
    }
    const changed = Object.fromEntries(outcomes.filter(r => r.value).map(r => [r.route, r.value]));
    const entries = await this.storage.get(Object.keys(intervals));
    const feed = route => JSON.parse((changed[route] ?? entries.get(route))?.body ?? "null");
    const previousWindows = status.rolling?.window_starts ?? [];
    try {
      const latest = feed("latest");
      const five = feed("5m");
      const mapping = feed("mapping");
      const rolling = five ? await this.updateRolling(five, previousWindows, changed, status, now) : null;
      if (latest && five && mapping) {
        const rankings = rankMarket({ latest, five, official: feed("1h"), rolling, mapping,
          fetchedAt: (changed.latest ?? entries.get("latest")).fetchedAt }, Math.floor(Date.now() / 1000));
        changed.rankings = rankings;
        status.ranking = { scanned_at: rankings.scanned_at, validation: rankings.validation,
          hourly_source: rankings.hourly_source, candidates: rankings.total_candidates,
          items_screened: rankings.mapped_items_screened };
        run.ranking = status.ranking;
      }
    } catch (error) {
      errors.ranking = error.message;
    }
    await this.storage.put({ ...changed, status });
    const expired = previousWindows.filter(stamp => !status.rolling?.window_starts.includes(stamp));
    if (expired.length) await this.storage.delete(expired.map(stamp => `five:${stamp}`));
    console.log(JSON.stringify(run));
    return response(run, errors.latest ? 502 : 200);
  }

  async updateRolling(five, previous, changed, status, now) {
    const end = five.timestamp + fiveSeconds;
    if (!Number.isInteger(five.timestamp) || five.timestamp % fiveSeconds !== 0 ||
        now / 1000 < end || now / 1000 - end > 600) return null;
    const current = changed["5m"];
    const key = stamp => `five:${stamp}`;
    const expected = Array.from({ length: 12 }, (_, i) => five.timestamp - (11 - i) * fiveSeconds);
    const known = new Set(previous.filter(stamp => expected.includes(stamp)));
    if (!known.has(five.timestamp)) {
      changed[key(five.timestamp)] = current ?? { body: JSON.stringify(five) };
      known.add(five.timestamp);
    }
    const failures = status.rolling?.backfill_errors ?? {};
    const retry = Object.fromEntries(expected.filter(stamp => !known.has(stamp) && failures[stamp])
      .map(stamp => [stamp, failures[stamp]]));
    const missing = expected.filter(stamp => !known.has(stamp) && now - (retry[stamp]?.attempted_at ?? 0) >= 300_000);
    // Recover at most two gaps per minute, with no historical calls when the ring is complete.
    await Promise.all(missing.slice(-2).map(async stamp => {
      try {
        const { body, data } = await readWiki(`5m?timestamp=${stamp}`);
        if (data.timestamp !== stamp || !data.data || Array.isArray(data.data) ||
            typeof data.data !== "object" || !Object.keys(data.data).length || body.length > 1_500_000) {
          throw new Error("Wiki did not return the requested completed window");
        }
        known.add(stamp);
        changed[key(stamp)] = { body };
        delete retry[stamp];
      } catch (error) {
        retry[stamp] = { attempted_at: now, error: error.message };
      }
    }));
    const windowStarts = expected.filter(stamp => known.has(stamp));
    const same = windowStarts.length === previous.length && windowStarts.every((stamp, i) => stamp === previous[i]);
    status.rolling = { window_starts: windowStarts, complete: windowStarts.length === 12, backfill_errors: retry };
    if (same) return (await this.storage.get("rolling")) ?? null;
    const priorKeys = windowStarts.map(key).filter(name => !changed[name]);
    const saved = priorKeys.length ? await this.storage.get(priorKeys) : new Map();
    changed.rolling = rollingHour(windowStarts.map(stamp => JSON.parse(
      (changed[key(stamp)] ?? saved.get(key(stamp))).body)), Math.floor(now / 1000));
    return changed.rolling;
  }
}
