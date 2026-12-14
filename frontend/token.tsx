import { DataAttribution } from './attribution.tsx';
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { publicWindows, type PublicWindow } from '../supabase/functions/_shared/public-windows.ts';
import { windows } from '../supabase/functions/_shared/trades.ts';
import { volumeMakerMethodology } from '../supabase/functions/_shared/volume-makers.ts';
import { ApiError, analyze, compatibleChart, pending, previewJob, request, tokenCache, type FeedEvent, type Job, type JobChart, type Metadata } from './api.ts';
import { analysisProgress, direction, groupStatus, duration, exact, insight, materiallySampled, measured, money, observedSpan, percent, poolAge, poolVolume, swapScope, precisePrice, priceTick, share, short, signed, solscan, utc, valuationLabel, valuationTitle } from './display.ts';
import { availableGroups, CapitalFlow, GroupEvidence, TopWallets } from './panels.tsx';
import { Timeline } from './chart.tsx';
import { HolderIntelligence, useHolders } from './holders.tsx';
import type { GroupStatusOf, TimelineGroup } from './cohort.tsx';
import { ShareDialog, ShareIcon, type IntelligenceModule, type ShareSelection } from './share.tsx';
import { safeImage, type HolderShareSnapshot, type ShareIdentity } from './share-card.ts';
import type { ReadyHolder } from './holder-display.ts';
import { mergeMetadata, metadataTime, valuationFreshness, type MergedMetadata } from './metadata.ts';
import { Glyph, InfoTip, MethodDialog, Options, Skeleton, TokenImage } from './ui.tsx';

type Context = { mint: string; window: PublicWindow; metadata: Metadata | null };
type Scan = { window: PublicWindow; job?: Job; attempt?: Job; error?: string; busy: boolean };
/** A saved snapshot shown in the standard layout. It never triggers analysis, context or cache requests. */
export type Saved = {
  status: 'loading' | 'ready' | 'unavailable';
  job: Job | null; metadata: Metadata | null; savedAt: string | null; link: string;
  source: 'analysis' | 'discovery' | null;
  /** Retained aggregates for snapshots whose chart and wallet data were not kept. */
  fallback?: { headline: string; detail?: string; change: number | null; cutoff: string; window: PublicWindow;
    name: string | null; symbol: string | null; imageUrl: string | null; valuation: FeedEvent['token']['valuation'] | null };
  scanLive: (window: PublicWindow) => void;
};
const budgetHeld = (issue?: string | null) => issue === 'daily_budget_exhausted'
  || issue === 'validation_budget_exhausted' || issue === 'global_budget_exhausted';

const periods = publicWindows.map((window) => [window, window] as const);
/** Share of the requested window inside exact spans, as a whole percentage. */
const layerShare = (covered: readonly (readonly [string, string])[], requested: { from: string | null; to: string | null }) => {
  const seconds = covered.reduce((sum, [a, b]) => sum + (Date.parse(b) - Date.parse(a)) / 1000 + 1, 0);
  return Math.round(100 * Math.min(1, seconds / ((Date.parse(requested.to ?? '') - Date.parse(requested.from ?? '')) / 1000 + 1))) + '%';
};
const issueMessage = (issue: string | null | undefined) => {
  switch (issue) {
    case 'daily_budget_exhausted':
    case 'global_budget_exhausted':
    case 'validation_budget_exhausted': return 'New scans are currently paused. Cached analyses may still be available.';
    case 'analysis_budget_exhausted': return 'This scan reached its data request limit.';
    case 'wallet_groups_not_classified': return 'Wallet groups were not classified for this Trending event. Price and swap totals come from the scanner run.';
    case 'partial_trade_coverage': return 'Swap pagination ended before full indexed coverage was reached.';
    case 'chart_coverage_incomplete': return 'Some completed price candles were unavailable.';
    case 'provider_rate_limited': return 'The data provider limited requests for this scan.';
    case 'provider_quota': return 'The data provider quota is currently unavailable.';
    case 'provider_unavailable': return 'The data provider is temporarily unavailable.';
    case 'provider_timeout': return 'The data provider timed out during this scan.';
    case 'wallet_timeline_not_saved': return 'Wallet groups were saved without their flow timeline.';
    case 'trade_snapshot_changed': return 'The first observed snapshot is retained because the later trade sample changed.';
    default: return 'Some analysis data is temporarily unavailable.';
  }
};

