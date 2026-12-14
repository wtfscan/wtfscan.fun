import type { Valuation, Launchpad } from '../_shared/valuation.ts';
import type { CaptureCandidate, LaunchHint } from '../_shared/early-buyers-candidates.ts';
import type { Chart, JobMarket, Rolling } from './market.ts';
import type { WalletProfile } from '../_shared/flow-cache.ts';
import { methodology, type EarlyBuyersClaim, type EarlyBuyersState, type VerificationFailure } from './early-buyers.ts';

export type State = 'running' | 'initial-ready' | 'complete' | 'partial' | 'failed';
export type Job = {
  id: string;
  mint: string;
  window: import('../_shared/capital-flow.ts').AnalysisWindow;
  cutoff: number;
  fresh_until: string;
  updated_at: string;
  initial_at: string | null;
  state: State;
  lease_until: string;
  run_count: number;
  attempts: number;
  market?: JobMarket | null;
  public_analysis?: boolean;
  initial: import('./service.ts').InitialSnapshot | null;
  /** TASK-042: newest-pages preview while running; `run` fences it to the run that wrote it. */
  preliminary?: { run: number; snapshot: import('./service.ts').PreliminarySnapshot } | null;
  enrichment: unknown;
  issue: string | null;
};

/** Immutable presentation snapshot of a completed analysis or a published Trending event (TASK-041A). */
export type Snapshot = Pick<Job, 'mint' | 'window' | 'cutoff' | 'issue' | 'initial' | 'enrichment'> & {
  id: string; version: number; source: 'analysis' | 'discovery'; state: 'complete' | 'partial';
  created_at: string; expires_at: string; market: Job['market']; metadata: Metadata | null; event_id: number | null;
};

export type Claim = { job: Job; claimed: boolean } | { error: 'not_found' | 'busy' | 'rate_limited' };
import type { PublicWindow } from '../_shared/public-windows.ts';

export type Metadata = {
  data: { name: string | null; symbol: string | null; imageUrl: string | null; pool: string | null;
    priceUsd?: number | null; priceObservedAt?: string | null;
    marketChanges?: Partial<Record<PublicWindow, number | null>>;
    rolling?: Rolling | null; valuation?: Valuation | null; liquidityUsd?: number | null;
    poolCreatedAt?: string | null; launchpad?: Launchpad | null; launchHint?: LaunchHint;
    volume24h?: { usd: number; scope: 'token_all_pools'; source: 'coingecko'; observedAt: string } };
  fetched_at: string;
  expires_at: string;
};

/**
 * A rejected write names only the violated constraint (a schema identifier, never data or credentials), so a persistence
 * failure can be recorded and acted on. Anything else stays the generic `database_unavailable`.
 */
export async function databaseFailure(response: Response) {
  const body = await response.json().catch(() => null) as { code?: unknown; message?: unknown } | null;
  const constraint = body?.code === '23514' && typeof body.message === 'string'
    ? /violates check constraint "([a-z0-9_]{1,63})"/.exec(body.message)?.[1] : undefined;
  return constraint ? 'check_violation:' + constraint : 'database_unavailable';
}

