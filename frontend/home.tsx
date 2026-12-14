import { DataAttribution } from './attribution.tsx';
import { useEffect, useRef, useState } from 'react';
import { mintAddress } from '../supabase/functions/_shared/mint.ts';
import { request, type FeedEvent, type FeedPage, type Filter, type Job } from './api.ts';
import { age, direction, insight, money, short, utc, valuationLabel, valuationTitle } from './display.ts';
import { Options, Skeleton, TokenImage } from './ui.tsx';
import { TokenSearch } from './search.tsx';
import { voice, type Voice } from './voice.ts';
import { snapshotQuery, type SnapshotRef } from './snapshot.tsx';
import { activityDefaults, explainActivity, insightCoverage, withCoverageWarning } from '../supabase/functions/_shared/activity.ts';
import { windows as windowSeconds } from '../supabase/functions/_shared/trades.ts';
import type { RecentAnalysis, RecentSummary } from '../supabase/functions/feed/service.ts';
import type { Valuation } from '../supabase/functions/_shared/valuation.ts';
import type { PublicWindow } from '../supabase/functions/_shared/public-windows.ts';

const filters = [['all', 'All'], ['pumping', 'Pumping'], ['dumping', 'Dumping']] as const;
const pageSize = 20;
const visible = 10;
const maxPagesPerBatch = 6;
const feedPath = (filter: Filter, cursor?: string) =>
  '/feed?' + new URLSearchParams({ filter, limit: String(pageSize), ...(cursor ? { cursor } : {}) });
const changeLabel = (value: number | null, exact = false) => value == null ? 'Price movement unavailable'
  : (value < 0 ? '−' : value > 0 ? '+' : '') + Math.abs(value).toLocaleString('en-US', {
    maximumFractionDigits: exact ? 20 : 1, notation: !exact && Math.abs(value) >= 1_000_000 ? 'compact' : 'standard',
  }) + '%';

function PriceMove({ value }: { value: number | null }) {
  const exact = changeLabel(value, true);
  return <span className={'move ' + direction(value)} title={exact}>
    <span aria-hidden="true">{value == null ? '—' : changeLabel(value)}</span>
    <span className="sr-only">{exact}</span>
  </span>;
}
type ExplorePage = FeedPage & { buffered: FeedEvent[] };

export type OpenToken = (mint: string, window?: PublicWindow, event?: FeedEvent, snapshot?: SnapshotRef) => void;
export const tokenUrl = (mint: string, window?: PublicWindow, snapshot?: SnapshotRef) =>
  '/token/' + mint + (window ? '?window=' + window : '') + (window && snapshot ? '&' + snapshotQuery(snapshot) : '');

