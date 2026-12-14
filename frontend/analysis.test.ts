import { describe, expect, it } from 'vitest';
import { comparisonMint, fixtureJob, sampledJob, metadata, mint, reviewTime, timelineFixtureJob, timelineMint } from '../tests/fixtures.ts';
import { groupSeries } from './plot-data.ts';
import { availableGroups } from './panels.tsx';
import { compatibleChart, jobMatches, previewJob } from './api.ts';
import { recentVoice } from './home.tsx';
import { mergeMetadata, valuationFreshness } from './metadata.ts';
import { analysisProgress, bucketUnknown, duration, groupStatus, groupFlows, insight, measured, observedSpan, materiallySampled, poolCapture, poolVolume, priceTick, precisePrice, swapScope } from './display.ts';

describe('analysis presentation', () => {
  it('reconciles both sides with exclusively classified activity', () => {
    const job = fixtureJob(mint, '15M');
    const { organic, others, classified, legacy } = groupFlows(job);
    // A snapshot saved before wallet model 2: Organic is its Frequent group and Others the residual; together, All.
    expect(legacy).toBe(true);
    expect(organic!.buyUsd + others!.buyUsd).toBeCloseTo(job.result!.totals.buyUsd, 9);
    expect(organic!.sellUsd + others!.sellUsd).toBeCloseTo(job.result!.totals.sellUsd, 9);
    expect(classified!.buyShare).not.toBe(classified!.sellShare);
  });
  it('withholds provisional residuals and classified coverage until the scan resolves', () => {
    const job = fixtureJob(mint, '15M', 'initial-ready');
    expect(measured(job)?.buyUsd).toBeGreaterThan(0);
    expect(groupFlows(job)).toMatchObject({ organic: null, classified: null });
    expect(groupFlows({ ...job, state: 'partial' })).toMatchObject({ organic: null, classified: null });
  });
  it('distinguishes indexed zero activity from unmeasurable or missing data', () => {
    const job = fixtureJob(mint, '15M');
    const totals = job.result!.totals;
    Object.assign(totals, { buyUsd: 0, sellUsd: 0, netUsd: 0, measurableTrades: 0, uniqueBuyers: 0, uniqueSellers: 0 });
    expect(measured(job)).toBeNull();
    expect(insight(job)?.headline).toBe('Data went AFK.');
    job.result!.coverage.observedTrades = 0;
    expect(measured(job)?.buyUsd).toBe(0);
    expect(groupFlows(job).organic).toEqual({ buyUsd: 0, sellUsd: 0 });
    job.result!.coverage.trades = 'partial';
    expect(measured(job)).toBeNull();
    expect(groupFlows(job).organic).toBeNull();
    expect(measured(fixtureJob(mint, '15M', 'failed'))).toBeNull();
  });
  it('fences a published timeline to its immutable dataset and rejects incompatible buckets', () => {
    const initial = timelineFixtureJob(timelineMint, '15M', 'initial-ready');
    const terminal = timelineFixtureJob(timelineMint, '15M');
    expect(jobMatches(terminal, timelineMint, '15M', initial)).toBe(true);
    expect(jobMatches({ ...terminal, timeline: undefined }, timelineMint, '15M', initial)).toBe(false);
    expect(jobMatches({ ...terminal, timeline: { ...terminal.timeline!, datasetId: 'ab'.repeat(32) } }, timelineMint, '15M', initial)).toBe(false);
    expect(jobMatches({ ...terminal, timeline: { ...terminal.timeline!, bucketSeconds: 30 } }, timelineMint, '15M', initial)).toBe(false);
  });
  it('fences jobs by route, ID, cutoff and preserves same-window initial results', () => {
    const initial = fixtureJob(mint, '4H', 'initial-ready');
    const terminal = fixtureJob(mint, '4H');
    expect(jobMatches(terminal, mint, '4H', initial)).toBe(true);
    expect(jobMatches({ ...terminal, cutoff: terminal.from }, mint, '4H', initial)).toBe(false);
    expect(jobMatches({ ...terminal, id: 'other' }, mint, '4H', initial)).toBe(false);
    expect(jobMatches({ ...terminal, result: null }, mint, '4H', initial)).toBe(false);
    expect(jobMatches(terminal, mint, '5M', initial)).toBe(false);
    expect(compatibleChart(terminal, terminal.chart)).toEqual(terminal.chart);
    expect(compatibleChart(terminal, { ...terminal.chart!, pool: mint })).toBeNull();
  });
});

