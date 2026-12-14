import { readFileSync } from 'node:fs';
import { activityDefaults, explainActivity, measureActivity, shareOf, type ObservedTrade } from '../supabase/functions/_shared/activity.ts';
import { bucketFlows, bucketSeconds, type FlowBucket, type FlowGroup } from '../supabase/functions/_shared/timeline.ts';
import { windows } from '../supabase/functions/_shared/trades.ts';
import type { PublicWindow } from '../supabase/functions/_shared/public-windows.ts';
import type { FeedEvent, Job, JobChart, Metadata } from '../frontend/api.ts';

export const reviewTime = '2026-12-06T11:45:00.000Z';
export const sampleMint = '4m29uJZx185VFuUFFpDUFmbycgwaVat4KmGa6gFaWJJB';
export const sampleCutoff = '2026-12-06T17:39:11.000Z';
export const sampleTime = '2026-12-06T17:39:30.000Z';
const now = Date.parse(reviewTime);
export const mint = '9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump';
export const pool = 'So11111111111111111111111111111111111111112';
type Model = { w: PublicWindow; buy: number; sell: number; net: number; change: number; j: number };
type DesignToken = { name: string; symbol: string; mint: string; price: number; age: number; buyers: number; sellers: number; models: Model[] };
const tokens = JSON.parse(readFileSync(new URL('./fixtures/demo-tokens.json', import.meta.url), 'utf8')) as DesignToken[];
const iso = (milliseconds: number) => new Date(milliseconds).toISOString();
const addresses = [mint, ...tokens.slice(1).map((token) => token.mint)];
const wallets = [
  { wallet: '2zMMhcVQEXDtdE6vsFS7S7D5oUodfJHE8vd1gnBouauv', buy: .57, sell: .08 },
  { wallet: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm', buy: .05, sell: .66 },
  { wallet: pool, buy: .14, sell: .09 },
  { wallet: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', buy: .08, sell: .06 },
  { wallet: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6C2sG2giQ6ioQkXR', buy: .07, sell: .04 },
];
const getToken = (address: string) => tokens[Math.max(0, addresses.indexOf(address))];
const chartName = (token: DesignToken) => ({ name: token.name, symbol: token.symbol, imageUrl: null });
export const metadata = (address: string): Metadata => address === sampleMint ? {
  name: 'Sample Token', symbol: 'SAMPLE', imageUrl: null, fetchedAt: sampleCutoff,
  freshUntil: '2026-12-07T17:39:11.000Z', stale: false,
} : ({
  ...chartName(getToken(address)), priceUsd: getToken(address).price, priceObservedAt: iso(now - 20_000),
  valuation: { kind: 'market_cap', usd: 735_000 }, liquidityUsd: 40_000,
  volume24h: { usd: 1_250_000, scope: 'token_all_pools', source: 'coingecko', observedAt: reviewTime },
  poolCreatedAt: iso(now - 12 * 3600_000), launchpad: { name: 'Pump.fun', source: 'coingecko_launch_curve' },
  fetchedAt: reviewTime, freshUntil: iso(now + 86_400_000), stale: false,
});

const designThresholds = [5, 10, 15, 20, 25];
export const events: FeedEvent[] = tokens.map((token, i) => {
  const model = token.models.find((candidate, j) => Math.abs(candidate.change) >= designThresholds[j]) ?? token.models[0];
  return { id: i + 1, token: { ...chartName(token), mint: addresses[i],
      valuation: i % 3 === 0 ? { kind: 'market_cap', usd: 735_000 } : i % 3 === 1 ? { kind: 'fdv', usd: 1_240_000 } : null },
    window: model.w as '5M' | '15M', direction: model.change < 0 ? 'dumping' : 'pumping',
    price: { changePercent: model.change }, timestamp: iso(now - token.age * 60_000),
    observedVolumeUsd: model.buy + model.sell,
    analysis: { insight: i === 3 ? null : 'One wallet accounts for most observed ' + (model.change < 0 ? 'sell' : 'buy') + ' volume.',
      freshUntil: iso(now - (token.age - 1) * 60_000), coverage: 'partial' } };
});

export function fixtureJob(address: string, window: PublicWindow, state?: Job['state']): Job {
  if (address === sampleMint && window === '24H') return sampledJob();
  const token = getToken(address);
  const model = token.models.find((item) => item.w === window)!;
  const cutoff = now + 13_000;
  const from = cutoff - windows[window] * 1000;
  const interval = windows[window] >= 3600 ? 300 : 60;
  const chartStart = now / 1000 - windows[window];
  const count = windows[window] / interval;
  const candles = Array.from({ length: count }, (_, i) => {
    const initial = token.price / (1 + model.change / 100);
    const close = initial + (token.price - initial) * (i + 1) / count;
    return [chartStart + i * interval, i === 0 ? initial : close * .999, close * 1.01, close * .99, close, 150];
  });
  const chart: JobChart = { cutoff: iso(cutoff), scope: 'single_pool', pool, currency: 'usd',
    from: iso(chartStart * 1000), to: reviewTime, fetchedAt: reviewTime, intervalSeconds: interval,
    coverage: 'complete', changePercent: model.change, candles };
  const { candles: _candles, ...chartSummary } = chart;
  const entries = wallets.map(({ wallet, buy, sell }, i) => {
    const buyUsd = Math.round(model.buy * buy);
    const sellUsd = Math.round(model.sell * sell);
    return { wallet, buyUsd, sellUsd, netUsd: buyUsd - sellUsd, buyTrades: 10 - i, sellTrades: 8 - i };
  });
  const highest = (key: 'buyUsd' | 'sellUsd' | 'netUsd') => [...entries].sort((a, b) => Math.abs(b[key]) - Math.abs(a[key]));
  const stats = (key: 'buyUsd' | 'sellUsd', volumeUsd: number, uniqueWallets: number) => ({
    ranked: highest(key), concentration: [], repeatedWallets: [], trades: Math.max(37, uniqueWallets * 3),
    uniqueWallets, unattributedUsd: 0, volumeUsd,
  });
  const participation = [.085, .16, .36, .69, 1][model.j];
  const uniqueBuyers = Math.max(5, Math.round(token.buyers * participation));
  const uniqueSellers = Math.max(5, Math.round(token.sellers * participation));
  const buy = stats('buyUsd', model.buy, uniqueBuyers);
  const sell = stats('sellUsd', model.sell, uniqueSellers);
  const tradeCount = buy.trades + sell.trades;
  const experiencedFlow = entries[0];
  const buyShare = experiencedFlow.buyUsd / model.buy;
  const sellShare = experiencedFlow.sellUsd / model.sell;
  const side = model.change < 0 ? 'sell' : 'buy';
  const result: Job['result'] = {
    totals: { buyUsd: model.buy, sellUsd: model.sell, netUsd: model.net, buyTrades: buy.trades, sellTrades: sell.trades,
      uniqueBuyers, uniqueSellers, uniqueWallets: Math.max(uniqueBuyers, uniqueSellers), measurableTrades: tradeCount },
    coverage: { trades: window === '24H' ? 'partial' : 'complete_indexed', requested: { from: iso(from), to: iso(cutoff) },
      earliest: iso(window === '24H' ? cutoff - 8400_000 : from + 30_000), latest: iso(cutoff - 10_000),
      cached: false, pages: 2, termination: window === '24H' ? 'page_cap' : 'last_page', rawRows: tradeCount, observedTrades: tradeCount,
      duplicateRows: 0, conflictingIds: 0, excludedIdentityOrTime: 0, outsideWindow: 0, missingUsd: 0, missingDirection: 0,
      excludedDirectionUsd: 0, unattributedBuyUsd: 0, unattributedSellUsd: 0 },
    activity: { buy, sell,
      byAbsoluteNet: highest('netUsd'), largestTrades: [], imbalance: { buyToSell: null, sellToBuy: null, netShare: null } },
    insight: { kind: 'concentration', side, text: 'One wallet accounts for ' + Math.floor((side === 'sell' ? .66 : .57) * 100) + '% of observed ' + side + ' volume.' },
  };
  const terminal = state ?? (window === '24H' ? 'partial' : 'complete');
  return {
    id: 'fixture-' + address + '-' + window, mint: address, window, state: terminal, cutoff: iso(cutoff), from: iso(from),
    freshUntil: iso(now + 300_000), stale: false, issue: terminal === 'partial' ? 'partial_trade_coverage' : terminal === 'failed' ? 'daily_budget_exhausted' : null,
    price: terminal === 'running' || terminal === 'failed' ? null : chartSummary,
    chart: terminal === 'running' || terminal === 'failed' ? null : chart,
    result: terminal === 'running' || terminal === 'failed' ? null : result,
    enrichment: terminal === 'complete' || terminal === 'partial'
      ? { experienced: { flow: experiencedFlow, coverage: { buyShare, sellShare } },
        experiencedWallets: [experiencedFlow.wallet], status: 'partial', conclusive: 1, eligible: 5 } : null,
  };
}

// Exercise partial swap and price coverage with synthetic aggregates.
export function sampledJob(): Job {
  const base = fixtureJob(mint, '24H');
  const result = base.result!;
  const from = '2026-12-05T17:39:11.000Z';
  const buyUsd = 68_000;
  const sellUsd = 71_500;
  const netUsd = -3500;
  const buyShare = .28;
  const sellShare = .33;
  const sample = { buyUsd: buyUsd * buyShare, sellUsd: sellUsd * sellShare };
  const chartTo = '2026-12-06T17:35:00.000Z';
  const chart: JobChart = {
    ...base.chart!, cutoff: sampleCutoff, from: '2026-12-05T17:35:00.000Z', to: chartTo,
    fetchedAt: sampleCutoff, coverage: 'partial', changePercent: null,
    candles: Array.from({ length: 62 }, (_, index) => {
      const tick = Date.parse(chartTo) / 1000 - (62 - index) * 300;
      const close = (index + 4) / 100_000;
      return [tick, close * .99, close * 1.01, close * .98, close, 1000];
    }),
  };
  const sampleWallets = wallets.map(({ wallet, buy, sell }, index) => {
    const buys = buyUsd * buy / 10;
    const sells = sellUsd * sell / 10;
    return { wallet, buyUsd: buys, sellUsd: sells, netUsd: buys - sells, buyTrades: 10 - index, sellTrades: 8 - index };
  });
  const rank = (metric: 'buyUsd' | 'sellUsd' | 'netUsd') => sampleWallets.toSorted((a, b) =>
    Math.abs(b[metric]) - Math.abs(a[metric]));
  return {
    ...base, id: '00000000-0000-4000-8000-000000000024', mint: sampleMint, cutoff: sampleCutoff, from,
    freshUntil: '2026-12-06T17:41:11.000Z', chart, price: chart,
    result: {
      ...result,
      totals: { ...result.totals, buyUsd, sellUsd, netUsd, measurableTrades: 2400,
        buyTrades: 1370, sellTrades: 1030, uniqueBuyers: 530, uniqueSellers: 410, uniqueWallets: 792 },
      coverage: { ...result.coverage, requested: { from, to: sampleCutoff }, earliest: '2026-12-06T17:18:06.000Z',
        latest: '2026-12-06T17:39:06.000Z', pages: 12, rawRows: 2400, observedTrades: 2400 },
      activity: { ...result.activity, byAbsoluteNet: rank('netUsd'),
        buy: { ...result.activity.buy, ranked: rank('buyUsd'), trades: 1370, uniqueWallets: 530, volumeUsd: buyUsd },
        sell: { ...result.activity.sell, ranked: rank('sellUsd'), trades: 1030, uniqueWallets: 410, volumeUsd: sellUsd },
      },
      insight: { kind: 'spread', side: 'sell', text: 'Observed selling is spread across 410 wallets. Trade coverage is partial.' },
    },
    enrichment: { experienced: { flow: sample, coverage: { buyShare, sellShare } }, status: 'partial',
      conclusive: 14, eligible: 792, experiencedWallets: [], cacheOnly: true, cachedWallets: 14 },
  };
}


const fixtureCutoff = Date.parse(reviewTime) / 1000;
export const timelineMint = '7iHdTKm2KJVmkJm5WgNmLubLvfbUzQFoYdUYhx7K5QeA';
export const comparisonMint = '3XiKRkd4kVkDtxg9rTqQWDSVHp9t7Vo6PBBXRUS2mArM';
export const truncatedMint = '9qPXfxSX57kgff5jMMnxzSYD5qZZNTfE3CduLJHoUYjr';
// Wallet model 2 (TASK-047): the fifth wallet is a Volume Maker; the comparison fixture keeps the earlier model.
const fixtureMemberships = (['experienced', 'whales', 'others_unknown', 'early_buyers', 'volume_makers'] as const)
  .map((primary, index) => ({ wallet: wallets[index].wallet, primary }));

// Individual offline swaps with their own time, side and USD value.
const fixtureTrades = Array.from({ length: 312 }, (_, index): ObservedTrade => {
  const offset = index < 240 ? (240 - index) * 360 - index % 180 : (312 - index) * 11;
  const walletIndex = index % wallets.length;
  const sideSignal = Math.sin(index * 3.71) + Math.cos(index / 15) * .45 + (walletIndex === 1 ? .75 : 0);
  return {
    id: String(index), wallet: wallets[walletIndex].wallet,
    time: iso((fixtureCutoff - offset) * 1000),
    side: sideSignal > .25 ? 'buy' : 'sell',
    usd: (3 + (index * 127 % 1663)) / 3.17,
  };
});

export function timelineFixtureJob(address: string, window: PublicWindow, state?: Job['state']): Job {
  const base = fixtureJob(mint, window, state ?? 'complete');
  const comparison = address === comparisonMint;
  const truncated = address === truncatedMint && window === '24H';
  const memberships = comparison ? fixtureMemberships.map((entry) => entry.primary === 'early_buyers' || entry.primary === 'volume_makers'
    ? { ...entry, primary: 'others_unknown' as const } : entry) : fixtureMemberships;
  const from = fixtureCutoff - windows[window];
  const snapshot = fixtureTrades.filter(({ time }) => Date.parse(time!) / 1000 >= (truncated ? fixtureCutoff - 1140 : from));
  const cutoff = iso(fixtureCutoff * 1000);
  const requested = { from: iso(from * 1000), to: cutoff };
  const { all, groups } = bucketFlows(snapshot, from, fixtureCutoff, bucketSeconds[window], memberships);
  const sum = (buckets: FlowBucket[]) => ({
    buyUsd: buckets.reduce((value, [buy]) => value + buy, 0),
    sellUsd: buckets.reduce((value, [, sell]) => value + sell, 0),
  });
  const gross = sum(all);
  const participants = memberships.map(({ wallet }) => {
    const buy = snapshot.filter((trade) => trade.wallet === wallet && trade.side === 'buy');
    const sell = snapshot.filter((trade) => trade.wallet === wallet && trade.side === 'sell');
    const buyUsd = buy.reduce((value, trade) => value + trade.usd, 0);
    const sellUsd = sell.reduce((value, trade) => value + trade.usd, 0);
    return { wallet, buyUsd, sellUsd, netUsd: buyUsd - sellUsd, buyTrades: buy.length, sellTrades: sell.length };
  });
  const totals = {
    ...gross, netUsd: gross.buyUsd - gross.sellUsd, measurableTrades: snapshot.length,
    buyTrades: snapshot.filter(({ side }) => side === 'buy').length,
    sellTrades: snapshot.filter(({ side }) => side === 'sell').length,
    uniqueBuyers: participants.filter(({ buyTrades }) => buyTrades > 0).length,
    uniqueSellers: participants.filter(({ sellTrades }) => sellTrades > 0).length,
    uniqueWallets: new Set(snapshot.map(({ wallet }) => wallet)).size,
  };
  const coverage = {
    ...fixtureJob(mint, window, 'complete').result!.coverage,
    trades: truncated ? 'partial' as const : 'complete_indexed' as const, requested,
    earliest: snapshot[0]?.time ?? null, latest: snapshot.at(-1)?.time ?? null,
    rawRows: snapshot.length, observedTrades: snapshot.length,
    termination: truncated ? 'page_cap' as const : 'last_page' as const,
  };
  const activity = measureActivity(participants, snapshot, totals, { buyUsd: 0, sellUsd: 0 }, activityDefaults);

  const priceFor = (time: number) => {
    const minute = (time - fixtureCutoff) / 60;
    if (comparison) return .000074 - minute * .000000019
      + .000027 * Math.exp(-(((minute + 940) / 115) ** 2)) + .0000016 * Math.cos(minute / 58);
    return .000074 + .000015 * Math.exp(-(((minute + 450) / 260) ** 2)) + .000008 * Math.sin(minute / 183)
      + .000002 * Math.cos(minute / 9.2) + .0000018 * Math.sin(minute * .79);
  };
  const resolution = windows[window] >= 3600 ? 300 : 60;
  const candles = Array.from({ length: windows[window] / resolution }, (_, index) => {
    const at = from + index * resolution;
    const values = Array.from({ length: resolution / 60 + 1 }, (_, minute) => priceFor(at + minute * 60));
    return [at, values[0], Math.max(...values) * 1.009, Math.min(...values) * .992, values.at(-1)!, 15];
  });
  const chart: JobChart = {
    ...base.chart!, scope: 'single_pool', pool, currency: 'usd', fetchedAt: reviewTime,
    cutoff, from: requested.from, to: cutoff, intervalSeconds: resolution,
    coverage: truncated ? 'partial' : 'complete', candles: truncated ? candles.slice(-32) : candles,
    changePercent: truncated ? null : (candles.at(-1)![4] / candles[0][1] - 1) * 100,
  };
  const terminal = state === undefined || state === 'complete' || state === 'partial';
  const withShares = (key: FlowGroup) => {
    const sides = sum(groups![key]);
    return { ...sides, buyShare: shareOf(sides.buyUsd, totals.buyUsd), sellShare: shareOf(sides.sellUsd, totals.sellUsd) };
  };
  const sample = withShares('whales');
  const makers = withShares('volume_makers');
  const grossAll = totals.buyUsd + totals.sellUsd;
  const known = withShares('others_unknown');
  const classified = { buyShare: 1 - (known.buyShare ?? 0), sellShare: 1 - (known.sellShare ?? 0) };
  const { candles: _candles, ...price } = chart;
  return {
    ...base, mint: address, id: 'fixture-' + address + '-' + window, cutoff, from: requested.from,
    state: state ?? (truncated ? 'partial' : 'complete'), issue: truncated ? 'partial_trade_coverage' : null,
    chart: state === 'running' ? null : chart, price: state === 'running' ? null : price,
    metadata: {
      ...metadata(mint), name: truncated ? 'Truncated sample fixture' : 'Timeline fixture', symbol: 'DEMO',
      priceUsd: comparison ? Number(candles.at(-1)![4].toPrecision(4)) : candles.at(-1)![4], priceObservedAt: cutoff, valuation: { kind: 'market_cap', usd: 74_770 },
      liquidityUsd: 32_020, launchpad: null,
    },
    result: state === 'running' ? null : { totals, coverage, activity,
      insight: explainActivity(activity, activityDefaults, coverage.trades) },
    timeline: state === 'running' ? undefined : {
      datasetId: (truncated ? 'ac' : 'c4').repeat(32), bucketSeconds: bucketSeconds[window], all,
      groups: terminal && groups ? (comparison ? {
        experienced: groups.experienced, whales: groups.whales, others_unknown: groups.others_unknown,
      } : groups) : undefined,
    },
    enrichment: terminal ? {
      status: 'partial', eligible: 5, conclusive: 1, classified, dominanceCoverage: { buyShare: classified.buyShare - (sample.buyShare ?? 0),
        sellShare: classified.sellShare - (sample.sellShare ?? 0) },
      experienced: { flow: withShares('experienced'), coverage: classified },
      experiencedWallets: [wallets[0].wallet],
      ...(!comparison && { walletModel: 2, volumeMakers: { status: 'identified' as const, methodology: 2, count: 1, sampled: truncated,
        flow: makers, grossShare: shareOf(makers.buyUsd + makers.sellUsd, grossAll), evaluated: 3, uncertain: 0,
        labeled: { nonAdditive: true as const, count: 1, grossUsd: makers.buyUsd + makers.sellUsd, grossShare: shareOf(makers.buyUsd + makers.sellUsd, grossAll) },
        wallets: [wallets[4].wallet] } }),
      whales: { status: 'partial', timing: 'after_cutoff', activity: 'observed', count: 17, capturedAt: iso((fixtureCutoff + 3) * 1000),
        candidates: 20, excluded: 3, unresolved: 0, flow: sample, wallets: [{ wallet: wallets[1].wallet, experienced: false }] },
      earlyBuyers: comparison ? { status: 'unverified_launch' } : {
        status: 'verified', count: 30, flow: withShares('early_buyers'),
        wallets: [{ wallet: wallets[3].wallet, experienced: false }],
      },
    } : null,
  };
}
