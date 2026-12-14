import { describe, expect, it } from 'vitest';
import { collectTrades, type Reference } from '../supabase/functions/_shared/collect.ts';
import { canonicalRow, chunkSegments, covering, databaseStore, decodeRows, encodeRows, type Segment } from '../supabase/functions/_shared/swap-cache.ts';
import { createFlowEngine } from '../supabase/functions/_shared/capital-flow.ts';
import { candleReference, collectionPlan } from '../supabase/functions/analysis/service.ts';
import type { Get } from '../supabase/functions/_shared/coingecko.ts';

const mint = 'NV2RYH954cTJ3ckFUpvfqaQXU4ARqqDH3562nFSpump';
const sol = 'So11111111111111111111111111111111111111112';
const pool = 'A6KHMiFzn9AM7VKBtVP4fZNY9bCo2jP63R9dphaW1vrq';
const hash = '5wEU4Q9QLmCSUE5qJ62Htpn2ay9i1quRqJvXQXsinWt4cTRq3hMJw7ESVTrMkhxqcrm1Cur1UTACykW9sLv3247S';
type Row = { id: string; time: number; usd: number };
const row = ({ id, time, usd }: Row) => ({ id, type: 'trade', attributes: { pool_address: pool, pool_dex: 'pumpswap', block_number: 5,
  block_timestamp: new Date(time * 1000).toISOString().replace('.000Z', 'Z'), tx_hash: hash, tx_from_address: 'W' + (Number(id.slice(1)) % 50),
  kind: 'buy', from_token_address: sol, to_token_address: mint, from_token_amount: '0.50', to_token_amount: '29.694281',
  price_from_in_usd: '56.2179659286613298975', volume_in_usd: usd.toFixed(20), is_anomalous: false } });

function provider(rows: Row[]) {
  const calls: Record<string, unknown>[] = [];
  const get = (async (_label: string, _path: string, query: Record<string, unknown>) => {
    calls.push(query);
    const floor = query.trade_volume_in_usd_greater_than;
    const matching = rows.filter((swap) => swap.time >= Number(query.from) && swap.time <= Number(query.to)
      && (floor === undefined || swap.usd > Number(floor))).sort((a, b) => b.time - a.time);
    const offset = Number(query.cursor ?? 0);
    return { data: matching.slice(offset, offset + 300).map(row), meta: { next_cursor: offset + 300 < matching.length ? String(offset + 300) : null } };
  }) as unknown as Get;
  return { get, calls };
}
function memoryStore(failRead = false) {
  const saved: Array<{ minUsd: number; from: number; to: number; payload: unknown }> = [];
  const store = databaseStore({
    swapRead: async () => { if (failRead) throw new Error('database_unavailable'); return structuredClone(saved); },
    swapWrite: async (_mint, segment) => { saved.push({ minUsd: segment.minUsd, from: segment.from, to: segment.to, payload: segment.payload }); return 'ok'; },
  });
  return { store, saved };
}
// Dense 24H: ~2.3 swaps per second; one in eight swaps is $500, the rest $12-$40.
const dense: Row[] = Array.from({ length: 200_000 }, (_, index) => ({ id: 's' + index, time: 86_400 - Math.floor(index * 86_400 / 200_000),
  usd: index % 8 === 0 ? 500 : 12 + (index % 29) }));
const candles = (rows: Row[]): Reference => {
  const usd = new Map<number, number>();
  for (const swap of rows) { const start = Math.floor(swap.time / 300) * 300; usd.set(start, (usd.get(start) ?? 0) + swap.usd); }
  return { pool, interval: 300, candles: [...usd].filter(([start]) => start >= 0 && start + 300 <= 86_401).sort((a, b) => a[0] - b[0]) };
};
const options = (extra = {}) => ({ pages: 48, firstPages: 4, bucketSeconds: 3_600, concurrency: 5, mint, now: 90_000, minUsd: 10,
  volumeFirst: true, ...extra });
const ids = (rows: unknown[]) => rows.map((item) => (item as { id: string }).id);

