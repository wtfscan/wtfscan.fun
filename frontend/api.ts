import { bucketSeconds, type Timeline } from '../supabase/functions/_shared/timeline.ts';
import type { WalletActivity } from '../supabase/functions/_shared/activity.ts';
import type { PublicWindow } from '../supabase/functions/_shared/public-windows.ts';
import type { Chart, ReportedMovement } from '../supabase/functions/analysis/market.ts';
import type { Launchpad, Valuation } from '../supabase/functions/_shared/valuation.ts';
import type { InitialSnapshot } from '../supabase/functions/analysis/service.ts';
import type { EarlyBuyersStatus } from '../supabase/functions/analysis/early-buyers.ts';

export const apiBase = (import.meta.env.VITE_WTFSCAN_API_BASE?.trim() || 'http://127.0.0.1:54321/functions/v1').replace(/\/$/, '');
export const localFixtures = import.meta.env.DEV && apiBase === '/fixtures';

export type Filter = 'all' | 'pumping' | 'dumping';
export type TokenIdentity = { mint: string; name: string | null; symbol: string | null; imageUrl: string | null; imageFallbackUrl?: string | null; valuation?: Valuation | null; launchpad?: Launchpad | null };
export type FeedEvent = {
  id: number;
  token: TokenIdentity;
  direction: Filter | 'volume';
  window: '5M' | '15M';
  timestamp: string;
  price: { changePercent: number | null };
  observedVolumeUsd: number | null;
  analysis: { insight: string | null; freshUntil: string | null; coverage: string } | null;
};
export type FeedPage = { events: FeedEvent[]; nextCursor: string | null };
export type Metadata = Omit<TokenIdentity, 'mint'> & {
  priceUsd?: number | null; priceObservedAt?: string | null;
  liquidityUsd?: number | null; poolCreatedAt?: string | null;
  /** CoinGecko token-level rolling 24H volume across all indexed pools, with its retrieval time. */
  volume24h?: { usd: number; scope: 'token_all_pools'; source: 'coingecko'; observedAt: string } | null;
  fetchedAt: string; freshUntil: string; stale: boolean;
};
export type JobChart = Chart & { cutoff: string };
type EngineResult = InitialSnapshot['result'];
type ScopeFields = 'collection' | 'covered' | 'coveredShare' | 'slices' | 'reusedIntervals' | 'unorderedRows'
  | 'outsideRows' | 'unreliableRanges' | 'crossConflicts' | 'minUsd';
/** Snapshots from before TASK-042 carry no exact covered spans. */
type ScopedResult = Omit<EngineResult, 'coverage'> & {
  coverage: Omit<EngineResult['coverage'], ScopeFields> & Partial<Pick<EngineResult['coverage'], ScopeFields>>;
};
export type Job = {
  id: string;
  mint: string;
  window: PublicWindow;
  state: 'running' | 'initial-ready' | 'complete' | 'partial' | 'failed';
  cutoff: string;
  from: string;
  freshUntil: string;
  stale: boolean;
  issue: string | null;
  metadata?: Metadata | null;
  reportedMovement?: ReportedMovement | null;
  result: ScopedResult | null;
  price: Omit<Chart, 'currency' | 'fetchedAt' | 'intervalSeconds' | 'candles'> | null;
  chart?: JobChart | null;
  /** Newest-pages preview while a long window is still collecting (separate from `result`, never final). */
  preliminary?: { result: ScopedResult; timeline: Omit<Timeline, 'datasetId' | 'groups'> };
  /** Set only on the client view built by `previewJob`. */
  preview?: true;
  timeline?: Timeline;
  enrichment: {
    earlyBuyers?: { status: Exclude<EarlyBuyersStatus, 'verified'>; reason?: string } | {
      status: 'verified'; count: number; activity?: 'observed' | 'zero' | 'incomplete'; methodology?: number;
      flow: { buyUsd: number; sellUsd: number; buyShare: number | null; sellShare: number | null };
      wallets: { wallet: string; experienced: boolean }[];
    };
    whales?: { status: 'unavailable' } | {
      status: 'partial'; count: number; capturedAt: string; candidates: number; excluded: number; unresolved: number;
      timing?: 'at_or_before_cutoff' | 'after_cutoff';
      activity: 'observed' | 'zero' | 'incomplete';
      flow: { buyUsd: number; sellUsd: number; buyShare: number | null; sellShare: number | null };
      wallets: { wallet: string; experienced: boolean }[];
    };
    freshWallets?: { status: 'unavailable' | 'incomplete' | 'zero' | 'identified'; methodology: string;
      count?: number; activity?: 'observed' | 'zero' | 'incomplete';
      flow?: { buyUsd: number; sellUsd: number; buyShare: number | null; sellShare: number | null };
      eligible?: number; older?: number; unknown?: number; cacheHits?: number; lookups?: number; wallets?: string[] };
    dominanceCoverage?: { buyShare: number | null; sellShare: number | null };
    classified?: { buyShare: number | null; sellShare: number | null } | null;
    /** Wallet model 2 (TASK-047): Organic and Volume Makers. Absent on earlier snapshots, where `experienced` is Frequent Traders. */
    walletModel?: number;
    volumeMakers?: {
      status: 'identified' | 'none_identified' | 'insufficient'; methodology: number; count: number; sampled: boolean;
      flow: { buyUsd: number; sellUsd: number }; grossShare: number | null; evaluated: number; uncertain: number;
      /** Every wallet with the pattern, including higher-precedence groups: overlaps other groups and never adds up. */
      labeled: { nonAdditive: true; count: number; grossUsd: number; grossShare: number | null };
      wallets?: string[];
    };
    experienced: { flow: Pick<WalletActivity, 'buyUsd' | 'sellUsd'>; coverage: { buyShare: number | null; sellShare: number | null };
      count?: number; withheld?: { volumeMakers: number; uncertain: number } } | null;
    experiencedWallets?: string[];
    cacheOnly?: boolean;
    /** Same pool, currency and whole-candle bounds: observed swap USD against candle USD volume. */
    poolCoverage?: { pool: string; currency: 'usd'; from: string; to: string; candleUsd: number; observedUsd: number };
    cachedWallets?: number;
    status: 'available' | 'partial' | 'unavailable';
    conclusive: number;
    eligible: number;
  } | null;
};
export type TokenCache = {
  mint: string; window: PublicWindow; metadata: Metadata | null; chart: JobChart | null;
};

