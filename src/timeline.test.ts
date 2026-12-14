import { describe, expect, it } from 'vitest';
import { bucketFlows, bucketSeconds, type FlowBucket } from '../supabase/functions/_shared/timeline.ts';
import { windows } from '../supabase/functions/_shared/trades.ts';
import type { ObservedTrade } from '../supabase/functions/_shared/activity.ts';

const total = (buckets: FlowBucket[]) => buckets.reduce<FlowBucket>((a, b) =>
  [a[0] + b[0], a[1] + b[1], a[2] + b[2]], [0, 0, 0]);
const time = (seconds: number) => new Date(seconds * 1000).toISOString();

describe('immutable trade buckets', () => {
  it.each(Object.entries(bucketSeconds) as [keyof typeof windows, number][])(
    'reconciles and places every swap once in %s', (window, step) => {
      const from = 1_794_000_013;
      const cutoff = from + windows[window];
      const swaps: ObservedTrade[] = [
        { id: 'a', wallet: 'early', usd: 700.125, side: 'buy', time: time(from) },
        { id: 'b', wallet: 'whale', usd: 12.25, side: 'sell', time: time(from + step) },
        { id: 'c', wallet: null, usd: 20.875, side: 'buy', time: time(cutoff) },
        { id: 'd', wallet: 'unknown', usd: 0, side: 'buy', time: time(cutoff) },
        { id: 'e', wallet: 'experienced', usd: 15.5, side: 'sell', time: time(cutoff - 1) },
      ];
      const initial = bucketFlows(swaps, from, cutoff, step);
      const terminal = bucketFlows(swaps, from, cutoff, step, [
        { wallet: 'early', primary: 'early_buyers' }, { wallet: 'whale', primary: 'whales' },
        { wallet: 'experienced', primary: 'experienced' },
      ]);
      expect(initial.groups).toBeUndefined();
      expect(initial.all).toHaveLength(windows[window] / step);
      expect(initial.all).toEqual(terminal.all);
      expect(initial.all[0]).toEqual([700.125, 0, 1]);
      expect(initial.all[1]).toEqual([0, 12.25, 1]);
      expect(initial.all.at(-1)).toEqual([20.875, 15.5, 3]);
      expect(total(initial.all)).toEqual([721, 27.75, 5]);
      expect(total(terminal.groups!.others_unknown)).toEqual([20.875, 0, 2]);
      expect(total(Object.values(terminal.groups!).map(total))).toEqual(total(initial.all));
      expect(terminal.all.reduce((net, [buy, sell]) => net + buy - sell, 0)).toBe(721 - 27.75);
    },
  );

  it('can slice a compatible complete sample at the very same cutoff', () => {
    const cutoff = 1_794_000_000;
    const swaps: ObservedTrade[] = [
      { id: 'early', wallet: null, usd: 20, side: 'buy', time: time(cutoff - 1000) },
      { id: 'late', wallet: null, usd: 10, side: 'sell', time: time(cutoff - 45) },
    ];
    expect(total(bucketFlows(swaps, cutoff - windows['1H'], cutoff, 300).all)).toEqual([20, 10, 2]);
    expect(total(bucketFlows(swaps, cutoff - windows['5M'], cutoff, 30).all)).toEqual([0, 10, 1]);
  });
});