describe('TASK-046 persistent swap cache encoding', () => {
  it('round-trips swaps exactly in canonical form and keeps non-standard ids', () => {
    const rows = [row({ id: 'solana_5_' + hash + '_50_1797022260', time: 1_797_022_255, usd: 12.5 }), row({ id: 'custom-id', time: 1_797_022_256, usd: 9_000 })];
    const decoded = decodeRows(JSON.parse(JSON.stringify(encodeRows(rows))));
    expect(decoded).toEqual(rows.map(canonicalRow));
    expect(JSON.stringify(decoded[0])).toBe(JSON.stringify(canonicalRow(rows[0])));
    expect((decoded[0] as { attributes: Record<string, unknown> }).attributes.volume_in_usd).toBe('12.5');
    expect(ids(decoded)).toEqual(['solana_5_' + hash + '_50_1797022260', 'custom-id']);
    expect(() => decodeRows({ v: 2 })).toThrow();
  });

  it('never treats a higher-threshold segment as $10 coverage and needs contiguous segments', () => {
    const at = (id: string, time: number, usd: number) => canonicalRow(row({ id, time, usd }));
    const segments: Segment[] = [{ minUsd: 250, from: 0, to: 99, rows: [at('a', 10, 300)] },
      { minUsd: 10, from: 0, to: 49, rows: [at('b', 20, 15), at('a', 10, 300)] }, { minUsd: 10, from: 50, to: 99, rows: [at('c', 70, 11)] }];
    expect(covering(segments.slice(0, 1), 0, 99, 10)).toBeUndefined();
    expect(ids(covering(segments.slice(0, 1), 0, 99, 250)!)).toEqual(['a']);
    expect(ids(covering(segments, 0, 99, 10)!).sort()).toEqual(['a', 'b', 'c']);
    expect(ids(covering(segments, 0, 99, 100)!)).toEqual(['a']); // re-filtered to the requested threshold
    expect(covering(segments.slice(1, 2), 0, 99, 10)).toBeUndefined(); // gap at 50..99
  });

  it('splits large segments only at whole-second boundaries', () => {
    const rows = Array.from({ length: 9_000 }, (_, index) => canonicalRow(row({ id: 'r' + index, time: 1_000 + Math.floor(index / 3), usd: 20 })));
    const chunks = chunkSegments([{ minUsd: 10, from: 900, to: 5_000, rows }]);
    expect(chunks.length).toBe(3);
    expect(chunks[0].from).toBe(900);
    expect(chunks.at(-1)!.to).toBe(5_000);
    for (let index = 1; index < chunks.length; index++) expect(chunks[index].from).toBe(chunks[index - 1].to + 1);
    expect(chunks.reduce((sum, chunk) => sum + chunk.rows.length, 0)).toBe(9_000);
  });
});

