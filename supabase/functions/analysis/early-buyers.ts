import { attrs, client, paginate, type PageResult } from '../_shared/coingecko.ts';
import { earlyBuyers, earlyWindow, type EarlyMethod, type VerifiedEarlyBuyers } from '../_shared/cohorts.ts';
import { network } from '../_shared/discovery.ts';
import { mintAddress } from '../_shared/mint.ts';
import { parseTrade } from '../_shared/trades.ts';
import type { Database, Job } from './database.ts';

import { methodology } from '../_shared/early-buyers-candidates.ts';
export { methodology };
export type VerificationFailure = 'incomplete' | 'provider_failure' | 'budget_failure';
export type EarlyBuyersStatus = 'pending' | 'unverified_launch' | 'verified' | VerificationFailure;
/** Discovery stage of a search-first candidate (TASK-044). */
export type EarlyBuyersReason = 'discovery_pending' | 'launch_identified' | 'unsupported_launch' | 'outside_horizon'
  | 'incomplete_evidence' | 'provider_failure' | 'budget_failure' | 'row_limit' | 'worker_time_limit';
export type EarlyBuyersState = { status: Exclude<EarlyBuyersStatus, 'verified'>; reason: EarlyBuyersReason };
export type LaunchProof = {
  trading_start: number;
  curve: string;
  launch_slot: number;
  launch_signature: string;
  launch_wallet: string;
  order_slot?: number | null;
  order_signatures?: string[];
  /** TASK-045: the launch venue; proofs without one are Pump.fun. */
  provenance?: { venue?: 'pump' | 'raydium-launchlab' };
};
/** CoinGecko dex id of the venue that must have indexed the launch buy. */
export const venueDex = (proof: LaunchProof) => proof.provenance?.venue === 'raydium-launchlab' ? 'raydium-launchlab' : 'pump-fun';
export type EarlyBuyersClaim =
  | { status: 'verified'; trading_start: number; wallets: string[]; start_verified_at: string }
  | { status: 'pending' | VerificationFailure; lease?: null }
  | (LaunchProof & { status: 'pending'; lease: string; attempts: number; start_verified_at: string });
type Verification = { status: Exclude<EarlyBuyersStatus, 'verified'>; reason?: EarlyBuyersReason }
  | { status: 'verified'; membership: VerifiedEarlyBuyers; proofVerifiedAt: string; methodology: EarlyMethod };

export function verifyIndexedBuyers(mint: string, proof: LaunchProof, page: PageResult,
  onCutoffTie?: (slot: number, signatures: string[]) => void, indexedThrough?: number, method: EarlyMethod = 1) {
  const from = proof.trading_start;
  const { seconds } = earlyWindow[method];
  const to = indexedThrough ?? from + seconds;
  if (page.termination !== 'last_page' || !Number.isSafeInteger(to) || to <= from || to > from + seconds
    || (method !== 1 && to !== from + seconds)) return null;
  let launchFound = false;
  const positions = new Map<string, { slot: number; transaction: number }>();
  const slotTimes = new Map<number, number>();
  const transactionOrder = new Map(proof.order_signatures?.map((signature, index) => [signature, index]));
  if (transactionOrder.size !== (proof.order_signatures?.length ?? 0)) return null;
  for (const row of page.rows) {
    const trade = parseTrade(row, mint);
    const slot = attrs(row).block_number;
    if (typeof slot !== 'number' || !Number.isSafeInteger(slot) || slot < proof.launch_slot
      || trade.timestamp === null || trade.timestamp < from || trade.timestamp > to
      || !mintAddress(trade.pool) || !mintAddress(trade.from) || !mintAddress(trade.to)
      || !trade.id || !trade.signature || !trade.direction
      || trade.fromAmount === null || trade.fromAmount <= 0 || trade.toAmount === null || trade.toAmount <= 0
      || (trade.direction === 'buy' && !mintAddress(trade.wallet))) return null;
    const previousSlot = positions.get(trade.id)?.slot;
    if (previousSlot !== undefined && previousSlot !== slot) return null;
    const previousTime = slotTimes.get(slot);
    if (previousTime !== undefined && previousTime !== trade.timestamp) return null;
    slotTimes.set(slot, trade.timestamp);
    const transaction = slot === proof.order_slot ? transactionOrder.get(trade.signature) : 0;
    if (transaction === undefined) return null;
    positions.set(trade.id, { slot, transaction });
    if (trade.timestamp === from && slot === proof.launch_slot && trade.pool === proof.curve
      && trade.dex === venueDex(proof) && trade.signature === proof.launch_signature
      && trade.direction === 'buy' && trade.wallet === proof.launch_wallet) launchFound = true;
  }
  if (!launchFound) return null;
  if (indexedThrough !== undefined) {
    let lastTime = from;
    for (const [, time] of [...slotTimes].sort(([a], [b]) => a - b)) {
      if (time < lastTime) return null;
      lastTime = time;
    }
  }
  const result = earlyBuyers({ mint, from, to, page, expiresAt: Infinity }, mint, from, from + seconds, positions, indexedThrough, method);
  if (result.cutoffSlot !== undefined && proof.order_slot === undefined) {
    const slot = result.cutoffSlot;
    onCutoffTie?.(slot, [...new Set(page.rows.filter((row) => attrs(row).block_number === slot)
      .map((row) => parseTrade(row, mint).signature!))]);
  }
  return result.status === 'available' && result.wallets.has(proof.launch_wallet) ? [...result.wallets] : null;
}