function useScan(mint: string, window: PublicWindow | null, resolve: (window: PublicWindow) => void, saved?: Saved) {
  const [scan, setScan] = useState<Scan>();
  const [metadata, setMetadata] = useState<MergedMetadata | null>(null);
  const [cachedChart, setCachedChart] = useState<{ window: PublicWindow; chart: JobChart | null }>();
  const [revision, setRevision] = useState(0);
  const initialWindow = useRef(window);
  const refreshLock = useRef(false);
  const onResolved = useEffectEvent(resolve);

  useEffect(() => {
    if (window || saved) return;
    const controller = new AbortController();
    request<Context>('/analysis/context?mint=' + mint, controller.signal, 'POST').then(({ data }) => {
      if (controller.signal.aborted) return;
      if (data.mint === mint && data.metadata) setMetadata((previous) => mergeMetadata(previous, data.metadata!));
      onResolved(data.mint === mint && publicWindows.includes(data.window) ? data.window : '15M');
    }).catch(() => {
      if (!controller.signal.aborted) onResolved('15M');
    });
    return () => controller.abort();
  }, [mint, window]);

  useEffect(() => {
    if (!initialWindow.current || saved) return;
    const controller = new AbortController();
    tokenCache(mint, initialWindow.current, controller.signal).then(({ data }) => {
      if (!controller.signal.aborted && data.mint === mint && data.metadata) setMetadata((previous) => mergeMetadata(previous, data.metadata!));
    }).catch(() => {});
    return () => controller.abort();
  }, [mint]);

  useEffect(() => {
    if (!window || saved) return;
    const controller = new AbortController();
    refreshLock.current = true;
    setScan((previous) => previous?.window === window
      ? { window, job: previous.job, busy: true } : { window, busy: true });
    let lookup = false;
    analyze(mint, window, controller.signal, (attempt) => {
      if (attempt.metadata) setMetadata((previous) => mergeMetadata(previous, attempt.metadata!));
      const view = previewJob(attempt);
      setScan((previous) => ({
        window, attempt, busy: pending(attempt),
        // A preview never outlives its run: once the job settles without a result, it is dropped, not kept as the result.
        job: view.result ? view : previous?.window === window && !previous.job?.preview ? previous.job : undefined,
      }));
      if (lookup || attempt.metadata !== undefined || (!attempt.result && pending(attempt))) return;
      lookup = true;
      tokenCache(mint, window, controller.signal).then(({ data }) => {
        if (controller.signal.aborted || data.mint !== mint || data.window !== window) return;
        if (data.metadata) setMetadata((previous) => mergeMetadata(previous, data.metadata!));
        if (attempt.chart === undefined && attempt.result) setCachedChart({ window, chart: compatibleChart(attempt, data.chart) });
      }).catch(() => {});
    }).catch((failure) => {
      if (controller.signal.aborted) return;
      setScan((previous) => ({
        ...previous, window, busy: false,
        error: failure instanceof ApiError && failure.status === 429
          ? 'Scan rate limit reached. Wait before trying again.'
          : 'The scan could not finish. Try again.',
      }));
    }).finally(() => {
      if (!controller.signal.aborted) refreshLock.current = false;
    });
    return () => { controller.abort(); refreshLock.current = false; };
  }, [mint, window, revision]);

  if (saved) {
    const job = saved.job ?? undefined;
    return { job, priceJob: job, busy: saved.status === 'loading', error: undefined, attempt: job,
      metadata: saved.metadata ? { ...saved.metadata, priceFetchedAt: null } : null,
      chart: job ? compatibleChart(job, job.chart ?? null) : null, retry: () => {} };
  }
  const current = scan?.window === window ? scan : undefined;
  const job = current?.job;
  const priceJob = job ?? current?.attempt;
  return { job, priceJob, metadata, error: current?.error, attempt: current?.attempt, busy: current?.busy ?? true,
    chart: priceJob ? compatibleChart(priceJob, priceJob.chart ?? (cachedChart?.window === window ? cachedChart?.chart : null)) : null,
    retry: () => {
      if (!window || refreshLock.current || current?.busy || budgetHeld(current?.attempt?.issue)) return;
      refreshLock.current = true;
      setRevision((value) => value + 1);
    } };
}