describe('TASK-046 measured high-coverage collection', () => {
  it('raises the ceiling only with a same-pool reference, measures coverage and never exceeds 200 pages', async () => {
    const unmeasured = provider(dense);
    const sampled = await collectTrades(unmeasured.get, 'p', 0, 86_400, options({ ceiling: 200 }));
    expect(unmeasured.calls.length).toBe(48);
    const measured = provider(dense);
    const result = await collectTrades(measured.get, 'p', 0, 86_400, options({ ceiling: 200, reference: async () => candles(dense) }));
    expect(measured.calls.length).toBeGreaterThan(48);
    expect(measured.calls.length).toBeLessThanOrEqual(200);
    expect(measured.calls.every((query) => Number(query.trade_volume_in_usd_greater_than ?? 10) >= 9.999999)).toBe(true);
    const unique = new Set(ids(result.rows));
    expect(unique.size).toBe(result.rows.length);
    const usd = (rows: unknown[]) => rows.reduce<number>((sum, item) => sum + Number((item as ReturnType<typeof row>).attributes.volume_in_usd), 0);
    const total = dense.reduce((sum, swap) => sum + swap.usd, 0);
    expect(usd(result.rows) / total).toBeGreaterThan(usd(sampled.rows) / total);
    // The reported share is exactly the observed same-pool USD over whole candles against those candles.
    expect(result.monetary!.measured).toBeCloseTo(usd(result.rows) / total, 2);
    // Every row is an exact provider swap at or above $10; $10 coverage is reported only where $10 was collected.
    expect(result.rows.every((item) => Number((item as ReturnType<typeof row>).attributes.volume_in_usd) >= 10)).toBe(true);
    expect(result.tiers!.find((tier) => tier.minUsd === 10)!.covered).toEqual(result.covered);
  });

  it('stops at the measured target instead of spending the ceiling', async () => {
    const { get, calls } = provider(dense);
    const result = await collectTrades(get, 'p', 0, 86_400, options({ ceiling: 200, target: 0.5, reference: async () => candles(dense) }));
    expect(result.monetary).toMatchObject({ stop: 'target' });
    expect(result.monetary!.measured!).toBeGreaterThanOrEqual(0.5);
    expect(calls.length).toBeLessThan(200);
  });

  it('keeps the efficient complete collection for quiet tokens', async () => {
    const quiet: Row[] = Array.from({ length: 4_000 }, (_, index) => ({ id: 'q' + index, time: 86_400 - index * 21, usd: 15 }));
    const { get, calls } = provider(quiet);
    const result = await collectTrades(get, 'p', 0, 86_400, options({ ceiling: 200, reference: async () => candles(quiet) }));
    expect(result.mode).toBe('complete');
    expect(calls.length).toBeLessThanOrEqual(20);
  });

  it('stops at the per-invocation row budget that keeps CPU inside the platform limit', async () => {
    const { get, calls } = provider(dense);
    const result = await collectTrades(get, 'p', 0, 86_400, options({ ceiling: 200, maxRows: 15_000, reference: async () => candles(dense) }));
    expect(result.monetary).toMatchObject({ stop: 'row_budget' });
    expect(new Set(ids(result.rows)).size).toBeLessThan(15_000 + 5 * 300);
    expect(calls.length).toBeLessThan(200);
  });

  it('stops issuing pages at the deadline', async () => {
    const { get, calls } = provider(dense);
    await collectTrades(get, 'p', 0, 86_400, options({ ceiling: 200, deadline: Date.now() - 1, reference: async () => candles(dense) }));
    expect(calls.length).toBe(4); // the newest pages only
  });

  it('reuses compatible persistent segments and fetches only what they do not prove', async () => {
    const { store, saved } = memoryStore();
    const first = provider(dense);
    const cold = await collectTrades(first.get, 'p', 0, 86_400, options({ ceiling: 120, store, reference: async () => candles(dense) }));
    await store.write(mint, cold.segments!, { test: true });
    expect(saved.length).toBeGreaterThan(0);
    // Persisted bounds end at least the settle period before collection time.
    expect(Math.max(...saved.map((segment) => segment.to))).toBeLessThanOrEqual(90_000 - 600);
    const second = provider(dense);
    const warm = await collectTrades(second.get, 'p', 0, 86_400, options({ ceiling: 120, store, reference: async () => candles(dense) }));
    expect(warm.monetary!.reusedPages).toBeGreaterThan(0);
    expect(warm.monetary!.measured!).toBeGreaterThan(cold.monetary!.measured!);
    expect(new Set(ids(warm.rows)).size).toBe(warm.rows.length);
    // Cached copies are byte-identical to fresh ones, so no identity conflicts arise.
    expect(warm.crossConflicts).toBe(0);
  });

  it('treats a failed cache read as a miss, never as missing swaps', async () => {
    const { store } = memoryStore(true);
    const a = provider(dense), b = provider(dense);
    const withFailure = await collectTrades(a.get, 'p', 0, 86_400, options({ ceiling: 100, store, reference: async () => candles(dense) }));
    const without = await collectTrades(b.get, 'p', 0, 86_400, options({ ceiling: 100, store: memoryStore().store, reference: async () => candles(dense) }));
    expect(ids(withFailure.rows).sort()).toEqual(ids(without.rows).sort());
    expect(a.calls.length).toBe(b.calls.length);
  });
});

