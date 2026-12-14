# WTFscan

**WTF happened to your coin?** WTFscan helps Solana traders see who was buying and selling during a price move, how concentrated that activity was, and how much of the requested window the data actually covers.

[Live product](https://wtfscan.fun/) · [Long Tail hackathon · Analytics, Data & Media](https://superteam.fun/earn/listing/long-tail-analytics-data-and-media-with-coingecko-data)

## What you can do

- **Discover a move.** Browse the latest completed scans and a curated feed of unusual activity across Solana DEX pools. Open the recorded event at its original analysis window.
- **Explain the activity.** Paste a Solana mint and select 5M, 15M, 1H, 4H or 24H. Compare completed price candles with observed token-wide buy and sell flow, then drill down by wallet group or inspect the top contributors on Solscan.
- **Inspect holder evidence.** Explore concentration, estimated entry valuation, conviction, portfolio allocation and PnL for up to 30 eligible holder authorities. Each estimate has its own evidence and coverage.
- **Share what you found.** Export separate 2400 × 1350 Flow and Holder cards with coverage notes. Flow links can retain a saved snapshot and Holder links open the Holder section directly.

## Product screenshots

Captured from the running release in Chromium using the offline fixture demo. The displayed values are test data.

| Discovery | Flow Intelligence |
| --- | --- |
| ![WTFscan discovery showing Latest Scans and Trending](docs/screenshots/discovery.png) | ![WTFscan Flow showing a token’s price, swap timeline and wallet groups](docs/screenshots/flow.png) |

| Holder Intelligence | Share preview |
| --- | --- |
| ![WTFscan Holder showing six evidence metrics and allocation](docs/screenshots/holder.png) | ![WTFscan share dialog previewing a Holder PNG](docs/screenshots/share.png) |

## How CoinGecko API is used

CoinGecko on-chain data drives the product. The discovery scanner uses Solana pool discovery and completed pool OHLCV to identify unusual price and volume changes. The analysis backend joins token and pool metadata with token-level indexed trades, token-wide rolling volume and selected-pool USD candles. Holder Intelligence uses ranked holders and wallet trading and portfolio endpoints when the provider has coverage. Requests run server-side with paging, caching and pacing. Endpoint availability depends on the operator’s CoinGecko API access.

Discovery, Flow Intelligence, price and flow charts, and Holder Intelligence link to CoinGecko alongside the data. Share previews link to CoinGecko and live-data PNGs carry the source credit. Holder views and exports also credit Helius for Solana evidence. [Powered by CoinGecko API](https://www.coingecko.com/en/api) · [API documentation](https://docs.coingecko.com/) · [Attribution guide](https://brand.coingecko.com/resources/attribution-guide)

## How Solana is used

A Solana mint identifies each analysis. The engine orients swaps by the mint’s input and output legs and aggregates indexed trades by wallet across Solana pools. Finalized Solana account and transaction data queried through Helius help resolve token-account authorities, check indexed wallet age and verify eligible Pump.fun and Raydium LaunchLab launches. The interface links to token and wallet records on Solscan. The product uses read-only chain data and requires no wallet connection or signature.

## Architecture

| Location | Responsibility |
| --- | --- |
| `frontend/` | React, TypeScript and Vite UI with Lightweight Charts, evidence tooltips and client-side PNG rendering |
| `src/capital-flow.ts`, `supabase/functions/_shared/` | Portable engine, CoinGecko client, indexed trade normalization, wallet grouping, coverage and timelines |
| `supabase/functions/` | Supabase Edge Functions for Flow analysis, Holder Intelligence, public feed, scanner and launch verification |
| `supabase/migrations/` | PostgreSQL schema, job leases, caches, access controls, provider pacing and retention logic |
| `tests/`, `src/*.test.ts`, `scripts/` | Offline browser fixtures, unit tests, PostgreSQL regression tests and an optional live CLI |

## Methodology and limits

Flow begins with observed buys, sells and net USD flow for swaps of at least $10. It deduplicates indexed swaps, retains measurable volume with unknown wallet attribution and publishes the first observation before optional enrichment. Each swap belongs to one primary wallet group. Labels describe evidence in the observed data. For example, Volume Makers reflect repeated high-turnover patterns with limited directional exposure.

Price uses completed USD candles for one selected pool. Flow uses indexed swaps across pools for the selected mint. Sampled results are labeled, missing intervals are shown as unknown, and observed totals are never extrapolated. Solana and provider indexes can omit activity. Wallet groups do not identify people or prove trading intent. Holder entry valuations and PnL can be estimates, and the holder snapshot has its own capture time. Observed swap flow cannot measure external capital inflows or establish what caused a price move.

## Run locally

### Offline product demo

Requires Node.js 24 or newer and npm. The demo uses the actual frontend with deterministic local API responses and needs zero keys or provider calls.

```sh
git clone https://github.com/wtfscan/wtfscan.fun.git
cd wtfscan.fun
npm ci
npm run review -- --mode demo
```

Open [the local homepage](http://127.0.0.1:4182/). To try both intelligence sections and share cards, open [the example token](http://127.0.0.1:4182/token/7iHdTKm2KJVmkJm5WgNmLubLvfbUzQFoYdUYhx7K5QeA?window=24H). The screenshot data and browser test fixtures run locally.

### Local backend with your own API access

Install the Supabase CLI and have Docker running. Use a CoinGecko API key with access to the on-chain endpoints you want to exercise. For optional Solana enrichment, supply your own Helius key and enable the corresponding flags in `.env.local`. Set `WTFSCAN_HOLDER_MODE=public` in that local file to allow on-demand Holder requests. Supabase injects the local server credentials into the functions. Keep provider keys out of client variables and Git.

```sh
cp .env.example .env.local
# Edit .env.local and supply your own server-side keys for live calls.
supabase start
supabase functions serve --env-file .env.local
```

Run `npm run dev` in another terminal and open the Vite URL. It uses the local Supabase gateway by default. To build for another backend, set the public `VITE_WTFSCAN_API_BASE` before running `npm run build`. Background worker endpoints stay unscheduled in this setup. For a standalone provider-backed CLI analysis, run `npm run analyze -- SOLANA_MINT 15M` with a real mint in place of `SOLANA_MINT`.

### Verify the release

```sh
npm test
npm run typecheck
npm run build
npx playwright install chromium
npm run test:e2e
```

For the database checks, put PostgreSQL 17 client and server tools on your PATH and run `bash scripts/test-database.sh`. The script initializes its own temporary PostgreSQL cluster, applies the migrations and runs database regression suites with local test data. For Edge Function type checks, use Deno 2.

```sh
deno check supabase/functions/{analysis,feed,scanner,early-buyers-worker,holder-intelligence}/index.ts
```

## Hackathon scope

WTFscan was built during the December 1–15, 2026 Long Tail hackathon. Work started on December 4 with CoinGecko feasibility checks and the wallet-flow engine. The hackathon build added progressive Flow analysis, Solana launch and wallet verification, unusual-activity discovery, Holder Intelligence and the Flow and Holder sharing experience released December 14. This release packages that working product for independent review.

## Rights and credits

WTFscan source is available for inspection and hackathon evaluation. Third-party components remain subject to their existing terms, including [Inter](frontend/public/Inter-OFL.txt) and the [Lightweight Charts license](frontend/public/lightweight-charts-LICENSE.txt) and [notice](frontend/public/lightweight-charts-NOTICE.txt). The visual refinement credits Damir Sokolovsky’s *unslop* design method (CC BY 4.0). [Unslop](https://github.com/heydamir/unslop)