export async function loadEarlyBuyers(db: Database, job: Job, allowRequests: boolean,
  config: { key: string; daily: number | null; validation: number }, deadline: number, request: typeof fetch): Promise<Verification> {
  try {
    // Verified V2 membership wins. V1 evidence stays labeled V1 and is never relabeled.
    const current = await db.claimEarlyBuyers(job.mint, job.cutoff, false, methodology);
    if (current?.status === 'verified') {
      return { status: 'verified', methodology, proofVerifiedAt: current.start_verified_at,
        membership: { tradingStart: current.trading_start, wallets: current.wallets, windowSeconds: earlyWindow[methodology].seconds } };
    }
    const remainingMs = Math.min(14_000, deadline - Date.now());
    const capture = allowRequests && remainingMs > 0;
    const claim = config.daily === null
      ? await db.claimEarlyBuyers(job.mint, job.cutoff, capture, 1, true)
      : await db.claimEarlyBuyers(job.mint, job.cutoff, capture, 1);
    if (!claim) return { status: current?.status === 'pending' ? 'pending' : 'unverified_launch' };
    if (claim.status === 'verified') {
      return { status: claim.status, methodology: 1, membership: { tradingStart: claim.trading_start, wallets: claim.wallets },
        proofVerifiedAt: claim.start_verified_at };
    }
    if (!claim.lease) return { status: claim.status };

    const stopAt = Date.now() + Math.max(1, Math.min(remainingMs, deadline - Date.now()));
    let reservationFailed = false;
    const api = client(config.key, claim.attempts, async () => {
      if (Date.now() >= stopAt) return false;
      const outcome = await db.reserveEarlyBuyers(job, claim.lease, config.daily, config.validation).catch(() => 'budget_unavailable');
      reservationFailed = outcome !== 'ok' && outcome !== 'lease_lost';
      return outcome === 'ok';
    }, (input, init) => request(input, { ...init, signal: AbortSignal.any([
      init?.signal ?? AbortSignal.timeout(10_000), AbortSignal.timeout(Math.max(1, stopAt - Date.now())),
    ]) }), { maxAttempts: config.daily === null ? Infinity : 5, spacingMs: 150, maxRetryDelayMs: 1000 });
    const from = claim.trading_start;
    const page = await paginate(api.get, 'early_buyers_launch', `${network}/tokens/${job.mint}/trades/range`,
      { from, to: from + 300, include_anomalous: true }, config.daily === null ? Infinity : 5 - claim.attempts, { rowLimit: 21_000 });
    const wallets = verifyIndexedBuyers(job.mint, claim, page);
    const report = api.report();
    const failed = reservationFailed || (!wallets && report.stop === 'attempt_budget_exhausted') ? 'budget_failure'
      : page.termination === 'request_failed' ? 'provider_failure' : 'incomplete';
    const status = wallets ? 'verified' : failed;
    if (!await db.finishEarlyBuyers(job.mint, claim.lease, status, wallets ?? [])) return { status: 'incomplete' };
    return wallets ? { status: 'verified', methodology: 1, membership: { tradingStart: from, wallets }, proofVerifiedAt: claim.start_verified_at }
      : { status: failed };
  } catch {
    return { status: 'provider_failure' };
  }
}