export function Coverage({ job, priceJob, event, saved }: { job?: Job; priceJob?: Job; event?: FeedEvent; saved?: Saved }) {
  const coverage = job?.result?.coverage;
  return <>
    {event && !saved && <p>Discovery event · {event.window} · {utc(event.timestamp)}. This page analyzes a separate snapshot.</p>}
    {saved && <p>Saved snapshot{saved.savedAt && <> · stored {utc(saved.savedAt)}</>}. Flow Intelligence and token market figures use the saved cutoff. Holder Intelligence uses a separate mint snapshot with its own timestamp. Saved Flow snapshots are kept for 7 days.
      {saved.source === 'discovery' && ' Trending snapshots keep the scanner’s capped swap sample and confirmation candles; wallet groups were not classified.'}</p>}
    {job && <p>Requested window {job.window} · Analysis cutoff {utc(job.cutoff)}. Requested swaps · {utc(job.from)} to {utc(job.cutoff)}.
      {' '}{saved ? '' : job.stale || Date.parse(job.freshUntil) <= Date.now() ? 'Snapshot is stale.' : 'Cache freshness through ' + utc(job.freshUntil) + '.'}</p>}
    {coverage && <p>{coverage.termination === 'last_page' ? 'Indexed pagination completed.' : 'Indexed trade coverage is partial.'}
      {' '}Observed swaps · {coverage.earliest && coverage.latest ? utc(coverage.earliest) + ' to ' + utc(coverage.latest) : 'No observed bounds'}.
      {' '}{coverage.observedTrades.toLocaleString('en-US')} indexed swaps. Provider indexing determines coverage.
      {coverage.covered && coverage.trades === 'partial' && <>{' '}Exact swap coverage spans {Math.round((coverage.coveredShare ?? 0) * 100)}% of
        the window in {coverage.covered.length} {coverage.covered.length === 1 ? 'interval' : 'intervals'}
        {coverage.collection === 'sampled' ? ' spread across it (a sample, not a full-window total)' : ', ending at the cutoff'}.
        {' '}Wallet flow, Top Wallets and the timeline use only these swaps; uncovered buckets are unknown, not zero.</>}</p>}
    {priceJob?.price && <p>Completed USD candles · {utc(priceJob.price.from)} to {utc(priceJob.price.to)}.
      {' '}Selected pool <a href={solscan('account', priceJob.price.pool)} target="_blank" rel="noreferrer">{short(priceJob.price.pool)} ↗</a>.
      {' '}Price coverage is {priceJob.price.coverage}.
      {poolVolume(priceJob.chart) != null && <>{' '}Pool volume {money(poolVolume(priceJob.chart))} is the sum of these candles: selected
        pool only, total only (no buy/sell split), separate from observed wallet flow.</>}</p>}
    {priceJob?.reportedMovement && <p>CoinGecko rolling change observed at {utc(priceJob.reportedMovement.observedAt)} for the selected pool.</p>}
    <p>Valuation metadata shows when CoinGecko returned its value. CoinGecko does not supply a valuation observation time on this endpoint. The spot quote can show the provider's last trade time.</p>
    <p>24H Volume is CoinGecko's token-level rolling 24-hour volume across all indexed pools, retrieved with the token
      metadata. It is market volume, not observed wallet flow, and it is never filtered.</p>
    <p>Wallet flow counts swaps of $10 or more (inclusive), requested from the provider with that floor. Organic, Volume Makers, Whales,
      Early Buyers flow, Fresh Wallets, Others, Top Wallets, buy and sell totals and timelines all use these swaps; excluded volume is
      not estimated. Early Buyers membership and wallet qualification read unfiltered history. On dense windows, swaps above a
      higher floor are collected across the window first, then $10 swaps fill the remaining requests, busiest intervals first.
      Coverage at the higher floor never counts as coverage at $10.</p>
    <p>Pool Age uses the selected pool's creation time. Evidence for token creation and the first trade is unavailable.</p>
    <p>CoinGecko supplies token-wide indexed swaps and single-pool price candles. Observed wallet activity cannot establish the cause of a price move or measure external capital inflow.</p>
    <p>The price chart uses completed pool candles. Flow buckets cover the indexed swap window and use a separate USD scale.
      Intervals without measurable swaps in a partial sample have unknown activity. Switching windows can load a different cutoff and holder sample.</p>
    <p>A wallet without a badge has no verified classification in this snapshot. Counts include attributed wallets. A wallet may be active on both sides.</p>
    <p>{volumeMakerMethodology} A Volume Maker needs, inside spans where every swap of at least one USD threshold was
      collected and at that one threshold: at least 5 swaps with 2 buys and 2 sells, $1,000 of turnover, net USD flow of at
      most 10% of turnover (token quantity at most 15% when reported), and at least 2 buy/sell cycles (opposite sides within
      15 minutes at comparable size, inside one covered span) that make up at least half of its swaps. Buy and sell legs in one
      transaction across different pools are treated as routing or arbitrage and never count as cycles. Missing intervals are
      never bridged, and wallets with most of their volume outside covered spans are not evaluated. Repeated sizes, regular
      cadence, same-transaction round trips and cycles across pools are reported as supporting signals. Volume Makers rank below
      Early Buyers and Whales; those wallets keep the pattern as a secondary label, and any all-wallet Volume Maker figure overlaps
      other groups and is not additive. Volume Maker headlines need an adequately covered dataset and at least 30% of observed
      gross volume. Not finding the pattern is not evidence of organic trading. Snapshots saved between TASK-047 and TASK-047A (wallet model 2)
      used 20 swaps, 5 buys, 5 sells and 5 cycles.</p>
    <p>Organic wallets have frequent-trader history (at least 50 observed swaps over at least 14 days and five distinct
      days) and no Volume Maker or uncertain balanced-turnover evidence in the observed swaps. Organic does not establish human
      ownership, legitimate activity or the absence of automation, and it never makes a headline. Others holds observed volume
      without sufficient classification evidence, including swaps without an attributed wallet. Snapshots saved before this
      methodology show their Frequent Traders group in the Organic slot, without Volume Maker screening.</p>
    <p>Fresh Wallets have an indexed age of at most 7 days: their earliest successful finalized Helius-indexed activity (signing, or a SOL or owned-token balance change) falls within seven days of the cutoff, with zero prior SOL balance and no earlier direct address history. This is not proof of wallet creation or of a person's first use of Solana; the provider does not expand owned-token history before late 2021, and older activity outside its index can be missed. Ages are checked for searched tokens only, for up to six unclassified wallets per analysis by observed volume, so other wallets remain unknown. Whale flow measures observed swaps by verified wallet authorities from up to 20 large Solana token accounts. The holder sample uses the displayed snapshot time. Wallet ranks during the swap window, balance changes, unknown custody and beneficial ownership remain unverified. Early Buyers are buyers identified from indexed swaps in the first ten minutes of trading after a verified launch. The launch is verified on chain; provider indexes can omit swaps, so membership may not include every buyer. Earlier memberships, the first 30 identified buyers in five minutes, keep their original label. Each swap is counted once, in exactly one primary group.</p>
  </>;
}

