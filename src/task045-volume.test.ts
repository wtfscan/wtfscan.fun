import { describe, expect, it } from 'vitest';
import { collectTrades, memoryIntervalCache, minimumSwapUsd } from '../supabase/functions/_shared/collect.ts';
import { earlyBuyers } from '../supabase/functions/_shared/cohorts.ts';
import { fetchMetadata } from '../supabase/functions/analysis/market.ts';
import type { Get } from '../supabase/functions/_shared/coingecko.ts';

const mint = 'NV2RYH954cTJ3ckFUpvfqaQXU4ARqqDH3562nFSpump';
const sol = 'So11111111111111111111111111111111111111112';
type Row = { id: string; time: number; usd: number | null };
const row = ({ id, time, usd }: Row) => ({ id, attributes: { block_timestamp: new Date(time * 1000).toISOString(),
  volume_in_usd: usd === null ? null : String(usd), tx_from_address: 'W' + id, from_token_address: sol, to_token_address: mint } });

/** A provider over fixed rows: newest first, 300 per page, honoring from/to/cursor and the strictly-greater floor. */
function provider(rows: Row[], honorFloor = true) {
  const calls: Record<string, unknown>[] = [];
  const get = (async (_label: string, _path: string, query: Record<string, unknown>) => {
    calls.push(query);
    const floor = query.trade_volume_in_usd_greater_than;
    const matching = rows.filter((swap) => swap.time >= Number(query.from) && swap.time <= Number(query.to)
      && (!honorFloor || floor === undefined || (swap.usd !== null && swap.usd > Number(floor)))).sort((a, b) => b.time - a.time);
    const offset = Number(query.cursor ?? 0);
    return { data: matching.slice(offset, offset + 300).map(row), meta: { next_cursor: offset + 300 < matching.length ? String(offset + 300) : null } };
  }) as unknown as Get;
  return { get, calls };
}
const options = (extra = {}) => ({ pages: 48, firstPages: 4, bucketSeconds: 3_600, concurrency: 5, mint, now: 100_000, ...extra });

