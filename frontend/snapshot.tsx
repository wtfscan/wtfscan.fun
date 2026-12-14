import { useEffect, useState } from 'react';
import type { PublicWindow } from '../supabase/functions/_shared/public-windows.ts';
import type { RecentAnalysis } from '../supabase/functions/feed/service.ts';
import { ApiError, request, type FeedEvent, type Job, type Metadata } from './api.ts';
import { percent, utc } from './display.ts';
import { feedVoice, recentVoice } from './home.tsx';
import { Token, type Saved } from './token.tsx';

/**
 * Snapshot identity lives in the URL, so it survives reload and new tabs. `snapshot` is the immutable saved analysis;
 * `event` and `scan` resolve through the Feed to that snapshot, or to retained aggregates when none was kept.
 */
export type SnapshotRef = { kind: 'snapshot'; id: string } | { kind: 'event'; id: string } | { kind: 'scan'; at: string };
type Found = { kind: 'event'; snapshotId?: string | null; event: FeedEvent & { snapshotId?: string | null };
  publishedAt: string; drained: boolean } | { kind: 'scan'; analysis: RecentAnalysis };
type SavedJob = Job & { metadata: Metadata | null;
  snapshot: { id: string; version: number; source: 'analysis' | 'discovery'; savedAt: string; expiresAt: string; eventId: number | null } };
type Resolved = { status: 'loading' } | { status: 'ready'; job: SavedJob; found: Found | null }
  | { status: 'unavailable'; found: Found | null };

export const snapshotQuery = (ref: SnapshotRef) => ref.kind === 'snapshot' ? 'snapshot=' + ref.id
  : ref.kind === 'event' ? 'event=' + ref.id : 'scan=' + encodeURIComponent(ref.at);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function snapshotRef(query: URLSearchParams, prefix = ''): SnapshotRef | null {
  const id = query.get(prefix + 'snapshot');
  if (id && uuid.test(id)) return { kind: 'snapshot', id };
  const event = query.get(prefix + 'event');
  if (event && /^[1-9]\d{0,15}$/.test(event)) return { kind: 'event', id: event };
  const at = query.get(prefix + 'scan');
  return at && Number.isFinite(Date.parse(at)) ? { kind: 'scan', at } : null;
}

/** Read-only: Feed and saved-snapshot reads only. Never starts an analysis, a context lookup or a provider request. */
function useResolved(mint: string, ref: SnapshotRef) {
  const [resolved, setResolved] = useState<Resolved>({ status: 'loading' });
  const key = snapshotQuery(ref);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setResolved({ status: 'loading' });
    (async () => {
      let found: Found | null = null;
      let id = ref.kind === 'snapshot' ? ref.id : null;
      if (ref.kind !== 'snapshot') {
        const path = '/feed/snapshot?' + (ref.kind === 'event' ? 'event=' + ref.id : new URLSearchParams({ mint, at: ref.at }));
        const { data } = await request<Found>(path, signal);
        const token = data.kind === 'event' ? data.event.token : data.analysis.token;
        if (token.mint !== mint) throw new ApiError(404, 0);
        found = data;
        id = data.kind === 'event' ? data.snapshotId ?? data.event.snapshotId ?? null : data.analysis.snapshotId ?? null;
      }
      if (id) {
        try {
          const { data } = await request<SavedJob>('/analysis/snapshots/' + id, signal);
          if (data.mint === mint) return setResolved({ status: 'ready', job: data, found });
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 404)) throw error;
        }
      }
      setResolved({ status: 'unavailable', found });
    })().catch(() => {
      if (!signal.aborted) setResolved({ status: 'unavailable', found: null });
    });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mint, key]);
  return resolved;
}

/** Retained aggregates of a row whose full snapshot was not kept. Never used to draw charts or wallet groups. */
function retained(found: Found): NonNullable<Saved['fallback']> {
  if (found.kind === 'event') {
    const { event } = found;
    const voice = feedVoice(event);
    return { headline: voice.headline, detail: voice.detail, change: event.price.changePercent, cutoff: event.timestamp,
      window: event.window as PublicWindow, name: event.token.name, symbol: event.token.symbol,
      imageUrl: event.token.imageUrl, valuation: event.token.valuation };
  }
  const { analysis } = found;
  const voice = recentVoice(analysis.summary, analysis.window);
  return { headline: voice.headline, detail: voice.detail, change: analysis.changePercent,
    cutoff: analysis.summary?.cutoff ?? analysis.analyzedAt, window: analysis.window, name: analysis.token.name,
    symbol: analysis.token.symbol, imageUrl: analysis.token.imageUrl, valuation: analysis.token.valuation };
}

/** A saved snapshot in the standard token analysis layout. */
export function SavedToken({ mint, window, snapshot, scanLive }: {
  mint: string; window: PublicWindow | null; snapshot: SnapshotRef; scanLive: (window: PublicWindow) => void;
}) {
  const resolved = useResolved(mint, snapshot);
  const job = resolved.status === 'ready' ? resolved.job : null;
  const found = resolved.status === 'loading' ? null : resolved.found;
  const fallback = !job && found ? retained(found) : undefined;
  const shown = job?.window ?? fallback?.window ?? window;
  const saved: Saved = {
    status: resolved.status, job, metadata: job?.metadata ?? null, savedAt: job?.snapshot.savedAt ?? null,
    source: job?.snapshot.source ?? null, fallback, scanLive,
    link: location.origin + '/token/' + mint + '?window=' + (shown ?? '15M') + '&'
      + snapshotQuery(job ? { kind: 'snapshot', id: job.snapshot.id } : snapshot),
  };
  const ignore = () => {};
  return <Token mint={mint} window={shown} select={ignore} resolve={ignore} saved={saved} />;
}

/** Shown above a live analysis opened from a snapshot, so the earlier move is never read as current. */
export function HistoricalNote({ mint, from, back }: { mint: string; from: SnapshotRef; back: () => void }) {
  const resolved = useResolved(mint, from);
  const job = resolved.status === 'ready' ? resolved.job : null;
  const found = resolved.status === 'loading' ? null : resolved.found;
  const fallback = found ? retained(found) : null;
  const ready = job ? { change: job.price?.coverage === 'complete' ? job.price.changePercent : fallback?.change ?? null,
    window: job.window, cutoff: job.cutoff } : fallback;
  const source = from.kind === 'event' || job?.snapshot.source === 'discovery' ? 'trending event' : 'saved scan';
  return <div className="historical-note" role="note">
    <span><strong>Live scan from now.</strong> {ready
      ? <>The earlier {source} ({percent(ready.change)} · {ready.window} · <time dateTime={ready.cutoff}>{utc(ready.cutoff)}</time>) is a separate saved snapshot.</>
      : 'The row you opened is a separate saved snapshot.'}</span>
    <button type="button" className="outline" onClick={back}>View snapshot</button>
  </div>;
}