it('prefers valid observations, breaks ties by fetch time and preserves price provenance', () => {
  const now = Date.parse(reviewTime);
  const older = metadata(mint);
  const newer = { ...older, priceUsd: 123, priceObservedAt: new Date(now - 1000).toISOString() };
  expect(mergeMetadata(older, newer, now).priceUsd).toBe(123);
  expect(mergeMetadata(newer, older, now).priceUsd).toBe(123);
  expect(mergeMetadata(newer, { ...older, priceUsd: 456, priceObservedAt: 'invalid' }, now).priceUsd).toBe(123);
  expect(mergeMetadata(null, { ...older, priceObservedAt: null }, now).priceObservedAt).toBeNull();
  expect(mergeMetadata({ ...older, priceObservedAt: null, fetchedAt: new Date(now - 2000).toISOString() },
    { ...newer, priceObservedAt: null }, now).priceUsd).toBe(123);
});

it('keeps the actual price timestamp when a metadata-only response arrives', () => {
  const now = Date.parse(reviewTime);
  const quote = { ...metadata(mint), priceObservedAt: null, fetchedAt: new Date(now - 5000).toISOString() };
  const merged = mergeMetadata(quote, { ...quote, fetchedAt: reviewTime, priceUsd: null }, now);
  const laterQuote = { ...quote, priceUsd: 12, fetchedAt: new Date(now - 1000).toISOString() };
  expect(mergeMetadata(merged, laterQuote, now).priceUsd).toBe(12);
});

it('preserves synthetic sampled aggregates and separates trade and candle coverage', () => {
  const job = sampledJob();
  const { coverage, totals } = job.result!;
  expect(coverage).toMatchObject({ observedTrades: 2400, pages: 12, termination: 'page_cap', trades: 'partial' });
  expect(duration(observedSpan(job))).toBe('21m 0s');
  // A 21-minute 24H sample is materially sampled: the headline is scoped to the sample (TASK-042 closeout).
  expect(insight(job)).toMatchObject({ headline: "It's a yard sale.", detail: 'Observed selling was spread across 410 wallets.', partial: true, sampled: true });
  expect(totals).toMatchObject({ uniqueBuyers: 530, uniqueSellers: 410, uniqueWallets: 792 });
  expect(totals.buyUsd).toBeCloseTo(68_000);
  expect(totals.sellUsd).toBeCloseTo(71_500);
  expect(totals.netUsd).toBeCloseTo(-3500);
  expect(job.chart?.candles).toHaveLength(62);
  expect(job.chart?.changePercent).toBeNull();
  expect(job.enrichment?.experienced?.coverage).toMatchObject({ buyShare: 0.28, sellShare: 0.33 });
});

it('keeps chart ticks compact and hover values precise', () => {
  const tiny = 0.0000000000000000000542101;
  expect(priceTick(tiny)).toBe('$0.0000000000000000000542101');
  expect(precisePrice(tiny)).toBe('$5.42101e-20');
  expect(priceTick(-0)).toBe('$0');
  expect(priceTick(-1e-16, 1e-15)).toBe('$0');
  expect(priceTick(0.024)).toBe('$0.024');
  expect(priceTick(1240000)).toBe('$1.24M');
});

it('reports retrieval age independently of quote observation and flags stale cached valuations', () => {
  const now = Date.parse(reviewTime);
  const fresh = { ...metadata(mint), priceObservedAt: new Date(now - 300_000).toISOString() };
  expect(valuationFreshness(fresh, now)).toMatchObject({ label: 'Metadata just now',
    title: expect.stringContaining('Valuation observation time unavailable.') });
  expect(valuationFreshness({ ...fresh, fetchedAt: new Date(now - 300_000).toISOString(), priceObservedAt: reviewTime },
    now)?.label).toBe('Stale cache · 5m ago');
  expect(valuationFreshness({ ...fresh, valuation: null }, now)).toBeNull();
  expect(valuationFreshness({ ...fresh, freshUntil: reviewTime }, now)?.label).toMatch(/^Stale cache/);
});