export function Home({ open }: { open: OpenToken }) {
  const [filter, setFilter] = useState<Filter>('all');
  const [page, setPage] = useState<ExplorePage | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const cancelLoad = useRef<() => void>(() => {});
  const loadMore = useRef<() => void>(() => {});
  useEffect(() => {
    let active: AbortController | null = null;
    let current: ExplorePage | null = null;
    let target = visible;
    let lastRefresh = 0;

    async function load(mode: 'initial' | 'refresh' | 'more') {
      if (active || document.hidden || (mode === 'more' && !current?.nextCursor && !current?.buffered.length)) return;
      const controller = new AbortController();
      active = controller;
      if (mode !== 'more') lastRefresh = Date.now();
      if (mode !== 'refresh') setLoading(true);
      try {
        const isMore = mode === 'more';
        const size = isMore ? (current?.events.length ?? 0) + visible : target;
        const events = new Map<string, FeedEvent>();
        for (const event of isMore ? [...current!.events, ...current!.buffered] : []) events.set(event.token.mint, event);
        const cursors = new Set<string>();
        let cursor = isMore ? current?.nextCursor ?? undefined : undefined;
        const readLimit = mode === 'refresh' ? Math.min(24, maxPagesPerBatch + Math.ceil(size / pageSize) - 1) : maxPagesPerBatch;
        for (let i = 0; i < readLimit && events.size < size && (!isMore || cursor); i++) {
          if (cursor) cursors.add(cursor);
          const { data } = await request<FeedPage>(feedPath(filter, cursor), controller.signal);
          controller.signal.throwIfAborted();
          for (const event of data.events) {
            const mint = event.token.mint;
            if (mintAddress(mint) && !events.has(mint)) events.set(mint, event);
          }
          cursor = data.nextCursor && !cursors.has(data.nextCursor) ? data.nextCursor : undefined;
          if (!cursor || document.hidden) break;
        }
        controller.signal.throwIfAborted();
        if (document.hidden && mode === 'refresh') return;
        if (mode === 'refresh' && cursor && events.size < (current?.events.length ?? 0)) return;
        const ranked = [...events.values()];
        current = { events: ranked.slice(0, size), buffered: ranked.slice(size), nextCursor: cursor ?? null };
        if (isMore) target = size;
        setPage(current);
        setError('');
      } catch {
        if (controller.signal.aborted || (mode === 'refresh' && current)) return;
        setError(mode === 'more' ? 'Could not load more activity. Try again.' : 'The activity feed is temporarily unavailable.');
      } finally {
        active = null;
        if (!controller.signal.aborted && mode !== 'refresh') setLoading(false);
      }
    }

    const refreshWhenDue = () => {
      if (!document.hidden && (!lastRefresh || Date.now() - lastRefresh >= 60_000)) {
        void load(current ? 'refresh' : 'initial');
      }
    };
    loadMore.current = () => { void load('more'); };
    cancelLoad.current = () => active?.abort();
    refreshWhenDue();
    const timer = setInterval(refreshWhenDue, 60_000);
    document.addEventListener('visibilitychange', refreshWhenDue);
    return () => {
      active?.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshWhenDue);
    };
  }, [filter, revision]);

  function refresh(next: Filter) {
    cancelLoad.current();
    setLoading(true);
    setPage(null);
    setError('');
    setFilter(next);
    setRevision((previous) => previous + 1);
  }

  return <>
    <section className="hero" aria-labelledby="home-title">
      <h1 id="home-title">WTF happened to <span className="verdict">your coin?</span></h1>
      <p>Know who's buying. Know who's dumping.</p>
      <TokenSearch open={open} placement="home" />
      <div className="powered">Built for Solana.</div>
    </section>
    <div className="home-columns">
      <LatestScans open={open} />
      <section className="panel feed-panel" aria-labelledby="feed-title">
        <div className="section-title">
          <div>
            <h2 id="feed-title">Trending</h2>
            <div className="data-credit"><DataAttribution /></div>
          </div>
          <Options label="Activity filter" value={filter} options={filters} select={(next) => next !== filter && refresh(next)} periods />
        </div>
        <div aria-busy={loading}>
          {page?.events.map((event) => {
            const snapshot = { kind: 'event', id: String(event.id) } as const;
            return <ScanRow key={event.token.mint} token={event.token} window={event.window} snapshot={snapshot}
              changePercent={event.price.changePercent} insight={feedVoice(event)}
              time={event.timestamp} timeLabel="Event at" open={() => open(event.token.mint, event.window, event, snapshot)} />;
          })}
          {loading && !page && <RowSkeletons label="Loading trending activity…" />}
          {!loading && !error && page?.events.length === 0 && <div className="feed-message" role="status">No activity observed in the last 24 hours for this filter.</div>}
        </div>
        {error && <div className="feed-message" role="status">{error}{!page && <button type="button" className="outline" onClick={() => refresh(filter)}>Try again</button>}</div>}
        {(page?.nextCursor || !!page?.buffered.length) && <div className="more"><button type="button" className="outline" onClick={() => loadMore.current()} disabled={loading}>
          {loading ? 'Loading…' : 'Load more'}</button></div>}
      </section>
    </div>
  </>;
}

type RowToken = { mint: string; name: string | null; symbol: string | null; imageUrl: string | null;
  imageFallbackUrl?: string | null; valuation?: Valuation | null };

/** One compact row for Latest Scans and Trending: identity and headline left, move and context right. */
function ScanRow({ token, window, snapshot, changePercent, insight: copy, time, timeLabel, open }: {
  token: RowToken; window: PublicWindow; snapshot: SnapshotRef; changePercent: number | null; insight: Voice;
  time: string; timeLabel: string; open: () => void;
}) {
  const ticker = token.symbol || token.name || short(token.mint);
  const fdv = valuationTitle(token.valuation);
  return <a className="scan-row" href={tokenUrl(token.mint, window, snapshot)} onClick={(click) => {
    if (click.metaKey || click.ctrlKey || click.shiftKey || click.altKey) return;
    click.preventDefault();
    open();
  }}>
    <TokenImage name={ticker} url={token.imageUrl} fallbackUrl={token.imageFallbackUrl} lazy />
    <div className="scan-main">
      <div className="scan-title"><strong title={token.name ?? undefined}>{ticker}</strong>
        {token.symbol && token.name && token.symbol.toLowerCase() !== token.name.toLowerCase() && <small>{token.name}</small>}</div>
      <div className="scan-headline" title={copy.detail || undefined}>{copy.headline}</div>
    </div>
    <div className="scan-side">
      <div className="scan-move"><PriceMove value={changePercent} /><small>{window}</small></div>
      <div className="scan-context">
        <span title={fdv}>{valuationLabel(token.valuation)}{fdv && <span className="sr-only"> ({fdv})</span>}
          {' '}<span className="num">{money(token.valuation?.usd)}</span></span>
        <span aria-hidden="true"> · </span>
        <time dateTime={time} title={timeLabel + ' ' + utc(time)}>{age(time)}</time>
      </div>
    </div>
    <svg className="feed-arrow" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <path d="M3 8h10m-4-4 4 4-4 4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  </a>;
}

function RowSkeletons({ label }: { label: string }) {
  return <>
    <span className="sr-only" role="status">{label}</span>
    {Array.from({ length: 5 }, (_, index) => <div className="scan-row" key={index} aria-hidden="true">
      <Skeleton className="coin" /><div className="scan-main"><Skeleton /><Skeleton className="skeleton-detail" /></div>
      <Skeleton /><span />
    </div>)}
  </>;
}

