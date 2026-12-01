import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { rollingHour, rankMarket } from "./ranking.mjs";

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 6_000_000 }).trim();
const file = (rev, name) => git("show", `${rev}:data/${name}`);
const commits = git("log", "-n", "34", "--format=%H", "--", "data/5m.json").split(/\s+/).reverse();
const windows = [];
const stats = { commits: commits.length, completeReplayPoints: 0, baseline: 0, active: 0, overnight: 0 };
for (const rev of commits) {
  const five = JSON.parse(file(rev, "5m.json"));
  const fetchedAt = file(rev, "updated.txt");
  const now = Math.floor(Date.parse(fetchedAt) / 1000);
  windows.push(five);
  const rolling = rollingHour(windows, now);
  if (!rolling) continue;
  const input = { five, rolling, fetchedAt, latest: JSON.parse(file(rev, "latest.json")),
    official: JSON.parse(file(rev, "1h.json")), mapping: JSON.parse(file(rev, "mapping.json")) };
  const result = rankMarket(input, now);
  const withoutHistory = { ...rolling, data: Object.fromEntries(Object.entries(rolling.data)
    .map(([key, row]) => [key, { ...row, history: null }])) };
  assert.deepEqual(result.rankings, rankMarket({ ...input, rolling: withoutHistory }, now).rankings);
  assert(result.shadow_v4.active.every(row => row.estimated_fill_probability === null &&
    ["flat", "rising"].includes(row.market_direction)));
  stats.completeReplayPoints++;
  stats.baseline += result.total_candidates;
  stats.active += result.shadow_v4.active.length;
  stats.overnight += result.shadow_v4.overnight.length;
}
assert(stats.completeReplayPoints > 0, "No complete historical windows captured in this checkout");
console.log(JSON.stringify(stats));