it('keeps valid cached wallet evidence and leaves skipped classification unavailable', () => {
  const job = sampledJob();
  const cached = { ...job, enrichment: { ...job.enrichment!, cacheOnly: true, cachedWallets: 14 } };
  expect(groupFlows(cached).organic).toEqual(job.enrichment!.experienced!.flow);
  const skipped = { ...cached, enrichment: { ...cached.enrichment, experienced: null, cachedWallets: 0 } };
  // Without Frequent evidence Organic is unavailable and its volume stays in Others; the total is unchanged.
  const flows = groupFlows(skipped);
  expect(flows).toMatchObject({ organic: null, classified: null });
  expect(flows.others!.buyUsd).toBeCloseTo(job.result!.totals.buyUsd, 6);
  expect(groupStatus(skipped, 'organic', false)).toEqual({ state: 'unavailable', note: 'Historical checks skipped for this short sample' });
});

it('TASK-042: scopes sampled swaps, keeps uncovered buckets unknown and gates cohort headlines on coverage', () => {
  const job = timelineFixtureJob(timelineMint, '24H');
  const all = job.timeline!.all.map((bucket, index) => index % 3 ? bucket : [0, 0, 0] as typeof bucket);
  const coverage = all.map((_, index) => index % 3 ? 0.08 : 0);
  const sampled = { ...job, timeline: { ...job.timeline!, all, coverage },
    result: { ...job.result!, coverage: { ...job.result!.coverage, trades: 'partial' as const, collection: 'sampled' as const,
      coveredShare: 0.054, covered: [] as [string, string][] } } };
  expect(swapScope(sampled)).toMatchObject({ mode: 'sampled', share: 0.054, poolShare: null });
  expect(materiallySampled(sampled)).toBe(true);
  expect(bucketUnknown(sampled, 0)).toBe(true);
  expect(bucketUnknown(sampled, 1)).toBe(false);
  // A fully covered quiet bucket with zero swaps is a measured zero, not unknown.
  const quiet = { ...sampled, timeline: { ...sampled.timeline, coverage: coverage.map(() => 1) } };
  expect(bucketUnknown(quiet, 0)).toBe(false);
  // Classified flow that would dominate a complete window cannot headline a 5% sample.
  const dominant = { ...sampled, enrichment: { ...sampled.enrichment!, classified: { buyShare: 1, sellShare: 1 } } };
  expect(insight(dominant)?.headline).not.toMatch(/regulars|Whales|OGs|wallets, who dis|Fresh wallets/);
  // TASK-043: no visible prefix; the sampled flag still gates cohort and full-window claims.
  expect(insight(dominant)).toMatchObject({ headline: expect.not.stringMatching(/^Sample/), sampled: true });
  // Measured pool capture needs the analysis's same-pool figures; no estimate is derived from candles alone.
  expect(poolCapture(dominant)).toBeNull();
  const measuredPool = { ...dominant, enrichment: { ...dominant.enrichment, poolCoverage: { pool: dominant.price!.pool,
    currency: 'usd' as const, from: dominant.from, to: dominant.cutoff, candleUsd: 1_000, observedUsd: 62 } } };
  expect(poolCapture(measuredPool)).toBeCloseTo(0.062);
  expect(poolCapture({ ...measuredPool, price: { ...measuredPool.price!, pool: 'other' } })).toBeNull();
  expect(poolVolume({ coverage: 'complete', candles: [[0, 1, 1, 1, 1, 5], [60, 1, 1, 1, 1, 7]] })).toBe(12);
  expect(poolVolume({ coverage: 'partial', candles: [[0, 1, 1, 1, 1, 5]] })).toBeNull();
});

