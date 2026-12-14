import { describe, expect, it } from 'vitest';
import { bucketCoverage, collectTrades, memoryIntervalCache, mergeSpans } from '../supabase/functions/_shared/collect.ts';
import { client } from '../supabase/functions/_shared/coingecko.ts';
import { createFlowEngine } from '../supabase/functions/_shared/capital-flow.ts';
import { collectionPlan } from '../supabase/functions/analysis/service.ts';
import { iso, windows } from '../supabase/functions/_shared/trades.ts';
import { dense, explicit, intermittent, mint, provider, quiet, volume, type Fault } from '../scripts/task042-fixtures.ts';

const cutoff = Date.parse('2026-12-11T14:20:33Z') / 1000;
const path = '/onchain/networks/solana/tokens/' + mint + '/trades/range';
const covered = (spans: [number, number][]) => spans.reduce((sum, [a, b]) => sum + b - a + 1, 0);
const inside = (rows: unknown[], spans: [number, number][]) => rows.filter((row) => {
  const time = Date.parse((row as { attributes: { block_timestamp: string } }).attributes.block_timestamp) / 1000;
  return spans.some(([a, b]) => time >= a && time <= b);
}).length;

async function collect(feed: ReturnType<typeof dense>, window: keyof typeof windows, plan = collectionPlan(window),
  extra: { fault?: Fault; cache?: ReturnType<typeof memoryIntervalCache> } = {}) {
  const fixture = provider(feed, { fault: extra.fault });
  const api = client('fixture', 0, async () => {}, fixture.request, { maxAttempts: 100, spacingMs: 0, maxRetryDelayMs: 0 });
  const from = cutoff - windows[window];
  const result = await collectTrades(api.get, path, from, cutoff, { pages: plan.tradePages, firstPages: plan.recentPages,
    bucketSeconds: { '5M': 30, '15M': 60, '1H': 300, '4H': 900, '6H': 900, '24H': 3600 }[window], concurrency: 5, mint, now: cutoff,
    cache: extra.cache });
  return { result, fixture, from, attempts: api.report().attempted };
}

