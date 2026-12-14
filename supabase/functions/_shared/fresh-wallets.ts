import { fields, list } from './coingecko.ts';
import { mintAddress } from './mint.ts';

/**
 * Fresh Wallets: the earliest qualifying Helius-indexed activity of an address lies within seven days
 * of the analysis cutoff. This is an observed indexed age, not proof of wallet creation time.
 *
 * Qualifying activity: a successful finalized transaction in which the address signed, or its native
 * SOL or an owned token balance changed. Positive membership additionally requires corroboration:
 *  1. Helius oldest-first history (`getTransactionsForAddress`, sortOrder asc, succeeded,
 *     tokenAccounts balanceChanged) returns that transaction first.
 *  2. The address appears in the transaction with zero lamports before it.
 *  3. Standard direct history (`getSignaturesForAddress` before that signature) is empty.
 * An older qualifying first result conclusively excludes freshness. Everything else stays unknown.
 */
export const freshMethodology = 'helius-indexed-age-v1';
export const freshSeconds = 7 * 86_400;
export const freshSource = 'helius_oldest_first+direct_signatures_before';
export type FreshRpcMethod = 'getTransactionsForAddress' | 'getSignaturesForAddress';
export type FreshRead = (method: FreshRpcMethod, params: unknown[]) => Promise<unknown>;
export type FreshClass = 'fresh' | 'older' | 'unknown';

export type FreshEvidence = {
  wallet: string;
  method: typeof freshMethodology;
  state: 'indexed' | 'unresolved';
  /** Earliest indexed qualifying activity, Unix seconds. */
  time: number | null;
  slot: number | null;
  signature: string | null;
  /** How the address took part in that transaction. */
  scope: { signer: boolean; native: boolean; token: boolean } | null;
  corroborated: boolean;
  reason: 'older_activity' | 'corroborated' | 'prior_balance' | 'earlier_direct_reference' | 'corroboration_unavailable'
    | 'no_indexed_activity' | 'invalid_response' | 'not_qualifying' | 'after_cutoff' | 'provider_failure';
  source: typeof freshSource;
  checkedAt: number;
  /** Analysis cutoff the lookup was evaluated against. */
  cutoff: number;
};

const signature = (value: unknown): value is string => typeof value === 'string' && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(value);
const whole = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/** Reads one finalized transaction body for the address. Returns null when it cannot be interpreted. */
export function inspectTransaction(body: unknown, wallet: string) {
  const tx = fields(body);
  const transaction = fields(tx.transaction);
  const meta = fields(tx.meta);
  const keys = list(fields(transaction.message).accountKeys).map(fields);
  const sig = list(transaction.signatures)[0];
  if (!whole(tx.blockTime) || !whole(tx.slot) || !signature(sig) || !keys.length || !Object.hasOwn(meta, 'err')) return null;
  if (meta.err !== null) return null;
  const account = keys.findIndex((key) => key.pubkey === wallet);
  const pre = account >= 0 ? list(meta.preBalances)[account] : undefined;
  const post = account >= 0 ? list(meta.postBalances)[account] : undefined;
  const signer = account >= 0 && keys[account].signer === true;
  const native = typeof pre === 'number' && typeof post === 'number' && pre !== post;
  const owned = (rows: unknown) => new Map(list(rows).map(fields).filter((row) => row.owner === wallet)
    .map((row) => [String(row.accountIndex) + ':' + String(row.mint), String(fields(row.uiTokenAmount).amount ?? '0')]));
  const before = owned(meta.preTokenBalances);
  const after = owned(meta.postTokenBalances);
  const token = [...new Set([...before.keys(), ...after.keys()])].some((key) => (before.get(key) ?? '0') !== (after.get(key) ?? '0'));
  return { time: tx.blockTime as number, slot: tx.slot as number, signature: sig as string, account,
    priorLamports: typeof pre === 'number' ? pre : null, scope: { signer, native, token }, qualifying: signer || native || token };
}

/** Cutoff-relative membership. Older qualifying activity excludes; only corroborated evidence admits. */
export function classifyFresh(evidence: Pick<FreshEvidence, 'state' | 'time' | 'corroborated'> | undefined, cutoff: number): FreshClass {
  if (!evidence || evidence.state !== 'indexed' || evidence.time === null) return 'unknown';
  if (evidence.time < cutoff - freshSeconds) return 'older';
  if (evidence.time > cutoff || !evidence.corroborated) return 'unknown';
  return 'fresh';
}

export const oldestFirstParams = (wallet: string) => [wallet, {
  transactionDetails: 'full', encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'finalized',
  sortOrder: 'asc', limit: 1, filters: { status: 'succeeded', tokenAccounts: 'balanceChanged' },
}];
export const directBeforeParams = (wallet: string, before: string) =>
  [wallet, { before, limit: 1, commitment: 'finalized' }];

/** At most two history requests. A thrown read or malformed reply leaves the address unresolved. */
export async function lookupFresh(rpc: FreshRead, wallet: string, cutoff: number, now: number): Promise<FreshEvidence> {
  const base = { wallet, method: freshMethodology, source: freshSource, checkedAt: Math.floor(now), cutoff } as const;
  const unresolved = (reason: FreshEvidence['reason']): FreshEvidence =>
    ({ ...base, state: 'unresolved', time: null, slot: null, signature: null, scope: null, corroborated: false, reason });
  if (!mintAddress(wallet)) return unresolved('invalid_response');
  let reply: unknown;
  try { reply = await rpc('getTransactionsForAddress', oldestFirstParams(wallet)); } catch { return unresolved('provider_failure'); }
  const data = fields(reply).data;
  if (!Array.isArray(data)) return unresolved(reply === null || reply === undefined ? 'provider_failure' : 'invalid_response');
  if (!data.length) return unresolved('no_indexed_activity');
  const first = inspectTransaction(data[0], wallet);
  if (!first) return unresolved('invalid_response');
  if (!first.qualifying) return unresolved('not_qualifying');
  const indexed = (corroborated: boolean, reason: FreshEvidence['reason']): FreshEvidence => ({ ...base, state: 'indexed',
    time: first.time, slot: first.slot, signature: first.signature, scope: first.scope, corroborated, reason });
  if (first.time < cutoff - freshSeconds) return indexed(false, 'older_activity');
  if (first.time > cutoff) return unresolved('after_cutoff');
  if (first.account < 0 || first.priorLamports !== 0) return indexed(false, 'prior_balance');
  let earlier: unknown;
  try { earlier = await rpc('getSignaturesForAddress', directBeforeParams(wallet, first.signature)); } catch { earlier = undefined; }
  if (!Array.isArray(earlier)) return indexed(false, 'corroboration_unavailable');
  return earlier.length ? indexed(false, 'earlier_direct_reference') : indexed(true, 'corroborated');
}