describe('TASK-045 $10 floor and volume-first collection', () => {
  it('requests the floor from the provider, keeps exactly $10 and re-checks every row locally', async () => {
    const rows: Row[] = [{ id: 'a', time: 1_000, usd: 10 }, { id: 'b', time: 999, usd: 9.999 }, { id: 'c', time: 998, usd: 250 },
      { id: 'd', time: 997, usd: 0.5 }];
    const honest = provider(rows);
    const result = await collectTrades(honest.get, 'p', 0, 1_000, options({ minUsd: minimumSwapUsd }));
    expect(minimumSwapUsd).toBe(10);
    expect(honest.calls[0].trade_volume_in_usd_greater_than).toBe('9.999999');
    expect(result.rows.map((item) => (item as { id: string }).id)).toEqual(['a', 'c']);
    expect(result).toMatchObject({ mode: 'complete', minUsd: 10, significant: null, covered: [[0, 1_000]] });
    // A provider that ignores the floor still yields only qualifying rows; an unpriced row is kept for reporting.
    const loose = await collectTrades(provider([...rows, { id: 'e', time: 996, usd: null }], false).get, 'p', 0, 1_000, options({ minUsd: 10 }));
    expect(loose.rows.map((item) => (item as { id: string }).id)).toEqual(['a', 'c', 'e']);
    // $0 keeps the accepted unfiltered request.
    const plain = provider(rows);
    await collectTrades(plain.get, 'p', 0, 1_000, options());
    expect(plain.calls[0]).not.toHaveProperty('trade_volume_in_usd_greater_than');
  });

  it('covers a dense window volume-first without counting the higher floor as $10 coverage or double counting', async () => {
    // 24H, ~2 swaps per second: far beyond 48 pages at $10. One in ten swaps is $400.
    const rows: Row[] = Array.from({ length: 170_000 }, (_, index) => ({ id: 's' + index, time: 86_400 - Math.floor(index * 86_400 / 170_000),
      usd: index % 10 === 0 ? 400 : 12 }));
    const { get, calls } = provider(rows);
    const result = await collectTrades(get, 'p', 0, 86_400, options({ minUsd: 10, volumeFirst: true }));
    expect(calls.length).toBeLessThanOrEqual(48);
    expect(result.significant).toMatchObject({ minUsd: expect.any(Number) });
    expect(result.significant!.minUsd).toBeGreaterThan(10);
    expect(result.significant!.minUsd).toBeLessThanOrEqual(400);
    const ids = result.rows.map((item) => (item as { id: string }).id);
    expect(new Set(ids).size).toBe(ids.length); // identical records from both layers are one swap
    expect(result.mode).toBe('sampled');
    // Every $400 swap inside a significant span was observed; $10 spans stay the only base coverage.
    const inside = (spans: [number, number][], time: number) => spans.some(([a, b]) => time >= a && time <= b);
    const big = rows.filter((swap) => swap.usd === 400 && inside(result.significant!.covered, swap.time));
    expect(big.length).toBeGreaterThan(5_000);
    expect(big.every((swap) => ids.includes(swap.id))).toBe(true);
    const baseSeconds = result.covered.reduce((sum, [a, b]) => sum + b - a + 1, 0);
    const layerSeconds = result.significant!.covered.reduce((sum, [a, b]) => sum + b - a + 1, 0);
    expect(layerSeconds).toBeGreaterThan(baseSeconds);
    // Observed USD far exceeds what the same 48 pages collect at $10 alone.
    const usd = (list: unknown[]) => list.reduce<number>((sum, item) => sum + Number((item as ReturnType<typeof row>).attributes.volume_in_usd), 0);
    const floorOnly = await collectTrades(provider(rows).get, 'p', 0, 86_400, options({ minUsd: 10 }));
    expect(usd(result.rows)).toBeGreaterThan(2 * usd(floorOnly.rows));
    expect(floorOnly.significant).toBeNull();
  });

  it('keeps quiet windows complete at $10 with no volume-first layer', async () => {
    const rows: Row[] = Array.from({ length: 900 }, (_, index) => ({ id: 'q' + index, time: 86_400 - index * 90, usd: 15 + index }));
    const result = await collectTrades(provider(rows).get, 'p', 0, 86_400, options({ minUsd: 10, volumeFirst: true }));
    expect(result).toMatchObject({ mode: 'complete', significant: null, termination: 'last_page' });
    expect(result.rows).toHaveLength(900);
  });

  it('keys reusable intervals by the collection floor', async () => {
    const cache = memoryIntervalCache();
    const rows: Row[] = Array.from({ length: 2_000 }, (_, index) => ({ id: 'r' + index, time: 3_600 - Math.floor(index * 1.8), usd: 5 + index % 20 }));
    await collectTrades(provider(rows).get, 'p', 0, 3_600, options({ firstPages: 1, bucketSeconds: 300, cache }));
    expect(cache.get(mint, 0, 600, 100_000)).toBeDefined();
    expect(cache.get(mint + ':min10', 0, 600, 100_000)).toBeUndefined();
    const filtered = await collectTrades(provider(rows).get, 'p', 0, 3_600, options({ firstPages: 1, bucketSeconds: 300, cache, minUsd: 10 }));
    expect(filtered.reusedIntervals).toBe(0); // unfiltered intervals are not presented as $10 collections
    expect(cache.get(mint + ':min10', 0, 600, 100_000)?.every((item) => Number(attrs(item)) >= 10)).toBe(true);
  });

  it('never derives Early Buyers membership from a filtered dataset', () => {
    const snapshot = { mint, from: 0, to: 600, minUsd: 10, expiresAt: 1, page: { rows: [row({ id: 'x', time: 0, usd: 50 })], pages: 1, termination: 'last_page' as const } };
    expect(earlyBuyers(snapshot, mint, 0, 600)).toMatchObject({ status: 'unavailable', reason: 'launch_history_filtered' });
  });

  it('reads token-wide 24H volume with scope, source and time, and never a pool figure', async () => {
    const body = (volume?: string) => ({ data: { id: 'solana_' + mint, attributes: { address: mint, name: 'Punch', symbol: 'PUNCH',
      ...(volume !== undefined && { volume_usd: { h24: volume } }) }, relationships: { top_pools: { data: [] } } }, included: [] });
    const get = (volume?: string) => (async () => body(volume)) as unknown as Get;
    const metadata = await fetchMetadata(get('18932492.2868211'), mint);
    expect(metadata?.data.volume24h).toEqual({ usd: 18932492.2868211, scope: 'token_all_pools', source: 'coingecko', observedAt: metadata!.fetched_at });
    expect((await fetchMetadata(get(), mint))?.data).not.toHaveProperty('volume24h');
    expect((await fetchMetadata(get('0'), mint))?.data).not.toHaveProperty('volume24h');
  });
});
const attrs = (item: unknown) => (item as ReturnType<typeof row>).attributes.volume_in_usd;