export const feedVoice = (event: FeedEvent): Voice => event.analysis?.insight
  ? voice(event.analysis.insight)
  : { headline: 'Data went AFK.', detail: 'Wallet activity unavailable for this event.', partial: false };

/** Re-runs the same presentation as the token page on the stored facts. Older rows without facts stay neutral. */
export function recentVoice(summary: RecentSummary | null, window?: PublicWindow): Voice {
  if (!summary) return { headline: 'Scan recorded.', detail: 'Insight details unavailable for this earlier scan.', partial: false };
  const change = summary.price?.coverage === 'complete' ? summary.price.changePercent ?? 0 : 0;
  const side = change < 0 ? 'sell' : change > 0 ? 'buy' : undefined;
  const found = summary.activity?.buy && summary.activity.sell
    ? (() => {
      const result = explainActivity(summary.activity as unknown as Parameters<typeof explainActivity>[0], activityDefaults, summary.coverage.trades, side);
      return { ...result, text: withCoverageWarning(result.text, window
        ? insightCoverage(summary.coverage, windowSeconds[window]) : summary.coverage.trades) };
    })() : summary.insight;
  const job = { window, state: summary.state, cutoff: summary.cutoff, price: summary.price, enrichment: summary.enrichment,
    result: { totals: summary.totals, coverage: summary.coverage, activity: summary.activity, insight: found } } as unknown as Job;
  return insight(job) ?? voice(found.text);
}

function LatestScans({ open }: { open: OpenToken }) {
  const [analyses, setAnalyses] = useState<RecentAnalysis[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revision, retry] = useState(0);
  const loaded = useRef(0);
  useEffect(() => {
    let active: AbortController | null = null;
    let lastRead = -Infinity;
    async function load() {
      // Refresh the first page only while nothing extra is loaded, so Load more keeps its place.
      if (document.hidden || active || Date.now() - lastRead < 60_000 || loaded.current > visible) return;
      const controller = new AbortController();
      active = controller;
      lastRead = Date.now();
      try {
        const { data } = await request<{ analyses: RecentAnalysis[]; nextCursor?: string | null }>('/feed/recent?limit=' + visible, controller.signal);
        controller.signal.throwIfAborted();
        loaded.current = data.analyses.length;
        setAnalyses(data.analyses);
        setCursor(data.nextCursor ?? null);
        setUnavailable(false);
      } catch {
        if (!controller.signal.aborted) setUnavailable(true);
      } finally {
        active = null;
      }
    }
    void load();
    const timer = setInterval(load, 60_000);
    document.addEventListener('visibilitychange', load);
    return () => {
      active?.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', load);
    };
  }, [revision]);

  async function more() {
    if (!cursor || busy) return;
    setBusy(true);
    try {
      const { data } = await request<{ analyses: RecentAnalysis[]; nextCursor?: string | null }>(
        '/feed/recent?' + new URLSearchParams({ limit: String(visible), cursor }), AbortSignal.timeout(10_000));
      const seen = new Set(analyses?.map(({ token }) => token.mint));
      const next = [...(analyses ?? []), ...data.analyses.filter(({ token }) => !seen.has(token.mint))];
      loaded.current = next.length;
      setAnalyses(next);
      setCursor(data.nextCursor ?? null);
    } catch {
      setUnavailable(true);
    } finally {
      setBusy(false);
    }
  }

  return <section className="panel feed-panel latest-panel" aria-labelledby="latest-title">
    <div className="section-title">
      <div>
        <h2 id="latest-title">Latest Scans</h2>
        <div className="data-credit"><DataAttribution /></div>
      </div>
    </div>
    <div aria-busy={!analyses && !unavailable}>
      {analyses?.map(({ token, analyzedAt, window, changePercent, summary, snapshotId }) => {
        // Immutable snapshot ids keep older links valid after a newer scan of the same token.
        const snapshot: SnapshotRef = snapshotId ? { kind: 'snapshot', id: snapshotId } : { kind: 'scan', at: analyzedAt };
        return <ScanRow key={token.mint} token={token} window={window} changePercent={changePercent} insight={recentVoice(summary ?? null, window)}
          snapshot={snapshot} time={analyzedAt} timeLabel="Scanned" open={() => open(token.mint, window, undefined, snapshot)} />;
      })}
      {!analyses && !unavailable && <RowSkeletons label="Loading latest scans…" />}
      {unavailable && <div className="feed-message" role="status">Latest scans are temporarily unavailable.
        <button type="button" className="outline" onClick={() => { setUnavailable(false); retry((value) => value + 1); }}>Try again</button>
      </div>}
      {!unavailable && analyses?.length === 0 && <div className="feed-message" role="status">No recent public scans.</div>}
    </div>
    {cursor && <div className="more"><button type="button" className="outline" onClick={() => void more()} disabled={busy}>
      {busy ? 'Loading…' : 'Load more'}</button></div>}
  </section>;
}