export class ApiError extends Error {
  constructor(public status: number, public retry: number) { super('Request failed'); }
}

function retryDelay(value: string | null, now = Date.now()) {
  if (value === null) return 2000;
  const milliseconds = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isFinite(milliseconds) ? Math.max(500, milliseconds) : 2000;
}

export async function request<T>(path: string, signal: AbortSignal, method = 'GET') {
  const response = await fetch(apiBase + path, {
    method, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  });
  const retry = retryDelay(response.headers.get('Retry-After'));
  if (!response.ok) throw new ApiError(response.status, retry);
  return { data: await response.json() as T, retry };
}

export const tokenCache = (mint: string, window: PublicWindow, signal: AbortSignal) =>
  request<TokenCache>('/analysis/tokens/' + mint + '?window=' + window, signal);

function wait(milliseconds: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, milliseconds);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}

/** Shows a running job's preliminary dataset as a clearly marked preview; anything else is returned unchanged. */
export function previewJob(job: Job): Job {
  const draft = job.state === 'running' && !job.result ? job.preliminary : undefined;
  if (!draft || draft.result.coverage.requested.from !== job.from || draft.result.coverage.requested.to !== job.cutoff
    || draft.timeline.all.length !== (Date.parse(job.cutoff) - Date.parse(job.from)) / 1000 / draft.timeline.bucketSeconds) return job;
  return { ...job, preview: true, result: draft.result, timeline: { ...draft.timeline, datasetId: 'preliminary' } };
}

export const pending = (job: Job) => job.state === 'running' || job.state === 'initial-ready';

export function jobMatches(next: Job, mint: string, window: PublicWindow, previous?: Job) {
  return next.mint === mint && next.window === window && !!next.id && Number.isFinite(Date.parse(next.cutoff))
    && (!next.result || (next.result.coverage.requested.to === next.cutoff && next.result.coverage.requested.from === next.from))
    && (!next.timeline || (next.result && next.timeline.bucketSeconds === bucketSeconds[window]
      && /^[a-f0-9]{64}$/.test(next.timeline.datasetId)
      && next.timeline.all.length === (Date.parse(next.cutoff) - Date.parse(next.from)) / 1000 / next.timeline.bucketSeconds
      && (!next.timeline.groups || (!pending(next) &&
        Object.values(next.timeline.groups).every((series) => series.length === next.timeline!.all.length)))))
    && (!previous?.timeline || next.timeline?.datasetId === previous.timeline.datasetId)
    && (!previous || (next.id === previous.id && next.cutoff === previous.cutoff
      && next.from === previous.from && (!previous.result || !!next.result)));
}

export function compatibleChart(job: Job, chart: JobChart | null | undefined) {
  if (!job.price || !chart || chart.cutoff !== job.cutoff) return null;
  const { pool, from, to, coverage, changePercent } = job.price;
  return chart.pool === pool && chart.from === from && chart.to === to
    && chart.coverage === coverage && chart.changePercent === changePercent ? chart : null;
}

export async function analyze(mint: string, window: PublicWindow, signal: AbortSignal, update: (job: Job) => void) {
  const deadline = Date.now() + 160_000;
  const start = '/analysis?mint=' + mint + '&window=' + window;
  let job: Job | undefined;
  let lastError: ApiError | undefined;
  for (let count = 0; count < 64 && Date.now() < deadline; count++) {
    const path = job ? '/analysis/jobs/' + encodeURIComponent(job.id) : start;
    let delay: number;
    try {
      const { data, retry } = await request<Job>(path, signal, job ? 'GET' : 'POST');
      signal.throwIfAborted();
      if (!jobMatches(data, mint, window, job)) throw new Error('Snapshot mismatch');
      lastError = undefined;
      job = data;
      update(job);
      if (!pending(job)) return;
      delay = retry;
    } catch (error) {
      if (!(error instanceof ApiError) || ![429, 503].includes(error.status)) throw error;
      lastError = error;
      delay = error.retry;
    }
    if (Date.now() + delay >= deadline) break;
    await wait(delay, signal);
  }
  throw lastError ?? new Error('Polling limit reached');
}