it('TASK-042 closeout: shows a preliminary dataset only as a labeled preview and scopes sampled Latest Scans', () => {
  const final = timelineFixtureJob(timelineMint, '24H');
  const running = { ...final, state: 'running' as const, result: null, timeline: undefined, enrichment: null,
    preliminary: { result: final.result!, timeline: { bucketSeconds: final.timeline!.bucketSeconds, all: final.timeline!.all } } };
  const view = previewJob(running);
  expect(view).toMatchObject({ preview: true, state: 'running' });
  expect(insight(view)).toMatchObject({ headline: 'Still digging through 24H…', sampled: true });
  expect(insight(view)?.detail).toMatch(/^Preliminary: the newest .* Final totals will differ\.$/);
  expect(analysisProgress({ job: view, busy: true, refreshing: false }).label).toBe('Collecting swap history…');
  // Never a preview once the run settled, and never with mismatched bounds.
  expect(previewJob({ ...running, state: 'partial' }).preview).toBeUndefined();
  expect(previewJob({ ...running, from: final.cutoff }).preview).toBeUndefined();
  const summary = { state: 'complete', cutoff: final.cutoff, price: null, enrichment: null,
    totals: { buyUsd: 10, sellUsd: 5, measurableTrades: 30 }, coverage: { trades: 'partial', coveredShare: 0.3 },
    activity: {}, insight: { kind: 'imbalance', side: 'buy', text: 'Buy volume is 2.0x observed sell volume. Trade coverage is partial.' } };
  expect(recentVoice(summary as never, '24H')).toMatchObject({ headline: 'Buying as fuck.', sampled: true });
  expect(recentVoice(summary as never, '15M').headline).toBe('Buying as fuck.');
});

it('TASK-043: derives per-group lifecycle states from backend evidence only', () => {
  const final = timelineFixtureJob(timelineMint, '15M');
  const initial = { ...final, state: 'initial-ready' as const, enrichment: null };
  expect(groupStatus(undefined, 'whales', true).state).toBe('pending');
  expect(groupStatus(undefined, 'all', false).state).toBe('unavailable');
  expect(groupStatus(initial, 'all', true).state).toBe('ready');
  expect(groupStatus(initial, 'whales', true).state).toBe('pending');
  // Classification stopped without a result: neutral failure, never a success mark.
  expect(groupStatus(initial, 'whales', false).state).toBe('failed');
  const preview = previewJob({ ...final, state: 'running', result: null, timeline: undefined, enrichment: null,
    preliminary: { result: final.result!, timeline: { bucketSeconds: final.timeline!.bucketSeconds, all: final.timeline!.all } } });
  expect(groupStatus(preview, 'all', true)).toMatchObject({ state: 'pending', note: 'Preliminary: newest swaps only' });
  expect(groupStatus(final, 'organic', false).state).toBe('ready');
  const zero = { ...final, enrichment: { ...final.enrichment!, freshWallets: { status: 'zero' as const, methodology: 'helius-indexed-age-v1',
    flow: { buyUsd: 0, sellUsd: 0, buyShare: 0, sellShare: 0 } } } };
  expect(groupStatus(zero, 'fresh', false).state).toBe('zero');
  const failed = { ...final, enrichment: { ...final.enrichment!, earlyBuyers: { status: 'provider_failure' as const } } };
  expect(groupStatus(failed, 'early_buyers', false).state).toBe('failed');
  const waiting = { ...final, enrichment: { ...final.enrichment!, earlyBuyers: { status: 'pending' as const } } };
  expect(groupStatus(waiting, 'early_buyers', false).state).toBe('pending');
  expect(groupStatus({ ...final, enrichment: { ...final.enrichment!, freshWallets: { status: 'unavailable' as const, methodology: 'x' } } }, 'fresh', false))
    .toEqual({ state: 'unavailable', note: 'Age evidence unavailable' });
});