export function databaseRequest(config: { url: string; secret: string }, request = fetch) {
  return async function call<T>(path: string, body?: unknown, upsert = false, timeout = 5_000): Promise<T> {
    const headers: Record<string, string> = { apikey: config.secret };
    // Legacy service_role keys are JWTs. The gateway handles opaque secret keys via apikey.
    if (config.secret.startsWith('eyJ')) headers.authorization = 'Bearer ' + config.secret;
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (upsert) headers.prefer = 'resolution=merge-duplicates,return=minimal';
    const response = await request(config.url + '/rest/v1/' + path, {
      method: body === undefined ? 'GET' : 'POST', headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error', signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok) throw new Error(await databaseFailure(response));
    if (response.status === 204 || upsert) return undefined as T;
    return await response.json() as T;
  };
}

export function database(config: { url: string; secret: string }, request = fetch) {
  const call = databaseRequest(config, request);
  return {
    throttle: (kind: 'start' | 'poll') => call<boolean>('rpc/m2_throttle', { p_kind: kind }),
    claim: (mint: string | null, window: Job['window'] | null, id: string | null, publicStart = false) => publicStart
      ? call<Claim>('rpc/m6_claim_public', { p_mint: mint, p_window: window })
      : call<Claim>('rpc/m2_claim', { p_mint: mint, p_window: window, p_id: id }),
    reserve: (job: Job, daily: number | null, validation: number) => call<string>('rpc/m2_reserve', {
      p_id: job.id, p_run: job.run_count, p_daily: daily, p_validation: validation,
    }),
    claimWhales: (mint: string, method: string, cutoff: number, capture: boolean, job: string | null) =>
      call<{ snapshot: import('../_shared/whale-holders.ts').WhaleSnapshot } | { lease: string } | { pending: true } | null>('rpc/m5d2_claim', {
        p_mint: mint, p_method: method, p_cutoff: cutoff, p_capture: capture, p_job: job,
      }),
    reserveWhaleRpc: (mint: string, method: string, lease: string) =>
      call<boolean>('rpc/m5d2_reserve_rpc', { p_mint: mint, p_method: method, p_lease: lease }),
    finishWhales: (mint: string, method: string, lease: string, snapshot: import('../_shared/whale-holders.ts').WhaleSnapshot | null) =>
      call<boolean>('rpc/m5d2_finish', { p_mint: mint, p_method: method, p_lease: lease, p_snapshot: snapshot }),
    claimEarlyBuyers: (mint: string, cutoff: number, allowRequests: boolean, method: number, uncapped = false) =>
      call<EarlyBuyersClaim | null>(uncapped ? 'rpc/t50_early_claim' : 'rpc/m5d1_claim', {
      p_mint: mint, p_method: method, p_cutoff: cutoff, p_start_work: allowRequests,
    }),
    noteRateLimit: () => call<boolean>('rpc/m6_note_rate_limit', { p_source: 'analysis' }),
    enqueueEarlyBuyers: (candidate: CaptureCandidate) => call<number>('rpc/m5d1b_enqueue', {
      p_method: methodology, p_on_demand: true, p_items: [candidate],
    }),
    earlyBuyersState: (mint: string) => call<EarlyBuyersState | null>('rpc/m7_early_state', {
      p_mint: mint, p_method: methodology,
    }),
    reserveEarlyBuyers: (job: Job, lease: string, daily: number | null, validation: number) => call<string>('rpc/m5d1_reserve', {
      p_mint: job.mint, p_method: 1, p_lease: lease, p_job: job.id, p_run: job.run_count,
      p_daily: daily, p_validation: validation,
    }),
    finishEarlyBuyers: (mint: string, lease: string, status: 'verified' | VerificationFailure, wallets: string[]) =>
      call<boolean>('rpc/m5d1_finish', { p_mint: mint, p_method: 1, p_lease: lease, p_status: status, p_wallets: wallets }),
    publishEarlyBuyers: (job: Job, method: number, proofVerifiedAt: string, state: 'complete' | 'partial', snapshot: unknown, issue: string | null) =>
      call<boolean>('rpc/m5d1_publish', { p_mint: job.mint, p_method: method, p_proof: proofVerifiedAt,
        p_job: job.id, p_run: job.run_count, p_state: state, p_snapshot: snapshot, p_issue: issue }),
    publish: (job: Job, state: State, snapshot: unknown, issue: string | null) =>
      call<boolean>('rpc/m2_publish', { p_id: job.id, p_run: job.run_count, p_state: state, p_snapshot: snapshot, p_issue: issue }),
    publishPreliminary: (job: Job, snapshot: unknown) =>
      call<boolean>('rpc/t42_publish_preliminary', { p_id: job.id, p_run: job.run_count, p_snapshot: snapshot }),
    publishMarket: (job: Job, market: JobMarket) => call<boolean>('rpc/m5c_publish_market', {
      p_id: job.id, p_run: job.run_count, p_market: market,
    }),
    reserveContext: (mint: string, daily: number | null, validation: number) => call<boolean>('rpc/m4_reserve_context', {
      p_mint: mint, p_daily: daily, p_validation: validation,
    }),
    async validationOpen(digest: string) {
      const filters = new URLSearchParams({
        bucket: 'eq.m5a-gate:' + digest, expires_at: 'gt.' + new Date().toISOString(), select: 'amount',
      });
      const rows = await call<Array<{ amount: number }>>('api_budget_counters?' + filters);
      return rows.some(({ amount }) => amount > 0 && amount <= 150);
    },
    reserveValidation: (digest: string, job: Job | null, mint: string | null) => call<string>('rpc/m5a_reserve', {
      p_digest: digest, p_id: job?.id ?? null, p_run: job?.run_count ?? null, p_mint: mint,
    }),
    async cachedMovements(mint: string) {
      const filters = new URLSearchParams({
        mint: 'eq.' + mint, window: 'in.(5M,15M,1H,4H,24H)',
        or: '(market->chart->>coverage.eq.complete,initial->chart->>coverage.eq.complete)',
        cutoff: 'gte.' + Math.floor(Date.now() / 1000 - 300),
        order: 'cutoff.desc',
        select: 'window,marketPool:market->chart->>pool,marketTo:market->chart->>to,marketChange:market->chart->changePercent,'
          + 'pool:initial->chart->>pool,to:initial->chart->>to,change:initial->chart->changePercent',
      });
      const rows = await call<Array<{ window: PublicWindow; pool: string; to: string; change: number | null;
        marketPool: string; marketTo: string; marketChange: number | null }>>('analysis_jobs?' + filters);
      return rows.flatMap((row) => {
        if (row.marketChange != null) return [{ window: row.window, pool: row.marketPool, to: row.marketTo, change: row.marketChange }];
        return row.change == null ? [] : [{ window: row.window, pool: row.pool, to: row.to, change: row.change }];
      });
    },
    snapshot: (id: string) => call<Snapshot | null>('rpc/m8_snapshot', { p_id: id }),
    async metadata(mint: string): Promise<Metadata | undefined> {
      const rows = await call<Metadata[]>('token_metadata_cache?mint=eq.' + mint + '&select=data,fetched_at,expires_at');
      return rows.at(0);
    },
    putMetadata: (mint: string, metadata: Metadata) => call('token_metadata_cache', { mint, ...metadata }, true),
    async chart(mint: string, window: Job['window']) {
      const filters = new URLSearchParams({
        mint: 'eq.' + mint, window: 'eq.' + window, or: '(market->>chart.not.is.null,initial->>chart.not.is.null)',
        created_at: 'gte.' + new Date(Date.now() - 7_200_000).toISOString(),
        order: 'created_at.desc', limit: '1',
        select: 'cutoff,fresh_until,chart:initial->chart,marketChart:market->chart',
      });
      const rows = await call<Array<Pick<Job, 'cutoff' | 'fresh_until'> & {
        chart: Chart | null; marketChart: Chart | null;
      }>>('analysis_jobs?' + filters);
      const row = rows.at(0);
      return row && { cutoff: row.cutoff, fresh_until: row.fresh_until, chart: row.marketChart ?? row.chart };
    },
    wallets: (wallets: string[], cutoff: number) => call<WalletProfile[]>('rpc/m2_wallets', {
      p_wallets: wallets, p_cutoff: cutoff,
    }),
    freshRead: (wallets: string[]) => call<import('../_shared/fresh-wallets.ts').FreshEvidence[]>('rpc/m8_fresh_read', { p_wallets: wallets }),
    freshLease: (wallet: string, job: Job) => call<string | null>('rpc/m8_fresh_lease', { p_wallet: wallet, p_job: job.id }),
    freshReserve: (wallet: string, lease: string, kind: string) => call<string>('rpc/m8_fresh_reserve', {
      p_wallet: wallet, p_lease: lease, p_kind: kind,
    }),
    freshFinish: (wallet: string, lease: string, evidence: unknown) => call<boolean>('rpc/m8_fresh_finish', {
      p_wallet: wallet, p_lease: lease, p_evidence: evidence,
    }),
    freshSuspend: () => call<boolean>('rpc/m8_fresh_suspend', {}),
    swapRead: (mint: string, from: number, to: number) => call<Array<{ minUsd: number; from: number; to: number; payload: unknown }>>(
      'rpc/t46_swap_read', { p_mint: mint, p_from: from, p_to: to }, false, 8_000),
    swapWrite: (mint: string, segment: { minUsd: number; from: number; to: number; rows: number; payload: unknown }, provenance: unknown) =>
      call<string>('rpc/t46_swap_write', { p_mint: mint, p_min: segment.minUsd, p_from: segment.from, p_to: segment.to,
        p_rows: segment.rows, p_payload: segment.payload, p_provenance: provenance }, false, 10_000),
    putWallet: (profile: WalletProfile) => call('wallet_evidence_cache', {
      wallet: profile.wallet, checked_through: profile.checkedThrough, qualified: profile.qualified,
      earliest: profile.earliest, expires_at: new Date(profile.expiresAt * 1000).toISOString(), profile,
    }, true),
  };
}
export type Database = ReturnType<typeof database>;
