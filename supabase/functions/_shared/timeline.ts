import type { ObservedTrade } from './activity.ts';
import type { Cohort } from './cohorts.ts';

export const bucketSeconds = { '5M': 30, '15M': 60, '1H': 300, '4H': 900, '6H': 900, '24H': 3600 } as const;

export type FlowGroup = Cohort;
export type FlowBucket = [buyUsd: number, sellUsd: number, swaps: number];
export type Timeline = {
  datasetId: string;
  bucketSeconds: number;
  all: FlowBucket[];
  /** Covered fraction of each bucket when the swap dataset is partial; 0 means unknown, never zero flow. */
  coverage?: number[];
  groups?: Partial<Record<FlowGroup, FlowBucket[]>>;
};

type Membership = { wallet: string; primary: FlowGroup };

export function bucketFlows(trades: readonly ObservedTrade[], from: number, to: number, seconds: number, wallets?: readonly Membership[]) {
  const empty = () => Array.from({ length: Math.ceil((to - from) / seconds) }, (): FlowBucket => [0, 0, 0]);
  const all = empty();
  const groups = wallets ? { experienced: empty(), volume_makers: empty(), whales: empty(), early_buyers: empty(), fresh: empty(), others_unknown: empty() } : undefined;
  const primary = new Map(wallets?.map(({ wallet, primary }) => [wallet, primary]));
  for (const trade of trades) {
    const time = Date.parse(trade.time ?? '') / 1000;
    if (!Number.isFinite(time) || time < from || time > to) continue;
    // The existing indexed sample includes the exact cutoff. Interior boundaries belong to the next bucket.
    const index = Math.min(all.length - 1, Math.floor((time - from) / seconds));
    const side = trade.side === 'buy' ? 0 : 1;
    all[index][side] += trade.usd;
    all[index][2]++;
    if (groups) {
      const amounts = groups[(trade.wallet && primary.get(trade.wallet)) || 'others_unknown'][index];
      amounts[side] += trade.usd;
      amounts[2]++;
    }
  }
  return { all, groups };
}
