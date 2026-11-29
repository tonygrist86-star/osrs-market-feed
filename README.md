# osrs-market-feed
Automated OSRS Grand Exchange market data

## Cloudflare publisher

The Worker configuration in `cloudflare/wrangler.jsonc` targets the existing
`osrs-market-v2` service. The one-minute trigger refreshes Wiki v2 latest
prices. Five-minute and hourly data follow their window boundaries, with
bounded retries if a window arrives late. Mapping refreshes daily.

`GET /latest`, `/5m`, `/1h`, and `/mapping` serve the stored feeds.
`GET /snapshot` returns one coherent bundle for the scanner.
`GET /status` reports download and window ages and the last 30 refresh attempts.
The original `GET /health` remains a simple connectivity check.
`POST /refresh` requires the `MARKET_REFRESH_TOKEN` Worker secret and shares
the same Durable Object lock and cooldown as cron. Keep that secret and the
existing `GITHUB_TOKEN` in Cloudflare secrets.

The existing GitHub backup and scanner workflow is dispatched every five
minutes. It imports a fresh Cloudflare bundle when available and can rebuild
the backup from Wiki v2 if Cloudflare is unavailable. Item transaction ages
come from `highTime` and `lowTime`, which can be older than the download.
GE Tracker is a manual browser comparison while its public API is disabled.
## Live rankings and read-only API

The Cloudflare Worker screens the full item mapping every scheduled minute. Wiki
prices, completed five-minute data and hourly data retain separate refresh cadences.
If the official hour is stale, the scanner can use 12 consecutive, completed Wiki
five-minute buckets. It sums observed quantities and weights prices separately for
each side. Repeated snapshots do not add volume. During warm-up or recovery, the
Worker requests at most two missing historical buckets per minute. Equipment still
needs recent trades and adequate observed volume on both sides.

Use HTTPS GET with `Authorization: Bearer <market-read-token>` for
[prices](https://osrs-market-v2.tony-grist86.workers.dev/api/prices),
[opportunities](https://osrs-market-v2.tony-grist86.workers.dev/api/opportunities),
and [health](https://osrs-market-v2.tony-grist86.workers.dev/api/health).
This token is separate from the manual refresh credential. The market endpoint
returns public market inputs and market-only rankings. The private dashboard monitor
applies observed fill speeds and realized margins, with a GitHub backup if the live
ranking is unavailable. GE Tracker remains a manual cross-check.