const intelligenceLinks = [
  { id: 'flow-intelligence', label: 'Flow Intelligence', description: "Who's buying, who's selling?" },
  { id: 'holder-intelligence', label: 'Holder Intelligence', description: "Who's holding, and what else do they own?" },
] as const;

function jumpToIntelligence(section: HTMLElement) {
  section.focus({ preventScroll: true });
  section.scrollIntoView({ block: 'start' });
}

function IntelligenceNav({ active, setActive }: { active: IntelligenceModule; setActive(module: IntelligenceModule): void }) {
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    const holder = document.getElementById('holder-intelligence');
    const flow = document.getElementById('flow-intelligence');
    if (!holder || !flow) return;
    let frame = 0;
    let followingLink = false;
    const update = () => {
      frame = 0;
      const top = holder.getBoundingClientRect().top;
      const bottom = nav.current?.getBoundingClientRect().bottom ?? 0;
      const atEnd = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2;
      setActive(top <= bottom + 28 || (atEnd && top < window.innerHeight / 2) ? 'holder' : 'flow');
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    const followLink = () => {
      followingLink = location.hash === '#holder-intelligence';
      if (followingLink) jumpToIntelligence(holder);
      schedule();
    };
    const release = () => { followingLink = false; };
    // The saved Flow result can expand the page after the fragment has been opened.
    const layout = new ResizeObserver(() => {
      if (followingLink) holder.scrollIntoView({ block: 'start' });
      schedule();
    });
    layout.observe(flow);
    layout.observe(document.documentElement);
    if (nav.current) layout.observe(nav.current);
    addEventListener('scroll', schedule, { passive: true });
    addEventListener('resize', schedule);
    addEventListener('hashchange', followLink);
    addEventListener('pointerdown', release, { passive: true });
    addEventListener('wheel', release, { passive: true });
    addEventListener('keydown', release);
    followLink();
    return () => {
      layout.disconnect();
      removeEventListener('scroll', schedule);
      removeEventListener('resize', schedule);
      removeEventListener('hashchange', followLink);
      removeEventListener('pointerdown', release);
      removeEventListener('wheel', release);
      removeEventListener('keydown', release);
      cancelAnimationFrame(frame);
    };
  }, [setActive]);
  return <nav ref={nav} className="intelligence-nav" aria-label="Analysis sections">
    {intelligenceLinks.map(({ id, label, description }) => <a href={'#' + id} key={id}
      aria-current={id === active + '-intelligence' ? 'location' : undefined}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        const section = document.getElementById(id);
        if (!section) return;
        event.preventDefault();
        setActive(id === 'holder-intelligence' ? 'holder' : 'flow');
        jumpToIntelligence(section);
      }}>
      <strong>{label}</strong><span>{description}</span>
    </a>)}
  </nav>;
}

function freezeHolder(holder: ReadyHolder, identity: ShareIdentity, page: HTMLElement | null): HolderShareSnapshot {
  const assetIcons = new Map<string, HTMLCanvasElement>();
  for (const row of page?.querySelectorAll<HTMLElement>('[data-holder-asset]') ?? []) {
    const art = safeImage(row.querySelector<HTMLImageElement>('img'));
    if (art && row.dataset.holderAsset) assetIcons.set(row.dataset.holderAsset, art);
  }
  return { ...identity, holder: structuredClone(holder), assetIcons };
}

