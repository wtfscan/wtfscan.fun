import type { RecentAnalysis } from '../supabase/functions/feed/service.ts';
import type { HolderResponse } from '../supabase/functions/holder-intelligence/metrics.ts';
import { events, reviewTime, timelineMint } from './fixtures.ts';

export const ready: HolderResponse = {
  status: 'ready', mint: timelineMint, capturedAt: reviewTime,
  count: 26, candidates: 40, excluded: 10, unresolved: 4, authorities: 26, rankThrough: 40,
  behavior: { organic: 4, organicShare: 0.3, volumeMakers: 2, others: 5, insufficient: 15 },
  concentration: { share: 0.201, denominator: 'total' },
  entry: { basis: 'price', count: 18, mean: 0.000051963424146608695, median: 0.00004493643662 }, conviction: null,
  portfolioMethodology: 2, portfolio: { count: 23, mean: 2610, median: 2280 },
  pnl: { count: 11, usd: 2400, profitable: 8, medianReturn: 53.2, returnCount: 10 },
  allocation: { evaluated: 24, complete: 23, priced: 22, usd: 30_000, oldestAt: '2026-12-13T09:00:00.000Z', assets: [
    { mint: 'native:sol', symbol: 'SOL', image: null, usd: 20_000, holders: 11, share: 2 / 3 },
    { mint: 'test', symbol: 'USDC', image: null, usd: 10_000, holders: 4, share: 1 / 3 },
  ] },
};
export const demoHolder: HolderResponse = {
  ...ready, methodology: 3, working: false, portfolioMethodology: 3, investigated: 26,
  entry: { basis: 'price', count: 24, mean: 0.00065439, median: 0.00035573 },
  entryValuation: { basis: 'estimated_fdv', count: 24, mean: 654390, median: 355730 },
  entryMarketCap: { basis: 'estimated_mcap', count: 24, mean: 8300, median: 7680 },
  minimumConviction: { count: 11, mean: 1_036_800, median: 864_000, ageShare: null },
  pnl: { ...ready.pnl!, verified: { count: 1, usd: 200, profitable: 1, medianReturn: 20, returnCount: 1 },
    estimated: { count: 10, usd: 2200, profitable: 7, medianReturn: 58.3, returnCount: 9 } },
  allocation: { ...ready.allocation, partial: 20, omitted: 42, assets: [
    { mint: 'native:sol', symbol: 'SOL', image: null, usd: 12_600, holders: 11, share: 0.42 },
    { mint: 'usdc', symbol: 'USDC', image: null, usd: 7_110, holders: 4, share: 0.237 },
    { mint: 'wbtc', symbol: 'WBTC', image: null, usd: 4_200, holders: 3, share: 0.14 },
    { mint: 'jup', symbol: 'JUP', image: null, usd: 2_400, holders: 2, share: 0.08 },
    { mint: 'wif', symbol: 'WIF', image: null, usd: 1_800, holders: 3, share: 0.06 },
    { mint: 'others', symbol: 'Others', image: null, usd: 1_890, holders: 4, share: 0.063 },
  ] },
};

// Deterministic display data for the browser demo.
export const demoScans: RecentAnalysis[] = events.slice(0, 7).map(({ token, timestamp, window, price, observedVolumeUsd }) => ({
  token: { ...token, valuation: token.valuation ?? null }, window, analyzedAt: timestamp,
  snapshotId: null, changePercent: price.changePercent,
  observedVolumeUsd: observedVolumeUsd ?? null, summary: null,
}));
