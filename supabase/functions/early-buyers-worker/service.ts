import { client, type Get } from '../_shared/coingecko.ts';
import type { scannerDatabase } from '../_shared/scanner-db.ts';
import { authorized } from '../_shared/internal-token.ts';
import { methodology } from '../analysis/early-buyers.ts';
import { helius, VerificationError } from './helius.ts';
import { verifyCandidate, type Candidate, type Outcome } from './verify.ts';

type DB = ReturnType<typeof scannerDatabase>;
type Claim = Candidate & { lease: string; lease_until: string; mint_coin: number; coin_attempts: number; usage_only?: boolean };

async function run(config: { coin: string; key: string }, db: DB, request: typeof fetch) {
  const candidate = await db.rpc<Claim | null>('m5d1b_claim', { p_method: methodology });
  if (!candidate) return 'idle';
  const args = { p_mint: candidate.mint, p_method: methodology, p_lease: candidate.lease };
  const started = Date.now();
  const deadline = Math.min(started + 42_000, Date.parse(candidate.lease_until) - 8_000);
  let throttled = false;
  let heliusAttempts = 0;
  const reserve = (method: string) => throttled ? Promise.resolve('disabled')
    : db.rpc<string>('m5d1b_reserve', { ...args, p_kind: method });
  const suspend = () => {
    throttled = true;
    return db.rpc('m5d1b_suspend', { p_lease: candidate.lease });
  };
  const rpc = helius(config.key, async (method) => {
    const status = await reserve(method);
    if (status === 'ok') heliusAttempts++;
    return status;
  }, () => db.rpc('m5d1b_release_rpc', { p_lease: candidate.lease }), deadline, request, suspend);
  let attempts = candidate.coin_attempts;
  // Automatic candidates keep their cumulative cap and at least one reserved membership attempt.
  const limit = candidate.usage_only ? Infinity : candidate.mint_coin;
  const discoveryLimit = candidate.usage_only ? Infinity : Math.min(2, limit - 1);
  const reports: ReturnType<typeof makeClient>[] = [];
  const makeClient = (maxAttempts: number) => client(config.coin, attempts, async () => {
    if (Date.now() >= deadline) throw new VerificationError('provider_failure', 'worker_time_limit');
    let verdict = await reserve('coin');
    while (candidate.usage_only && verdict === 'rate_limited' && Date.now() + 1250 < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      verdict = await reserve('coin');
    }
    if (verdict !== 'ok') throw new VerificationError('budget_failure', verdict);
    attempts++;
  }, async (input, init) => {
    const response = await request(input, {
      ...init, signal: AbortSignal.any([init?.signal ?? AbortSignal.timeout(10_000),
        AbortSignal.timeout(Math.max(1, deadline - Date.now()))]),
    });
    if (response.status === 429) await db.rpc('m6_note_rate_limit', { p_source: 'verification' }).catch(() => {});
    if (response.status === 429 || response.status === 402) await suspend();
    return response;
  }, { maxAttempts, spacingMs: 500, maxRetryDelayMs: 1000 });

  let outcome: Outcome;
  try {
    const discovery = makeClient(discoveryLimit);
    reports.push(discovery);
    let membership: ReturnType<typeof makeClient> | undefined;
    const get: Get = async (...params) => {
      const searching = params[0] === 'early_buyers_discover';
      if (!searching && !membership) {
        membership = makeClient(limit);
        reports.push(membership);
      }
      const api = searching ? discovery : membership!;
      const page = await api.get(...params);
      if (searching && api.report().stop === 'attempt_budget_exhausted') return undefined;
      if (!page) throw new VerificationError(api.report().stop === 'attempt_budget_exhausted' ? 'budget_failure' : 'provider_failure',
        api.report().stop ?? (Date.now() >= deadline ? 'worker_time_limit' : 'provider_failure'));
      return page;
    };
    outcome = await verifyCandidate(candidate, get, rpc, Math.floor(Date.now() / 1000), () => limit - attempts,
      async (proof) => {
        if (!await db.rpc('m5d1b_save_proof', { ...args, p_proof: proof })) throw new VerificationError('budget_failure');
      }, () => Math.max(0, discoveryLimit - attempts), candidate.usage_only ? 21_000 : undefined);
  } catch (error) {
    const status = error instanceof VerificationError ? error.status : 'provider_failure';
    const reason = candidate.usage_only && error instanceof VerificationError ? error.message : status;
    outcome = reason === 'worker_time_limit' ? { status: 'incomplete', reason } : { status, reason, retry: true };
  }
  const finished = await db.rpc<boolean>('m5d1b_finish', {
    ...args, p_status: outcome.status, p_reason: outcome.reason, p_retry: !!outcome.retry,
    p_proof: outcome.proof ?? null, p_wallets: outcome.wallets ?? [], p_rows: outcome.rows ?? null, p_pages: outcome.pages ?? null, p_indexed_through: outcome.indexedThrough ?? null,
  });
  const providerReports = reports.map((api) => api.report());
  console.log(JSON.stringify({ event: 'early_buyers_usage', mint: candidate.mint, onDemand: !!candidate.usage_only,
    elapsedMs: Date.now() - started, status: outcome.status, reason: outcome.reason,
    coinAttempts: attempts - candidate.coin_attempts, estimatedCoinCredits: providerReports.reduce((sum, item) => sum + item.estimatedCredits, 0),
    heliusAttempts, estimatedHeliusCredits: 10 * heliusAttempts, rows: outcome.rows, pages: outcome.pages,
    providerErrors: providerReports.flatMap(({ attempts }) => attempts.filter(({ error }) => error)) }));
  return finished ? outcome.status : 'lease_lost';
}

export function workerHandler(config: { coin: string; key: string; token: string }, db: DB, request: typeof fetch = fetch) {
  return async (incoming: Request) => {
    const reply = (status: string, code: number, jobs?: string[]) =>
      Response.json({ status, ...(jobs ? { jobs } : {}) }, { status: code, headers: { 'cache-control': 'no-store' } });
    if (!authorized(config.token, incoming.headers.get('x-wtfscan-early-buyers-token'))) return reply('unauthorized', 401);
    if (incoming.method !== 'POST') return reply('method_not_allowed', 405);
    if (!config.coin || !config.key) return reply('provider_unconfigured', 503);
    const outcomes = await Promise.allSettled([run(config, db, request)]);
    const jobs = outcomes.map((result) => result.status === 'fulfilled' ? result.value : 'database_unavailable');
    return jobs.includes('database_unavailable') ? reply('database_unavailable', 503, jobs) : reply('complete', 200, jobs);
  };
}