describe('TASK-046 budgets', () => {
  it('gives only explicitly requested long public analyses the 200-page / 250-attempt ceiling', () => {
    expect(collectionPlan('24H', true)).toEqual({ tradePages: 48, recentPages: 4, target: 245, ceiling: 200, hard: 250, rows: 21_000 });
    expect(collectionPlan('24H')).toEqual({ tradePages: 48, recentPages: 4, target: 90, ceiling: 0, hard: 100, rows: 0 });
    expect(collectionPlan('15M', true)).toEqual({ tradePages: 12, recentPages: 12, target: 56, ceiling: 0, hard: 100, rows: 0 });
    expect(() => createFlowEngine({ apiKey: 'x', limits: { hardRequests: 251 } })).toThrow();
    expect(() => createFlowEngine({ apiKey: 'x', limits: { tradeCeiling: 201 } })).toThrow();
    expect(() => createFlowEngine({ apiKey: 'x', limits: { hardRequests: 250, tradeCeiling: 200 } })).not.toThrow();
  });

  it('measures only whole USD candles of the selected pool inside the window', () => {
    const chart = { pool, coverage: 'complete', currency: 'usd', intervalSeconds: 300,
      candles: [[-300, 0, 0, 0, 0, 5], [0, 0, 0, 0, 0, 7], [86_100, 0, 0, 0, 0, 9], [86_400, 0, 0, 0, 0, 11]] } as never;
    expect(candleReference(chart, 86_400, 86_400)).toEqual({ pool, interval: 300, candles: [[0, 7], [86_100, 9]] });
    expect(candleReference({ ...(chart as object), currency: 'native' } as never, 86_400, 86_400)).toBeNull();
    expect(candleReference({ ...(chart as object), coverage: 'partial' } as never, 86_400, 86_400)).toBeNull();
  });
});

describe('on-demand collection under runtime limits', () => {
  it('follows cursor progress beyond the old 250-attempt ceiling and reuses settled history', async () => {
    const from = 90_000, to = 90_899;
    const swaps = Array.from({ length: 2800 }, (_, index) => ({
      id: 's' + index, time: to - Math.floor(index / 4), usd: 50,
    }));
    let calls = 0;
    const get: Get = async (_label, _path, query) => {
      calls++;
      const matching = swaps.filter(({ time }) => time >= Number(query?.from) && time <= Number(query?.to));
      const offset = Number(query?.cursor ?? 0);
      return { data: matching.slice(offset, offset + 10).map(row),
        meta: { next_cursor: offset + 10 < matching.length ? String(offset + 10) : null } };
    };
    const cache = memoryStore();
    const config = options({ pages: 12, bucketSeconds: 60, now: to + 601, runtimeLimited: true, maxRows: 21_000, store: cache.store });
    const result = await collectTrades(get, 'p', from, to, config);
    expect(calls).toBeGreaterThan(250);
    expect(result).toMatchObject({ mode: 'complete', covered: [[from, to]] });
    expect(result.rows).toHaveLength(swaps.length);
    await cache.store.write(mint, result.segments!, { source: 'coingecko', endpoint: 'fixture', job: 'fixture', run: 1,
      collectedAt: to, settleSeconds: 600 });
    calls = 0;
    const warm = await collectTrades(get, 'p', from, to, config);
    expect(warm.rows).toHaveLength(swaps.length);
    expect(calls).toBe(4);
    expect(warm.monetary?.reusedPages).toBeGreaterThan(0);
  });

  it('reports row exhaustion and does not fetch after the deadline', async () => {
    const providerA = provider(dense);
    const config = options({ runtimeLimited: true, maxRows: 2100, reference: async () => candles(dense) });
    const result = await collectTrades(providerA.get, 'p', 0, 86_400, config);
    expect(result.rows.length).toBeLessThanOrEqual(2100);
    expect(result.monetary?.stop).toBe('row_budget');
    const providerB = provider(dense);
    const stopped = await collectTrades(providerB.get, 'p', 0, 86_400, { ...config, deadline: Date.now() - 1 });
    expect(providerB.calls).toHaveLength(0);
    expect(stopped.mode).toBe('unavailable');
  });
});