export function Token({ mint, window, event, select, resolve, saved }: {
  mint: string; window: PublicWindow | null; event?: FeedEvent; select: (window: PublicWindow) => void;
  resolve: (window: PublicWindow) => void; saved?: Saved;
}) {
  const { job, priceJob, metadata, error, attempt, busy, chart, retry } = useScan(mint, window, resolve, saved);
  const fallback = saved && !saved.job ? saved.fallback : undefined;
  const [notice, setNotice] = useState('');
  const [selected, setSelected] = useState<TimelineGroup>('all');
  const [activeIntelligence, setActiveIntelligence] = useState<IntelligenceModule>('flow');
  const [frozen, setFrozen] = useState<(ShareSelection & { identity: ShareIdentity })>();
  const holders = useHolders(mint);
  const readyHolder = holders.data.status === 'ready' ? holders.data : undefined;
  const identity = useRef<HTMLElement>(null);
  const page = useRef<HTMLElement>(null);
  const sticky = useRef<HTMLDivElement>(null);
  // Section jumps and the Holder fold use the header's real height, which changes with wrapping, loading and width.
  useLayoutEffect(() => {
    const head = sticky.current, root = page.current;
    if (!head || !root) return;
    const measure = () => root.style.setProperty('--sticky-height', Math.ceil(head.getBoundingClientRect().height) + 'px');
    const layout = new ResizeObserver(measure);
    layout.observe(head);
    measure();
    return () => layout.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (!readyHolder || !frozen || frozen.holder) return;
    const holder = freezeHolder(readyHolder, frozen.identity, page.current);
    setFrozen(current => current === frozen ? { ...current, holder } : current);
  }, [frozen, readyHolder]);
  const groups = useMemo(() => availableGroups(job), [job]);
  const group = selected === 'all' || groups.includes(selected) ? selected : 'all';

  function chooseWindow(period: PublicWindow) {
    if (saved) {
      // Leaving a saved snapshot is always an explicit live scan, never a silent reload of another window.
      if (period !== window) saved.scanLive(period);
      return;
    }
    if (period !== window) setSelected('all');
    select(period);
  }
  const [clock, setClock] = useState(Date.now);
  // Saved snapshots measure ages at their own cutoff so nothing on the page mixes in the present.
  const savedCutoff = Date.parse(saved?.job?.cutoff ?? saved?.fallback?.cutoff ?? '');
  const now = Number.isFinite(savedCutoff) ? savedCutoff : Math.max(clock, Date.now());
  useEffect(() => {
    const timer = setInterval(() => setClock(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 2200);
    return () => clearTimeout(timer);
  }, [notice]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(mint);
      setNotice('Address copied');
    } catch {
      setNotice('Copy unavailable');
    }
  }
  const name = metadata?.name || event?.token.name || fallback?.name || 'Solana token';
  const symbol = (metadata?.symbol || event?.token.symbol || fallback?.symbol)?.replace(/^\$+/, '');
  const loading = !job && busy;
  const classifying = !!job && pending(job) && busy;
  const identityLoading = !metadata?.name && !metadata?.symbol && !event && !fallback && busy;
  const issue = attempt?.issue;
  const canRetry = !!error || attempt?.state === 'failed' || (attempt?.state === 'partial'
    && ['provider_rate_limited', 'provider_timeout', 'provider_unavailable', 'worker_interrupted', 'analysis_unavailable'].includes(issue ?? ''));
  const previousSnapshot = !!job && job !== attempt;
  const snapshotStale = job && (job.stale || Date.parse(job.freshUntil) <= now);
  const candleChange = priceJob?.price?.coverage === 'complete' ? priceJob.price.changePercent : null;
  const reported = priceJob?.reportedMovement;
  const change = candleChange ?? reported?.changePercent ?? fallback?.change;
  const coverage = job?.result?.coverage;
  const scope = swapScope(job);
  const marketVolume = priceJob?.price?.coverage === 'complete' ? poolVolume(chart) : null;
  const noIndexedSwaps = coverage?.trades === 'complete_indexed' && coverage.rawRows === 0;
  const identified = Boolean(metadata || event);
  let longerWindow: PublicWindow | undefined;
  if (noIndexedSwaps && identified && window && job) {
    const choices = publicWindows.slice(publicWindows.indexOf(window) + 1);
    const cutoff = Date.parse(job.cutoff);
    const quoteTime = metadataTime(metadata?.priceObservedAt, cutoff);
    longerWindow = quoteTime === null ? choices[0]
      : choices.find((choice) => (cutoff - quoteTime) / 1000 <= windows[choice]) ?? choices.at(-1);
  }
  const explanation = noIndexedSwaps ? {
    headline: identified ? `No indexed swaps in ${window}.` : 'Token identity unavailable.',
    detail: identified ? (longerWindow ? 'A longer window may include earlier activity.' : 'Coverage reflects CoinGecko’s indexed trades.')
      : 'No indexed swaps were returned. Check that the address is a supported Solana token mint.',
  } : job ? insight(job) : fallback ? { headline: fallback.headline,
    detail: [fallback.detail, 'The price chart, wallet flow and Top Wallets for this snapshot were not retained.'].filter(Boolean).join(' ') }
    : saved?.status === 'unavailable' ? { headline: 'This snapshot is no longer retained.',
      detail: 'Saved snapshots are kept for 7 days. Scan live to analyze current activity.' } : null;
  const partial = coverage?.trades === 'partial';
  const span = observedSpan(job);
  const totals = measured(job);
  const valuationAge = valuationFreshness(metadata, now);
  const quote = metadata?.priceUsd ?? null;
  const spotPrice = quote === null ? null : precisePrice(quote);
  const displayPrice = quote === null ? '—' : priceTick(quote);
  const tinyPrice = displayPrice.length > 15 ? /^\$0\.(0+)([1-9]\d*)$/.exec(displayPrice) : null;
  const observedAt = metadataTime(metadata?.priceObservedAt, now);
  const poolCreatedAt = metadataTime(metadata?.poolCreatedAt, now);
  const launchpad = metadata?.launchpad ?? event?.token.launchpad;
  const showSmaller = window && ['1H', '4H', '24H'].includes(window) && coverage?.termination === 'page_cap'
    && Number.isFinite(span) && span < 900 * (window === '1H' ? 1 : window === '4H' ? 4 : 24);

  const valuation = metadata ? metadata.valuation : event?.token.valuation ?? fallback?.valuation;
  const tokenVolume = metadata?.volume24h?.scope === 'token_all_pools' && metadata.volume24h.usd > 0 ? metadata.volume24h : null;
  const swapFloor = coverage?.minUsd ? '$' + coverage.minUsd : null;
  const layer = coverage?.significant;
  const metrics = [
    { label: valuation?.kind === 'fdv' ? 'Market Cap*' : 'Market Cap',
      value: money(valuation?.usd), className: 'valuation', note: valuationTitle(valuation),
      title: [valuationTitle(valuation), valuationAge ? valuationAge.label + ' · ' + valuationAge.title : valuation ? 'Discovery snapshot' : undefined].filter(Boolean).join(' · ') || undefined },
    { label: 'Price', value: displayPrice, className: 'quote',
      title: spotPrice ? 'Token price ' + spotPrice + (observedAt === null ? '' :
        ' · Quote observed ' + utc(new Date(observedAt).toISOString())) : undefined },
    // Token-wide only: a single-pool figure is never shown under this label.
    { label: '24H Volume', value: money(tokenVolume?.usd), className: 'volume',
      title: tokenVolume ? 'All pools · CoinGecko token 24H volume · retrieved ' + utc(tokenVolume.observedAt) : undefined },
    { label: 'Liquidity', value: money(metadata?.liquidityUsd) },
    { label: 'Pool Age', value: poolCreatedAt === null ? '—' : poolAge((now - poolCreatedAt) / 1000),
      title: poolCreatedAt === null ? undefined : utc(metadata?.poolCreatedAt) },
  ];
  const metadataLoading = busy && metrics.some(({ value }) => value === '—');
  // One compact scope indicator on the affected metric replaces the separate coverage lines.
  const flowScope = !totals ? null : job?.preview ? { badge: 'Preliminary', text: 'Newest swaps only while the window is collected. Totals will change.' }
    : partial && coverage ? { badge: materiallySampled(job) ? 'Sample' : 'Partial',
      text: coverage.observedTrades.toLocaleString('en-US') + ' observed swaps'
        + (coverage.coveredShare != null ? ' covering ' + Math.round(coverage.coveredShare * 100) + '% of the ' + window + ' window'
          : Number.isFinite(span) ? ' over ' + duration(span) : '')
        + (swapFloor ? ' of ' + swapFloor + ' or more' : '')
        + (layer ? ', plus every swap of $' + layer.minUsd.toLocaleString('en-US') + ' or more over ' + layerShare(layer.covered, coverage!.requested) + ' of the window' : '')
        + (scope?.poolShare != null ? ' · ' + Math.round(scope.poolShare * 100) + '% of selected-pool volume observed' : '')
        + '. Observed activity only; not a full-window total.' }
    : swapFloor ? { badge: '≥' + swapFloor, text: 'Swaps of ' + swapFloor + ' or more. Smaller swaps are excluded from wallet flow; '
      + 'price, volume and liquidity are unfiltered.' } : null;
  const summary = [
    { label: 'Price move', value: percent(change), tone: direction(change), className: 'moveblock',
      // The header carries token-wide volume; the selected-pool figure stays in the tooltip.
      loading: busy && change == null, note: candleChange != null && marketVolume != null && !tokenVolume ? 'Pool vol. ' + money(marketVolume) : undefined,
      info: change == null ? undefined : candleChange != null
        ? 'Selected pool, completed candles' + (marketVolume != null ? '. Selected-pool volume ' + money(marketVolume) + ', a total with no buy/sell split.' : '.')
        : fallback ? 'Retained snapshot value.' : 'CoinGecko rolling ' + window + ' change' + (reported ? ', observed ' + utc(reported.observedAt) : '') + '.',
      title: undefined },
    { label: 'Net observed flow', value: signed(totals?.netUsd), tone: direction(totals?.netUsd),
      // Observed flow keeps its own scope whenever it covers less of the window than the price move.
      scope: flowScope, title: totals ? exact(totals.netUsd) : undefined },
  ];
  const volume = totals ? totals.buyUsd + totals.sellUsd : 0;
  const buyShare = volume > 0 ? totals!.buyUsd / volume : null;
  const snapshotLabel = saved ? null : previousSnapshot ? busy ? 'Refreshing · Previous snapshot' : 'Previous snapshot'
    : snapshotStale ? 'Stale snapshot' : coverage?.cached ? 'Cached snapshot' : null;
  const progress = analysisProgress({ job, attempt, busy, error, refreshing: previousSnapshot });
  let status = saved ? saved.status === 'loading' ? 'Loading saved snapshot.' : 'Saved snapshot.'
    : job ? 'Analysis ready.' : 'Analysis unavailable.';
  if (saved) { /* The saved label carries the state. */ } else if (loading) status = 'Loading token analysis.';
  else if (previousSnapshot && busy) status = 'Refreshing analysis. Showing the previous snapshot.';
  else if (noIndexedSwaps) status = `0 indexed swaps in ${window}.`;
  else if (classifying) status = 'Swap activity is ready. Loading wallet classifications.';
  else if (job && pending(job)) status = 'Swap activity is ready. Wallet classifications are unavailable.';

  const groupState: GroupStatusOf = (id) => saved?.source === 'discovery' && id !== 'all'
    ? { state: 'unavailable', note: 'Wallet groups were not classified for this Trending event' } : groupStatus(job, id, busy);
  const canShareFlow = job && !pending(job) && (job.state === 'complete' || job.state === 'partial') && totals && explanation;
  function openShare(initialModule = activeIntelligence) {
    if (!canShareFlow && !readyHolder) return;
    const media = identity.current?.querySelector<HTMLImageElement>('img.coin') ?? null;
    const shareIdentity: ShareIdentity = {
      name, symbol, valuation: structuredClone(valuation), token: safeImage(media),
      pendingToken: media && !media.complete ? { image: media, src: media.src } : undefined,
    };
    setFrozen({
      identity: shareIdentity, name, symbol, initialModule, saved: !!saved,
      link: saved?.link ?? location.origin + '/token/' + mint + '?window=' + (window ?? '15M'),
      flow: job && canShareFlow ? {
        ...shareIdentity, job: structuredClone(job), chart: structuredClone(chart), group, groups: [...groups],
        headline: canShareFlow.headline, detail: canShareFlow.detail,
        limitation: job.issue && !['partial_trade_coverage', 'chart_coverage_incomplete'].includes(job.issue) ? issueMessage(job.issue) : null,
        stale: !saved && Boolean(snapshotStale), saved: !!saved,
      } : undefined,
      holder: readyHolder ? freezeHolder(readyHolder, shareIdentity, page.current) : undefined,
    });
  }

  return <section ref={page} className="token-page" aria-labelledby="token-title">
    <div ref={sticky} className="token-sticky">
    <header ref={identity} className="token-head" aria-busy={metadataLoading || identityLoading}>
      <div className="identity">
        {identityLoading ? <Skeleton className="coin" /> : <TokenImage exportMint={mint} url={metadata?.imageUrl || event?.token.imageUrl || fallback?.imageUrl} fallbackUrl={event?.token.imageFallbackUrl ?? event?.token.imageUrl} name={symbol || metadata?.name || event?.token.name || mint} />}
        <div className="token-name">
          <h1 id="token-title">{identityLoading ? <><span className="sr-only">Solana token</span><Skeleton className="skeleton-title" /></>
            : <>{name}{symbol && symbol !== name && <span className="ticker">${symbol}</span>}</>}</h1>
          <div className="ca">
            <button type="button" onClick={copy} aria-label="Copy CA" title={'Copy ' + mint}>{short(mint)}<Glyph name="copy" /></button>
            <a href={solscan('token', mint)} target="_blank" rel="noreferrer">Solscan ↗</a>
            {launchpad && <span className="launchpad" title="Verified launchpad">{launchpad.name}</span>}
          </div>
        </div>
      </div>
      <dl className="spot">
        {metrics.map(({ label, value, title, className, note }) => <div key={label}>
          <dt>{label}{note && <InfoTip text={note + ' The value shown is CoinGecko\'s fully diluted valuation.'} />}</dt>
          <dd>{metadataLoading && value === '—' ? <Skeleton /> : <strong className={'num ' + (className ?? '')}
            title={title}>{className === 'quote' && tinyPrice ? <>
              <span aria-hidden="true">$0.0<sub>{tinyPrice[1].length}</sub>{tinyPrice[2]}</span>
              <span className="sr-only">{spotPrice}</span>
            </> : value}</strong>}</dd>
        </div>)}
      </dl>
    </header>
    <IntelligenceNav active={activeIntelligence} setActive={setActiveIntelligence} />
    </div>
    <section id="flow-intelligence" className="intelligence-section" tabIndex={-1} aria-label="Flow Intelligence">
    <div className="data-credit flow-credit"><DataAttribution /></div>
    <div className="periodbar">
      <Options label={saved ? 'Analysis window (other windows scan live)' : 'Analysis window'} value={window} options={periods} select={chooseWindow} periods />
      <div className="period-actions">
        {saved && <span className="saved-label" title="Saved Flow snapshot from this cutoff">
          <Glyph name="clock" />Saved snapshot{(saved.job?.cutoff ?? fallback?.cutoff) && <> · <time
            dateTime={saved.job?.cutoff ?? fallback?.cutoff}>{utc(saved.job?.cutoff ?? fallback?.cutoff)}</time></>}</span>}
        {saved && <button type="button" className="outline scan-live" onClick={() => saved.scanLive(window ?? '15M')}>
          <Glyph name="refresh" />Scan live</button>}
        {window && !saved && <span className="analysis-progress" data-tone={progress.tone} aria-hidden="true">
          {progress.tone === 'complete' ? <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="m3.5 8.5 3 3 6-7" strokeLinecap="round" strokeLinejoin="round" /></svg> : <i />}
          {progress.label}</span>}
        {job && !saved && <time className="scan-cutoff" dateTime={job.cutoff} title={utc(job.cutoff)}>
          {job.cutoff.slice(11, 19)} UTC</time>}
        {snapshotLabel && <span className="status">{snapshotLabel}</span>}
        {previousSnapshot && snapshotStale && <span className="status">Stale snapshot</span>}
        {window && !saved && !budgetHeld(issue) && <button type="button" className="outline refresh" disabled={busy} onClick={retry}>
          {canRetry ? 'Retry scan' : busy && previousSnapshot ? 'Refreshing…' : <><Glyph name="refresh" />Refresh</>}
        </button>}
        <button type="button" className="primary share-trigger" disabled={!canShareFlow && !readyHolder} onClick={() => openShare()}><ShareIcon />Share analysis</button>
      </div>
    </div>
    {window && !saved && <p className="analysis-progress-detail" aria-hidden="true">{progress.detail}</p>}
    <span role="status" className="sr-only">{status}</span>
    <section className="insight panel" aria-labelledby="insight-title">
      <div className="insight-copy" aria-busy={loading}>
        <span className="insight-kicker">
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
            <path d="M1 8h3l2-4 3 8 2-4h4" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          What happened?
        </span>
        <h2 id="insight-title">
          {loading ? <><span className="sr-only">What happened?</span><Skeleton className="skeleton-headline" /></>
            : <span className={explanation?.headline ? 'verdict' : undefined}>{explanation?.headline ?? 'Analysis unavailable.'}</span>}
        </h2>
        {loading ? <div className="insight-detail"><Skeleton className="skeleton-detail" /></div>
          : ((!job || noIndexedSwaps) || explanation?.detail) &&
            <p className="insight-detail">{explanation?.detail ?? (error || issueMessage(issue))}</p>}
        {job?.result && <div className="insight-status">
          {longerWindow && <button type="button" className="outline smaller-window" onClick={() => chooseWindow(longerWindow)}>Check {longerWindow}</button>}
          {showSmaller && <button type="button" className="outline smaller-window" onClick={() => chooseWindow(span >= 900 ? '15M' : '5M')}>
            View {span >= 900 ? '15M' : '5M'}
          </button>}
          {(error || (issue && !['partial_trade_coverage', 'chart_coverage_incomplete'].includes(issue))) &&
            (issue === 'analysis_budget_exhausted' && !error
              ? <span className="status coverage-warning" title={issueMessage(issue)}>Partial data</span>
              : <p>{error || issueMessage(issue)}</p>)}
        </div>}
      </div>
      <dl className="summary-metrics" aria-label="Observed activity" aria-busy={loading}>
        {summary.map(({ label, value, tone, note, info, scope: metricScope, title, className, loading: priceLoading }) => <div key={label} className={className}>
          <dt>{label}{info && <InfoTip text={info} />}</dt>
          <dd>{(priceLoading ?? loading) ? <Skeleton /> : <><strong className={'num ' + (tone ?? '')} title={title}>{value}</strong>
            {metricScope && <button type="button" className="scope-chip" aria-label={metricScope.badge + ': ' + metricScope.text}
              data-tip={metricScope.text}>{metricScope.badge}</button>}
            {note && <small>{note}</small>}</>}</dd>
        </div>)}
        <div className="balance">
          <dt>Buys / sells</dt>
          <dd>{loading ? <><Skeleton className="skeleton-balance" /><Skeleton className="skeleton-participants" /></> : totals ? <>
            {buyShare !== null && <div className="balance-track" role="img" aria-label={share(buyShare) + ' buys, ' + share(1 - buyShare) + ' sells'}>
              <i className="up" style={{ width: 100 * buyShare + '%' }} /><i className="down" style={{ width: 100 * (1 - buyShare) + '%' }} />
            </div>}
            <div className="balance-values num">
              <span className="up" title={exact(totals.buyUsd)}>{money(totals.buyUsd)}</span>
              <span className="down" title={exact(totals.sellUsd)}>{money(totals.sellUsd)}</span>
            </div>
            <small className="sr-only">{totals.uniqueBuyers.toLocaleString('en-US')} buyers · {totals.uniqueSellers.toLocaleString('en-US')} sellers</small>
          </> : <strong>—</strong>}</dd>
        </div>
      </dl>
    </section>
    <div className="analysis-grid" key={window}>
      <Timeline key={priceJob?.cutoff ?? 'loading'} job={priceJob} chart={chart} group={group} groups={groups} select={setSelected}
        loadingPrice={busy && !chart} loadingFlow={loading} status={groupState} />
      <CapitalFlow job={job} loading={loading} status={groupState} group={group} selectable={groups} select={setSelected}
        unavailable={saved?.source === 'discovery' ? 'Wallet groups were not classified for this Trending event.'
          : saved && !job ? 'Wallet flow was not retained for this snapshot.' : undefined} />
      <TopWallets job={job} loading={loading} classifying={classifying} />
    </div>
    </section>
    <div className="holder-scroll-area">
      <HolderIntelligence {...holders} shareHolder={canShareFlow || readyHolder ? () => openShare('holder') : undefined} />
    </div>
    <MethodDialog>
      {totals && <p>{totals.uniqueBuyers.toLocaleString('en-US')} buyers · {totals.uniqueSellers.toLocaleString('en-US')} sellers.</p>}
      {spotPrice && <p>Spot quote {spotPrice}{observedAt !== null && ' · Last trade ' + utc(new Date(observedAt).toISOString())}.</p>}
      {valuationAge && <p>{valuationLabel(valuation)} · {valuationAge.label}. {valuationAge.title}</p>}
      {valuationTitle(valuation) && <p>{valuationTitle(valuation)} The value shown is CoinGecko's fully diluted valuation.</p>}
      {job && issue === 'analysis_budget_exhausted' && !error && <p>{issueMessage(issue)}</p>}
      {job && !pending(job) && <GroupEvidence job={job} />}
      <Coverage job={job} priceJob={priceJob} event={event} saved={saved} />
    </MethodDialog>
    {frozen && <ShareDialog snapshot={frozen} holderLoading={holders.busy} close={() => setFrozen(undefined)} />}
    <div role="status">{notice && <div className="toast">{notice}</div>}</div>
  </section>;
}