describe('TASK-042 adaptive trade collection', () => {
  it('reproduces the Punch truncation with the 12-page baseline and spreads 24H coverage across the window', async () => {
    const baseline = await collect(dense(cutoff), '24H', { tradePages: 12, recentPages: 12, target: 56, ceiling: 0, hard: 100, rows: 0 });
    expect(baseline.result).toMatchObject({ pages: 12, termination: 'page_cap', mode: 'recent' });
    expect(baseline.result.rows.length).toBeLessThanOrEqual(3_600);
    expect(covered(baseline.result.covered)).toBeLessThan(18 * 60 + 1);
    const candidate = await collect(dense(cutoff), '24H');
    expect(candidate.result.mode).toBe('sampled');
    expect(candidate.result.pages).toBe(48);
    expect(candidate.result.rows.length).toBeGreaterThan(12_000);
    // Every hourly bucket has exact coverage; none is filled with zeros.
    const buckets = bucketCoverage(candidate.result.covered, candidate.from, cutoff, 3600);
    expect(buckets.every((share) => share > 0)).toBe(true);
    // Rows lie inside covered spans only and reconcile with the fixture's exact totals for those spans.
    const expected = candidate.result.covered.reduce((sum, [a, b]) => sum + volume(dense(cutoff), a, b).swaps, 0);
    expect(inside(candidate.result.rows, candidate.result.covered)).toBe(expected);
  });

  it('completes 1H for the dense token and keeps short windows on the original single sample', async () => {
    const hour = await collect(dense(cutoff), '1H');
    expect(hour.result).toMatchObject({ mode: 'complete', termination: 'last_page' });
    expect(hour.result.rows.length).toBe(volume(dense(cutoff), cutoff - 3600, cutoff).swaps);
    const short = await collect(dense(cutoff), '15M');
    expect(short.result).toMatchObject({ slices: 1, mode: 'complete' });
    expect(short.fixture.ranges.every(({ from }) => from === cutoff - 900)).toBe(true);
    const five = await collect(dense(cutoff), '5M');
    expect(five.result).toMatchObject({ mode: 'complete', pages: 4 });
  });

  it('covers a quiet token completely with the first request and an intermittent token exactly', async () => {
    for (const window of ['5M', '15M', '1H', '4H', '24H'] as const) {
      const run = await collect(quiet(cutoff), window);
      expect(run.result.mode).toBe('complete');
      expect(run.result.rows.length).toBe(volume(quiet(cutoff), cutoff - windows[window], cutoff).swaps);
      expect(run.result.pages).toBe(Math.max(1, Math.ceil(run.result.rows.length / 300)));
    }
    const burst = await collect(intermittent(cutoff), '24H');
    expect(burst.result.mode).toBe('complete');
    expect(burst.result.rows.length).toBe(volume(intermittent(cutoff), cutoff - 86_400, cutoff).swaps);
    expect(new Set(burst.result.rows.map((row) => (row as { id: string }).id)).size).toBe(burst.result.rows.length);
  });

  it('reuses compatible cached intervals and deduplicates overlapping ranges', async () => {
    const cache = memoryIntervalCache();
    const feed = dense(cutoff);
    const earlier = cutoff - 60;
    // A complete 1H analysis one minute earlier caches its exact interval.
    const first = provider(feed);
    const api = client('fixture', 0, async () => {}, first.request, { maxAttempts: 100, spacingMs: 0, maxRetryDelayMs: 0 });
    const hour = await collectTrades(api.get, path, earlier - 3600, earlier, { pages: 48, firstPages: 4, bucketSeconds: 300,
      concurrency: 5, mint, now: earlier, cache });
    expect(hour.mode).toBe('complete');
    const cold = await collect(feed, '4H');
    const warm = await collect(feed, '4H', undefined, { cache });
    expect(warm.result.reusedIntervals).toBeGreaterThanOrEqual(3);
    expect(covered(warm.result.covered)).toBeGreaterThan(covered(cold.result.covered));
    const ids = warm.result.rows.map((row) => (row as { id: string }).id);
    expect(new Set(ids).size).toBe(ids.length);
    const expected = warm.result.covered.reduce((sum, [a, b]) => sum + volume(feed, a, b).swaps, 0);
    expect(inside(warm.result.rows, warm.result.covered)).toBe(expected);
    // Overlapping inclusive ranges are merged, never double counted.
    expect(mergeSpans([[1, 5], [6, 9], [3, 4], [20, 21]])).toEqual([[1, 9], [20, 21]]);
    // Two swaps in one transaction keep distinct stable ids.
    const pair = (await collect(explicit([cutoff - 10, cutoff - 10]), '5M')).result.rows as { id: string; attributes: { tx_hash: string } }[];
    expect(pair).toHaveLength(2);
  });

  it('keeps failed and unavailable ranges uncovered', async () => {
    let ranges = 0;
    const flaky: Fault = (url) => url.pathname.endsWith('trades/range') && ++ranges % 7 === 0 ? new Response('x', { status: 400 }) : null;
    const partial = await collect(dense(cutoff), '24H', undefined, { fault: flaky });
    expect(partial.result.mode).toBe('sampled');
    const expected = partial.result.covered.reduce((sum, [a, b]) => sum + volume(dense(cutoff), a, b).swaps, 0);
    expect(inside(partial.result.rows, partial.result.covered)).toBe(expected);
    const down = await collect(dense(cutoff), '24H', undefined, { fault: () => new Response('x', { status: 400 }) });
    expect(down.result).toMatchObject({ mode: 'unavailable', pages: 0, termination: 'request_failed', covered: [] });
  });

  it('reconciles engine totals, wallets and timeline with the covered dataset and gates cohort claims', async () => {
    const fixture = provider(dense(cutoff));
    const engine = createFlowEngine({ apiKey: 'fixture', minUsd: 0, request: fixture.request, now: () => cutoff + 5, skipHolderLookup: true,
      limits: { requestSpacingMs: 0, ...collectionPlan('24H'), targetRequests: 90, walletLimit: 0 } });
    const analysis = await engine.begin({ mint, window: '24H', asOf: cutoff });
    const { coverage, totals } = analysis.initial;
    expect(coverage).toMatchObject({ trades: 'partial', collection: 'sampled', pages: 48 });
    expect(coverage.coveredShare).toBeGreaterThan(0.03);
    expect(coverage.coveredShare).toBeLessThan(0.5);
    const timeline = analysis.timeline();
    const sum = timeline.all.reduce((acc, [buy, sell]) => acc + buy + sell, 0);
    expect(sum).toBeCloseTo(totals.buyUsd + totals.sellUsd, 6);
    expect(timeline.coverage).toHaveLength(24);
    const result = await analysis.enrich();
    const cohortSum = Object.values(result.cohorts).reduce((acc, flow) => acc + flow.buyUsd + flow.sellUsd, 0);
    expect(cohortSum).toBeCloseTo(totals.buyUsd + totals.sellUsd, 6);
    expect(result.insightSource).toBe('activity');
  });

  it('closeout: proves nothing from unordered, out-of-range, malformed or broken pages and never caches them', async () => {
    const run = async (mutate: (body: { data: unknown[]; meta: { next_cursor: string | null } }, url: URL) => unknown) => {
      const fixture = provider(dense(cutoff));
      const request: typeof fetch = async (input, init) => {
        const reply = await fixture.request(input, init);
        const url = new URL(String(input));
        if (!url.pathname.endsWith('trades/range')) return reply;
        return Response.json(mutate(await reply.json(), url));
      };
      const api = client('fixture', 0, async () => {}, request, { maxAttempts: 100, spacingMs: 0, maxRetryDelayMs: 0 });
      const cache = memoryIntervalCache();
      const result = await collectTrades(api.get, path, cutoff - 3600, cutoff, { pages: 48, firstPages: 4, bucketSeconds: 300,
        concurrency: 5, mint, now: cutoff, cache });
      return { result, cached: cache.get(mint, cutoff - 3600, cutoff - 3000, cutoff + 1) };
    };
    // Rows shuffled out of newest-first order on a truncated page: that range proves no span and nothing is cached.
    const unordered = await run((body, url) => url.searchParams.get('cursor') === '300' ? { ...body, data: [...body.data].reverse() } : body);
    expect(unordered.result.unorderedRows).toBeGreaterThan(0);
    expect(unordered.result.unreliableRanges).toBeGreaterThan(0);
    // The unordered newest range proves nothing; any coverage comes from other, provable ranges.
    // A provider ignoring the bounds: an out-of-range row on a truncated page.
    const outside = await run((body, url) => url.searchParams.get('cursor') === null && Number(url.searchParams.get('to')) < cutoff
      ? { ...body, data: [...body.data, { ...(body.data[0] as object), id: 'stray', attributes: { ...(body.data[0] as { attributes: object }).attributes,
        block_timestamp: iso(cutoff - 7200) } }] } : body);
    expect(outside.result.outsideRows).toBeGreaterThan(0);
    expect(outside.cached).toBeUndefined();
    // Malformed page (no data array) and a repeated cursor are broken ranges, not coverage.
    const malformed = await run((body, url) => url.searchParams.get('cursor') === '600' ? { meta: body.meta } : body);
    expect(malformed.result.unreliableRanges).toBeGreaterThan(0);
    const repeated = await run((body) => body.meta.next_cursor === '900' ? { ...body, meta: { next_cursor: '600' } } : body);
    expect(repeated.result.unreliableRanges).toBeGreaterThan(0);
    for (const { result } of [unordered, outside, malformed, repeated]) {
      const truth = result.covered.reduce((sum, [a, b]) => sum + volume(dense(cutoff), a, b).swaps, 0);
      expect(inside(result.rows, result.covered)).toBe(truth);
    }
    // Rows without a timestamp make a range unclean: still covered, never cached.
    const unplaceable = await run((body) => ({ ...body, data: body.data.map((row, index) => index === 5
      ? { ...(row as object), attributes: { ...(row as { attributes: object }).attributes, block_timestamp: null } } : row) }));
    expect(unplaceable.cached).toBeUndefined();
  });

  it('closeout: keeps conflicting records under one id across ranges so the engine excludes them', async () => {
    const fixture = provider(dense(cutoff));
    let tampered = false;
    const request: typeof fetch = async (input, init) => {
      const reply = await fixture.request(input, init);
      const url = new URL(String(input));
      if (!url.pathname.endsWith('trades/range') || Number(url.searchParams.get('to')) >= cutoff || tampered) return reply;
      const body = await reply.json();
      tampered = true;
      // Re-send a swap from the newest pages under the same id with a different amount.
      const copy = { id: 'swap-5', attributes: { ...body.data[0].attributes, block_timestamp: body.data[0].attributes.block_timestamp, volume_in_usd: '999999' } };
      return Response.json({ ...body, data: [...body.data, copy] });
    };
    const engine = createFlowEngine({ apiKey: 'fixture', minUsd: 0, request, now: () => cutoff + 5, skipHolderLookup: true,
      limits: { requestSpacingMs: 0, tradePages: 48, recentPages: 4, targetRequests: 90, walletLimit: 0 } });
    const analysis = await engine.begin({ mint, window: '1H', asOf: cutoff });
    expect(analysis.initial.coverage.crossConflicts).toBe(1);
    expect(analysis.initial.coverage.conflictingIds).toBe(1);
    expect(analysis.initial.coverage.trades).toBe('partial');
    // Both records of the conflicted id are excluded; every other swap is counted once.
    const truth = volume(dense(cutoff), cutoff - 3600, cutoff).usd - dense(cutoff).usd(5);
    expect(analysis.initial.totals.buyUsd + analysis.initial.totals.sellUsd).toBeCloseTo(truth, 6);
  });

  it('closeout: publishes a preliminary newest-pages dataset only for long windows, and scopes sampled insights', async () => {
    const previews: { observed: number; share: number }[] = [];
    const fixture = provider(dense(cutoff));
    const engine = createFlowEngine({ apiKey: 'fixture', minUsd: 0, request: fixture.request, now: () => cutoff + 5, skipHolderLookup: true,
      limits: { requestSpacingMs: 0, tradePages: 48, recentPages: 4, targetRequests: 90, walletLimit: 0 } });
    const analysis = await engine.begin({ mint, window: '24H', asOf: cutoff,
      onPreliminary: ({ initial }) => previews.push({ observed: (initial.coverage as unknown as { observedTrades: number }).observedTrades,
        share: initial.coverage.coveredShare }) });
    expect(previews).toHaveLength(1);
    expect(previews[0].observed).toBe(1_200);
    expect(analysis.initial.coverage.observedTrades).toBeGreaterThan(previews[0].observed);
    expect(analysis.initial.insight).toMatch(/ Observed swaps are a sample of this window\.$/);
    const short: unknown[] = [];
    await createFlowEngine({ apiKey: 'fixture', minUsd: 0, request: provider(dense(cutoff)).request, now: () => cutoff + 5, skipHolderLookup: true,
      limits: { requestSpacingMs: 0, walletLimit: 0 } }).begin({ mint, window: '15M', asOf: cutoff, onPreliminary: (p) => short.push(p) });
    expect(short).toHaveLength(0);
  });
});