describe('TASK-047 wallet groups', () => {
  it('shows seven groups from stored primary series that add back up to All, bucket by bucket', () => {
    const job = timelineFixtureJob(timelineMint, '24H');
    const flows = groupFlows(job);
    expect(flows.legacy).toBe(false);
    const ids = ['organic', 'volume_makers', 'whales', 'early_buyers', 'others'] as const;
    expect(availableGroups(job)).toEqual(expect.arrayContaining([...ids]));
    expect(groupSeries(job.timeline, 'organic')).toBe(job.timeline!.groups!.experienced);
    expect(groupSeries(job.timeline, 'others')).toBe(job.timeline!.groups!.others_unknown);
    const parts = ids.map((id) => groupSeries(job.timeline, id)!);
    job.timeline!.all.forEach(([buy, sell, swaps], index) => {
      expect(parts.reduce((sum, series) => sum + series[index][0], 0)).toBeCloseTo(buy, 6);
      expect(parts.reduce((sum, series) => sum + series[index][1], 0)).toBeCloseTo(sell, 6);
      expect(parts.reduce((sum, series) => sum + series[index][2], 0)).toBe(swaps);
    });
    // Primary flows reconcile with All wallets.
    const keys = ['organic', 'volumeMakers', 'whales', 'earlyBuyers', 'others'] as const;
    expect(keys.reduce((sum, key) => sum + flows[key]!.buyUsd, 0)).toBeCloseTo(job.result!.totals.buyUsd, 6);
    expect(keys.reduce((sum, key) => sum + flows[key]!.sellUsd, 0)).toBeCloseTo(job.result!.totals.sellUsd, 6);
    expect(groupStatus(job, 'volume_makers', false).state).toBe('ready');
    expect(groupStatus(job, 'others', false)).toEqual({ state: 'ready', note: 'Insufficient classification evidence' });
  });
  it('recovers the Frequent and Others separation of earlier snapshots and never invents Volume Makers', () => {
    const job = timelineFixtureJob(comparisonMint, '24H');
    const flows = groupFlows(job);
    expect(flows.legacy).toBe(true);
    expect(flows.volumeMakers).toBeNull();
    expect(groupStatus(job, 'volume_makers', false)).toEqual({ state: 'unavailable', note: 'Not evaluated for this snapshot' });
    expect(groupStatus(job, 'organic', false).note).toBe('Frequent Traders, saved before Volume Maker screening');
    expect(groupSeries(job.timeline, 'organic')).toBe(job.timeline!.groups!.experienced);
    expect(availableGroups(job)).toEqual(expect.arrayContaining(['organic', 'others']));
    expect(availableGroups(job)).not.toContain('volume_makers');
  });
  it('separates insufficient evidence from none identified', () => {
    const job = timelineFixtureJob(timelineMint, '24H');
    const makers = job.enrichment!.volumeMakers!;
    const none = { ...job, enrichment: { ...job.enrichment!, volumeMakers: { ...makers, status: 'none_identified' as const, count: 0,
      flow: { buyUsd: 0, sellUsd: 0 }, grossShare: 0, labeled: { ...makers.labeled, count: 0, grossUsd: 0, grossShare: 0 } } } };
    expect(groupStatus(none, 'volume_makers', false)).toEqual({ state: 'zero', note: 'None identified in observed swaps' });
    const insufficient = { ...none, enrichment: { ...none.enrichment, volumeMakers: { ...none.enrichment.volumeMakers, status: 'insufficient' as const } } };
    expect(groupStatus(insufficient, 'volume_makers', false)).toEqual({ state: 'unavailable', note: 'Coverage insufficient to evaluate' });
  });
  it('never draws a series that does not reconcile with its flow', () => {
    const job = timelineFixtureJob(timelineMint, '24H');
    const { experienced: _missing, ...groups } = job.timeline!.groups!;
    expect(availableGroups({ ...job, timeline: { ...job.timeline!, groups } })).not.toContain('organic');
    const skewed = { ...job.timeline!.groups!, others_unknown: job.timeline!.groups!.others_unknown!.map(([b, s, n]) => [b * 0.5, s, n]) };
    expect(availableGroups({ ...job, timeline: { ...job.timeline!, groups: skewed } as typeof job.timeline })).not.toContain('others');
  });
  it('headlines Volume Makers on measured gross share only, never on a sample', () => {
    const job = timelineFixtureJob(timelineMint, '24H');
    const makers = job.enrichment!.volumeMakers!;
    const lead = (grossShare: number, sampled = false) => insight({ ...job, enrichment: { ...job.enrichment!, classified: { buyShare: 0.1, sellShare: 0.1 },
      volumeMakers: { ...makers, grossShare, sampled } } })!;
    expect(lead(0.42).detail).toBe('Volume Makers accounted for 42% of observed trading volume.');
    expect(lead(0.55).headline).toBe('Volume makers stole the show.');
    expect(lead(0.2).detail).not.toMatch(/Volume Makers/);
    expect(lead(0.55, true).detail).not.toMatch(/Volume Makers/);
  });
  it('does not headline Organic or Frequent dominance', () => {
    const job = timelineFixtureJob(timelineMint, '24H');
    const dominant = { ...job, enrichment: { ...job.enrichment!, classified: { buyShare: 0.01, sellShare: 0.01 },
      experienced: { ...job.enrichment!.experienced!, coverage: { buyShare: 0.99, sellShare: 0.99 } } } };
    expect(insight(dominant)?.headline ?? '').not.toMatch(/regulars|Organic|Frequent/i);
  });
});
