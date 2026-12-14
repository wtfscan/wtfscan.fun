import { attrs, fields, list, number, text, type Get } from '../_shared/coingecko.ts';
import { launch, network, pool as parsePool } from '../_shared/discovery.ts';
import { historicalHorizon, launchHint } from '../_shared/early-buyers-candidates.ts';
import { iso, windows } from '../_shared/trades.ts';
import { launchpad, positive, valuation } from '../_shared/valuation.ts';
import type { Job, Metadata } from './database.ts';

import { mintAddress } from '../_shared/mint.ts';
export { mintAddress } from '../_shared/mint.ts';

export async function fetchMetadata(get: Get, mint: string): Promise<Metadata | null> {
  const body = await get('token_metadata', network + '/tokens/' + mint, {
    include: 'top_pools', include_inactive_source: true,
  });
  const token = fields(body?.data);
  const attributes = attrs(token);
  if (attributes.address !== mint) return null;
  const poolId = fields(list(fields(fields(token.relationships).top_pools).data)[0]).id;
  const poolAddress = typeof poolId === 'string' && poolId.startsWith('solana_') ? poolId.slice(7) : null;
  const image = text(attributes.image_url);
  const included = list(body?.included);
  const selected = included.find((row) => fields(row).id === poolId);
  const pool = parsePool(selected);
  const hasPool = mintAddress(poolAddress) && pool.address === poolAddress && (pool.base === mint || pool.quote === mint);
  const now = Date.now();
  const timestampAt = (seconds: number | null) => seconds !== null && seconds > 0 && seconds * 1000 <= now ? iso(seconds) : null;
  const observedAt = timestampAt(hasPool ? pool.lastTradeAt : null);
  const tokenLaunch = launch(attributes.launchpad_details);
  const origin = included.flatMap((row) => {
    const curve = parsePool(row);
    return launchpad(curve.dex, curve.base === mint, curve.launch.completed ?? tokenLaunch.completed) ?? [];
  })[0] ?? null;
  const hint = included.map(parsePool).map((curve) => launchHint(mint, curve, Math.floor(now / 1000), historicalHorizon)).find(Boolean);
  const changes = hasPool && pool.base === mint && observedAt ? {
    '5M': pool.windows.m5.change, '15M': pool.windows.m15.change,
    '1H': pool.windows.h1.change, '24H': pool.windows.h24.change,
  } : null;
  const fetchedAt = new Date(now).toISOString();
  // CoinGecko's token-level rolling 24H volume aggregates every indexed pool; it is never a single-pool figure.
  const volume24h = positive(fields(attributes.volume_usd).h24);
  return {
    data: {
      name: text(attributes.name)?.slice(0, 120) ?? null,
      symbol: text(attributes.symbol)?.slice(0, 32) ?? null,
      imageUrl: image?.startsWith('https://') ? image.slice(0, 500) : null,
      pool: hasPool ? poolAddress : null,
      priceUsd: positive(attributes.price_usd),
      priceObservedAt: timestampAt(number(attributes.last_trade_timestamp)),
      valuation: valuation(attributes),
      liquidityUsd: hasPool ? positive(pool.liquidityUsd) : null,
      ...(volume24h !== null && { volume24h: { usd: volume24h, scope: 'token_all_pools' as const, source: 'coingecko' as const, observedAt: fetchedAt } }),
      poolCreatedAt: timestampAt(hasPool ? pool.createdAt : null),
      launchpad: origin,
      ...(hint && { launchHint: hint }),
      rolling: changes ? { mint, pool: poolAddress!, observedAt: fetchedAt, lastTradeAt: observedAt!, changes } : null,
    },
    fetched_at: fetchedAt, expires_at: new Date(now + 86_400_000).toISOString(),
  };
}

export type RollingWindow = '5M' | '15M' | '1H' | '24H';
export type Rolling = { mint: string; pool: string; observedAt: string; lastTradeAt: string;
  changes: Record<RollingWindow, number | null> };
export type ReportedMovement = { changePercent: number; observedAt: string; pool: string };

export function reportedMovement(rolling: Rolling | null | undefined, mint: string, pool: string | null | undefined,
  window: Job['window'], cutoff: number): ReportedMovement | null {
  if (!rolling || !pool || rolling.mint !== mint || rolling.pool !== pool
    || window === '4H' || window === '6H') return null;
  const observed = Date.parse(rolling.observedAt) / 1000;
  const traded = Date.parse(rolling.lastTradeAt) / 1000;
  const change = rolling.changes[window];
  if (!Number.isFinite(observed) || !Number.isFinite(traded) || observed < cutoff - 60 || observed > cutoff + 60
    || traded > observed || traded > cutoff || traded < cutoff - 300
    || change === null || !Number.isFinite(change) || change < -100) return null;
  return { changePercent: change, observedAt: rolling.observedAt, pool };
}

export type JobMarket = { chart: Chart | null; reportedMovement: ReportedMovement | null };

export type Chart = {
  scope: 'single_pool'; pool: string; currency: 'usd'; from: string | null; to: string | null;
  fetchedAt: string; intervalSeconds: number; coverage: 'complete' | 'partial' | 'unavailable';
  changePercent: number | null; candles: number[][];
};

export async function fetchChart(get: Get, job: Job, pool: string): Promise<Chart> {
  const aggregate = windows[job.window] >= 3600 ? 5 : 1;
  const interval = aggregate * 60;
  const to = Math.floor(job.cutoff / interval) * interval;
  const from = to - windows[job.window];
  const expected = (to - from) / interval;
  const body = await get('pool_chart', network + '/pools/' + pool + '/ohlcv/minute', {
    aggregate, before_timestamp: to - 1, limit: expected, currency: 'usd',
    token: job.mint, include_empty_intervals: true,
  });
  return chartFromCandles(body, job, pool);
}

/** Builds the analysis chart from an OHLCV response already in hand; used by the scanner without new requests. */
export function chartFromCandles(body: Awaited<ReturnType<Get>>, job: Pick<Job, 'window' | 'cutoff'>, pool: string,
  fetchedAt = new Date().toISOString()): Chart {
  const aggregate = windows[job.window] >= 3600 ? 5 : 1;
  const interval = aggregate * 60;
  const to = Math.floor(job.cutoff / interval) * interval;
  const from = to - windows[job.window];
  const expected = (to - from) / interval;
  const byTime = new Map<number, number[]>();
  for (const row of list(attrs(body?.data).ohlcv_list)) {
    if (!Array.isArray(row) || row.length !== 6) continue;
    const values = row.map(number);
    if (values.some((value) => value === null)) continue;
    const candle = values as number[];
    if (candle[0] >= from && candle[0] < to && candle[0] % interval === 0
      && candle.slice(1, 5).every((value) => value > 0) && candle[5] >= 0) byTime.set(candle[0], candle);
  }
  const candles = [...byTime.values()].sort((a, b) => a[0] - b[0]);
  const coverage = candles.length === expected ? 'complete' : candles.length ? 'partial' : 'unavailable';
  const change = coverage === 'complete' ? (candles.at(-1)![4] / candles[0][1] - 1) * 100 : null;
  return {
    scope: 'single_pool', pool, currency: 'usd', from: iso(from), to: iso(to), fetchedAt, intervalSeconds: interval,
    coverage, changePercent: Number.isFinite(change) ? change : null, candles,
  };
}
