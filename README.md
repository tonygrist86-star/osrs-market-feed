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
