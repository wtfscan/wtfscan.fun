// TASK-045: the largest enrichment the analysis service can publish, built from its own output shape.
import { bucketSeconds } from '../supabase/functions/_shared/timeline.ts';
import { windows } from '../supabase/functions/_shared/trades.ts';

const digits = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
/** A 44-character address, the longest Solana base58 form. */
export const address = (index: number) => digits[index % 58] + digits[Math.floor(index / 58) % 58] + 'z'.repeat(42);
/**
 * Doubles that need the most jsonb numeric storage (17 significant digits spread over the most base-10000 groups).
 * Measured: 20 bytes per value in an array, against 10 for 0.
 */
const worst = [0.30000000000000004, 12345.678901234567, 1.2345678901234567e-7, 1.2345678901234567e+21, 31.461044714891536];
const value = (index: number) => worst[index % worst.length] * (1 + index * 1e-13);
const flow = (seed: number) => ({ buyUsd: value(seed), netUsd: value(seed + 1), sellUsd: value(seed + 2),
  buyShare: value(seed + 3), sellShare: value(seed + 4), buyTrades: 99_999, sellTrades: 99_999 });
const shares = (seed: number) => ({ buyShare: value(seed), sellShare: value(seed + 1) });

/**
 * Rankings hold at most 5 wallets each (net, buyers, sellers), so at most 15 distinct ranked wallets appear in any
 * wallet list. Every list is filled to 15 here, and all five stored groups carry dense buckets, although one wallet
 * has a single primary group: this is an upper bound, not a reachable payload.
 */
export function worstCaseEnrichment(window: keyof typeof bucketSeconds) {
  const length = Math.ceil(windows[window] / bucketSeconds[window]);
  const ranked = Array.from({ length: 15 }, (_, index) => address(index));
  const series = (group: number) => Array.from({ length }, (_, index) =>
    [value(group * 100 + index), value(group * 100 + index + 50), 99_999]);
  return {
    poolCoverage: { pool: address(99), currency: 'usd', from: '2026-12-10T18:57:00.000Z', to: '2026-12-11T18:57:00.000Z',
      candleUsd: value(7), observedUsd: value(8) },
    earlyBuyers: { status: 'verified', methodology: 2, flow: flow(10), activity: 'observed', count: 99_999,
      wallets: ranked.map((wallet) => ({ wallet, experienced: true })) },
    whales: { status: 'partial', methodology: 'large-token-account-authorities-v1', flow: flow(20), count: 20,
      capturedAt: '2026-12-11T18:57:17.000Z', timing: 'at_or_before_cutoff', candidates: 20, excluded: 20, unresolved: 20,
      activity: 'incomplete', wallets: ranked.map((wallet) => ({ wallet, experienced: true })) },
    freshWallets: { status: 'identified', methodology: 'helius-indexed-age-v1', flow: flow(30), count: 99_999,
      activity: 'incomplete', eligible: 99_999, older: 99_999, unknown: 99_999, cacheHits: 99_999, lookups: 99_999,
      reusedSwapEvidence: 99_999, wallets: ranked },
    dominanceCoverage: shares(40),
    classified: shares(42),
    experienced: { flow: flow(50), coverage: shares(60), status: 'partial', qualifying: 99_999 },
    experiencedWallets: ranked,
    timelineGroups: { others_unknown: series(1), experienced: series(2), early_buyers: series(3), whales: series(4), fresh: series(5) },
    status: 'partial', conclusive: 99_999, eligible: 99_999, cacheOnly: false, cachedWallets: 99_999,
  };
}
