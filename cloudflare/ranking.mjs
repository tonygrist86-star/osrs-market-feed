const ALLOCATION = { bulk: 4, weapon: 2, armour: 1, flex: 1 };
const weapon = /\b(?:sword|greatsword|longsword|scimitar|rapier|axe|mace|maul|halberd|spear|lance|bow|crossbow|staff|staves|wand|scythe|whip|dagger|fang|claws|voidwaker|blowpipe|chainmace|sceptre|scepter|hasta)\b/i;
const armour = /\b(?:helm|helmet|mask|platebody|platelegs|plateskirt|chestplate|tassets|greaves|cuirass|armour|robe|robes|boots|gloves|gauntlets|shield|buckler|defender|chainbody|chaps|coif)\b/i;
const jewellery = /\b(?:ring|amulet|necklace|bracelet|lightbearer|tormented)\b/i;
const parts = /\b(?:kit|ornament|shard|shards|token|tokens|seed|fragment|pieces|scroll|mould)\b/i;
const positive = n => Number.isFinite(n) && n > 0;
const fresh = (age, limit) => Number.isFinite(age) && age >= 0 && age <= limit;
const round = (n, digits) => Number(n.toFixed(digits));

function describe(values) {
  if (values.length < 6) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const quantile = fraction => sorted[Math.floor((sorted.length - 1) * fraction)];
  const average = values.reduce((sum, n) => sum + n, 0) / values.length;
  return { p10: quantile(0.1), p50: quantile(0.5), p90: quantile(0.9), samples: values.length,
    volatility_pct: average > 0 ? 100 * Math.sqrt(values.reduce((sum, n) => sum + (n - average) ** 2, 0)
      / values.length) / average : null };
}

export function rollingHour(windows, now) {
  const unique = new Map(windows.filter(w => Number.isInteger(w.timestamp) &&
    w.timestamp % 300 === 0 && w.timestamp + 300 <= now).map(w => [w.timestamp, w]));
  const starts = [...unique.keys()].sort((a, b) => a - b).slice(-12);
  if (starts.length !== 12 || starts.some((stamp, i) => stamp !== starts[0] + 300 * i)
      || !fresh(now - starts[11] - 300, 600)) return null;
  const totals = {};
  const matched = {};
  for (const start of starts) for (const [id, row] of Object.entries(unique.get(start).data)) {
    const sum = totals[id] ??= [0, 0, 0, 0];
    if (positive(row.avgHighPrice) && positive(row.highPriceVolume)) {
      sum[0] += row.avgHighPrice * row.highPriceVolume;
      sum[1] += row.highPriceVolume;
    }
    if (positive(row.avgLowPrice) && positive(row.lowPriceVolume)) {
      sum[2] += row.avgLowPrice * row.lowPriceVolume;
      sum[3] += row.lowPriceVolume;
    }
    if (positive(row.avgHighPrice) && positive(row.highPriceVolume) &&
        positive(row.avgLowPrice) && positive(row.lowPriceVolume) && row.avgHighPrice > row.avgLowPrice) {
      (matched[id] ??= []).push([row.avgLowPrice, row.avgHighPrice]);
    }
  }
  return { timestamp: starts[0], window_count: 12, data: Object.fromEntries(Object.entries(totals).map(
    ([id, [highCost, highVolume, lowCost, lowVolume]]) => [id, {
      avgHighPrice: highVolume ? highCost / highVolume : null, highPriceVolume: highVolume,
      avgLowPrice: lowVolume ? lowCost / lowVolume : null, lowPriceVolume: lowVolume,
      history: matched[id]?.length >= 6 ? {
        entry: describe(matched[id].map(pair => pair[0])),
        exit: describe(matched[id].map(pair => pair[1])),
        quoted_spread: describe(matched[id].map(([low, high]) => high - low)),
      } : null,
    }],
  )) };
}

