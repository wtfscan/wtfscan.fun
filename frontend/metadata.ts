import { age, utc } from './display.ts';
import type { Metadata } from './api.ts';

export function metadataTime(value: string | null | undefined, now: number) {
  const timestamp = Date.parse(value ?? '');
  return Number.isFinite(timestamp) && timestamp <= now ? timestamp : null;
}

export type MergedMetadata = Metadata & { priceFetchedAt: string | null };

export function mergeMetadata(previous: (Metadata & { priceFetchedAt?: string | null }) | null,
  incoming: Metadata, now = Date.now()): MergedMetadata {
  const fetchTime = (item: Metadata) => metadataTime(item.fetchedAt, now) ?? -Infinity;
  const priceFetch = (item: Metadata & { priceFetchedAt?: string | null }) =>
    metadataTime(item.priceFetchedAt === undefined ? item.fetchedAt : item.priceFetchedAt, now) ?? -Infinity;
  const validPrice = (item: Metadata) => Number.isFinite(item.priceUsd) && item.priceUsd! > 0;
  const observation = (item: Metadata) => metadataTime(item.priceObservedAt, now);
  const latest = previous && fetchTime(previous) > fetchTime(incoming) ? previous : incoming;
  const priced = [incoming, ...(previous ? [previous] : [])].filter(validPrice).sort((a, b) =>
    (observation(b) ?? -Infinity) - (observation(a) ?? -Infinity) || priceFetch(b) - priceFetch(a))[0];
  const observed = priced && observation(priced);
  return { ...latest, priceFetchedAt: priced && Number.isFinite(priceFetch(priced))
    ? new Date(priceFetch(priced)).toISOString() : null, priceUsd: priced?.priceUsd ?? null, priceObservedAt: observed != null
    ? new Date(observed).toISOString() : null };
}

export function valuationFreshness(metadata: Metadata | null, now: number) {
  if (!metadata?.valuation) return null;
  const retrieved = metadataTime(metadata.fetchedAt, now);
  const stale = metadata.stale || Date.parse(metadata.freshUntil) <= now
    || (retrieved !== null && now - retrieved >= 300_000);
  const elapsed = retrieved === null ? 'age unknown' : age(metadata.fetchedAt, now).toLowerCase();
  return {
    label: (stale ? 'Stale cache · ' : 'Metadata ') + elapsed,
    title: 'Valuation observation time unavailable. ' + (retrieved === null
      ? 'Metadata retrieval time unavailable.' : 'Metadata retrieved ' + utc(metadata.fetchedAt) + '.'),
  };
}
