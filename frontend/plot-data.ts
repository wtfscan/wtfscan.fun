import type { FlowBucket, Timeline } from '../supabase/functions/_shared/timeline.ts';
import type { JobChart } from './api.ts';

/**
 * Public wallet groups. Stored series keep their original ids: Organic is `experienced` (Frequent Traders on snapshots
 * saved before wallet model 2) and Others is `others_unknown`.
 */
export type ViewGroup = 'organic' | 'volume_makers' | 'whales' | 'early_buyers' | 'fresh' | 'others';
const stored = { organic: 'experienced', volume_makers: 'volume_makers', whales: 'whales', early_buyers: 'early_buyers',
  fresh: 'fresh', others: 'others_unknown' } as const;

export function closingCandles(candles: JobChart['candles'] | undefined, cadence: number, from: number, cutoff: number) {
  return (candles ?? []).filter(([time]) => time + cadence > from && time + cadence <= cutoff);
}

/** One group's stored buckets. */
export function groupSeries(timeline: Pick<Timeline, 'all' | 'groups'> | undefined, id: ViewGroup | 'all'): FlowBucket[] | undefined {
  if (!timeline) return undefined;
  return id === 'all' ? timeline.all : timeline.groups?.[stored[id]];
}

export function flowLimit(timeline: Timeline | undefined, groups: readonly ViewGroup[]) {
  let limit = 0;
  for (const buckets of [timeline?.all, ...groups.map((id) => groupSeries(timeline, id))]) {
    for (const [buy, sell] of buckets ?? []) limit = Math.max(limit, Math.abs(buy - sell));
  }
  return limit;
}