export function rankMarket({ latest, five, official, rolling, mapping, fetchedAt }, now) {
  const officialFresh = fresh(now - official?.timestamp - 3600, 4500);
  const rollingFresh = rolling?.window_count === 12 && fresh(now - rolling.timestamp - 3600, 600);
  const hour = officialFresh ? official : rollingFresh ? rolling : null;
  const hourlySource = officialFresh ? "wiki_hourly" : rollingFresh ? "rolling_12x5m" : null;
  const ready = fresh(now - Math.floor(Date.parse(fetchedAt) / 1000), 150) && fresh(now - five.timestamp - 300, 600);
  const list = [];
  const classes = {};
  const seen = new Set();
  for (const { id, name, limit } of mapping) {
    if (seen.has(id)) continue;
    seen.add(id);
    const kind = parts.test(name) ? "bulk" : weapon.test(name) ? "weapon" :
      armour.test(name) ? "armour" : jewellery.test(name) ? "jewellery" : "bulk";
    const equipment = kind !== "bulk";
    if (equipment) classes[id] = kind;
    if (!ready || !positive(limit)) continue;
    const { high, low, highTime, lowTime } = latest.data[id] ?? {};
    if (!positive(high) || !positive(low) || high <= low ||
        !fresh(now - highTime, 420) || !fresh(now - lowTime, 420)) continue;
    const { avgHighPrice: fh, avgLowPrice: fl, highPriceVolume: hv, lowPriceVolume: lv } = five.data[id] ?? {};
    const volume = Math.min(hv, lv);
    if (!positive(fh) || !positive(fl) || fh <= fl || !positive(volume) || volume < (equipment ? 2 : 10)) continue;
    if (high < fh * 0.98 && low < fl * 0.98) continue;
    const deviation = Math.max(Math.abs(high - fh) / fh, Math.abs(low - fl) / fl);
    if (deviation > 0.05) continue;
    const { avgHighPrice: hh, avgLowPrice: hl, highPriceVolume: hhv, lowPriceVolume: hlv } = hour?.data[id] ?? {};
    const hasHour = [hh, hl, hhv, hlv].every(positive);
    if (equipment && (!hasHour || Math.min(hhv, hlv) < 12)) continue;
    if (!hasHour && volume < 100) continue;
    if (hasHour && (hh <= hl || (fh < hh * 0.97 && fl < hl * 0.97) ||
        Math.abs(fh - hh) / hh > 0.1 || Math.abs(fl - hl) / hl > 0.1)) continue;
    const buy = Math.ceil(Math.max(low, fl, hasHour ? hl : 0));
    const sell = Math.floor(Math.min(high, fh, hasHour ? hh : Infinity));
    const tax = Math.min(5_000_000, Math.floor(sell / 50));
    const net = sell - buy - tax;
    if (net <= 0) continue;
    const quantity = Math.min(limit, Math.floor((equipment ? 35_000_000 : 3_000_000) / buy),
      equipment ? 1 : Math.floor(volume * 0.10));
    if (!quantity) continue;
    const minutes = Math.max(5, quantity / Math.min(lv / 100, hasHour ? hlv / 1200 : Infinity)) +
      Math.max(5, quantity / Math.min(hv / 100, hasHour ? hhv / 1200 : Infinity));
    const gpHour = Math.floor(Math.min(quantity * 60 / minutes, limit / 4) * net);
    if (!gpHour) continue;
    const roi = net / buy * 100;
    const deductions = {};
    if (now - Math.min(highTime, lowTime) >= (equipment ? 300 : 120)) deductions.older_transaction_side = 12;
    if (!hasHour) deductions.hourly_confirmation_missing = 18;
    if (volume < (equipment ? 4 : 100)) deductions.thin_window = 10;
    if (deviation > 0.025) deductions.latest_vs_window_deviation = 12;
    if (roi > 5) deductions.unusually_wide_margin = 10;
    const confidence = 100 - Object.values(deductions).reduce((a, b) => a + b, 0);
    if (confidence < 70) continue;
    const risk = roi > 5 || volume < 100 ? "elevated" : volume >= 1000 && roi <= 3 ? "lower_relative_risk" : "moderate";
    const change = hasHour ? 100 * ((fh + fl) / (hh + hl) - 1) : null;
    list.push({
      id, item: name, market_class: kind, validation: hasHour ? "normal" : "provisional",
      buy, sell, tax_per_item: tax, net_per_item: net, roi_percent: round(roi, 3), buy_limit: limit,
      five_min_high_volume: hv, five_min_low_volume: lv,
      high_trade_age_seconds: now - highTime, low_trade_age_seconds: now - lowTime,
      high_observed_at_unix: highTime, low_observed_at_unix: lowTime, volume_window_start_unix: five.timestamp,
      source: "OSRS Wiki Prices API v2", confidence: confidence >= 90 ? "verified" : "caution",
      confidence_score: confidence, confidence_deductions: deductions, hourly_source: hasHour ? hourlySource : null,
      market_direction: change === null ? "unknown" : change < -1 ? "falling" : change > 1 ? "rising" : "flat",
      five_vs_hour_mid_change_pct: change === null ? null : round(change, 2),
      latest_instant_buy: high, latest_instant_sell: low, five_avg_instant_buy: fh, five_avg_instant_sell: fl,
      hour_avg_instant_buy: hasHour ? hh : null, hour_avg_instant_sell: hasHour ? hl : null,
      latest_window_deviation_pct: round(deviation * 100, 2), modeled_cycle_minutes: round(minutes, 1),
      hour_high_volume: hasHour ? hhv : null, hour_low_volume: hasHour ? hlv : null,
      test_quantity: quantity, test_cost: quantity * buy, estimated_profit: quantity * net,
      modeled_gp_per_hour: gpHour, risk, score: round(gpHour * ({ elevated: 0.35, moderate: 0.7, lower_relative_risk: 1 })[risk] * (hasHour ? 1 : 0.5), 2),
    });
  }
  list.sort((a, b) => b.score - a.score || b.estimated_profit - a.estimated_profit);
  const shadow = list.flatMap(row => {
    const history = rollingFresh ? rolling.data[row.id]?.history : null;
    const maximumAge = row.market_class === "bulk" ? 120 : 300;
    if (!history || !["flat", "rising"].includes(row.market_direction) ||
        Math.max(row.high_trade_age_seconds, row.low_trade_age_seconds) > maximumAge) return [];
    const uncertainty = Math.max(history.entry.volatility_pct, history.exit.volatility_pct,
      history.quoted_spread.volatility_pct);
    const activeScore = row.score * row.confidence_score / 100 / (1 + uncertainty / 100);
    return [{ ...row, history, estimated_fill_probability: null, shadow_active_score: round(activeScore, 2),
      shadow_overnight_score: row.buy <= history.entry.p50
        ? round(activeScore * (row.buy <= history.entry.p10 ? 1 : 0.75), 2) : null }];
  });
  const byScore = (rows, field) => rows.filter(row => row[field] !== null)
    .sort((a, b) => b[field] - a[field]).slice(0, 15);
  return { scanned_at: new Date(now * 1000).toISOString(), hourly_source: hourlySource,
    validation: !ready ? "rejected" : hour ? "normal" : "provisional",
    mapped_items_screened: seen.size, total_candidates: list.length, budget_ceiling: 100_000_000,
    allocation: ALLOCATION, equipment_classes: classes, opportunities: list.slice(0, 50),
    shadow_v4: { active: byScore(shadow, "shadow_active_score"), overnight: byScore(shadow, "shadow_overnight_score"),
      execution_validated: false },
    rankings: { equipment: list.filter(row => row.market_class !== "bulk").slice(0, 50),
      bulk_consumables: list.filter(row => row.market_class === "bulk").slice(0, 50) } };
}
