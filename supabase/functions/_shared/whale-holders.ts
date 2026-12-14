import { fields, list } from './coingecko.ts';
import { holderSnapshot } from './inspect.ts';
import { isSigningAddress, mintAddress } from './mint.ts';

export const whaleMethodology = 'large-token-account-authorities-v1';
export const whaleFreshness = 300;
export const whaleLiveSeconds = 30;
const minWallets = 5;
export const system = '11111111111111111111111111111111';
export const incinerator = '1nc1nerator11111111111111111111111111111111';
export const tokenPrograms = new Set(['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb']);
export const infrastructureLabel = /\b(?:exchange|custody|vault|reserve|bonding curve|liquidity pool|burn(?:ed)?|binance|coinbase|kraken|okx|kucoin|bybit|mexc|gate\.io)\b/i;
const finalized = { commitment: 'finalized' };
export const parsed = { ...finalized, encoding: 'jsonParsed' };
type Read = (method: 'getTokenLargestAccounts' | 'getMultipleAccounts', params: unknown[]) => Promise<unknown>;

export type WhaleSnapshot = {
  capturedAt: number;
  slot: number;
  returned: number;
  excluded: number;
  unresolved: number;
  members: { wallet: string; amount: string; accounts: string[] }[];
};

export function rpcRows(body: unknown, count?: number, minimumSlot = 1) {
  const { context, value } = fields(body);
  const slot = fields(context).slot;
  if (typeof slot !== 'number' || !Number.isSafeInteger(slot) || slot < minimumSlot
    || !Array.isArray(value) || (count !== undefined && value.length !== count)) return null;
  return { slot, value: list(value) };
}

export function tokenAccount(value: unknown, mint: string, program: string) {
  const account = fields(value);
  const token = fields(fields(account.data).parsed);
  const info = fields(token.info);
  const amount = fields(info.tokenAmount).amount;
  if (account.owner !== program || account.executable !== false || token.type !== 'account'
    || info.mint !== mint || info.state !== 'initialized' || !mintAddress(info.owner)
    || typeof amount !== 'string' || !/^[1-9]\d{0,19}$/.test(amount) || BigInt(amount) > 2n ** 64n - 1n) return null;
  return { wallet: info.owner, amount: BigInt(amount) };
}

export async function readWhaleSnapshot(rpc: Read, mint: string, holders: Promise<unknown>,
  now = () => Date.now() / 1000): Promise<WhaleSnapshot | null> {
  const largest = rpcRows(await rpc('getTokenLargestAccounts', [mint, finalized]));
  if (!largest || largest.value.length > 20) return null;
  const accounts = largest.value.map((row) => fields(row).address).filter(mintAddress);
  if (!accounts.length || accounts.length !== largest.value.length || new Set(accounts).size !== accounts.length) return null;
  if (accounts.includes(mint)) return null;
  const tokenRows = rpcRows(await rpc('getMultipleAccounts', [[mint, ...accounts], { ...parsed, minContextSlot: largest.slot }]),
    accounts.length + 1, largest.slot);
  if (!tokenRows) return null;
  const [mintRow, ...accountRows] = tokenRows.value;
  const program = fields(mintRow).owner;
  const mintData = fields(fields(fields(mintRow).data).parsed);
  if (typeof program !== 'string' || !tokenPrograms.has(program) || mintData.type !== 'mint'
    || fields(mintData.info).isInitialized !== true) return null;
  const candidates = accountRows.map((row) => tokenAccount(row, mint, program));
  const wallets = [...new Set(candidates.flatMap((candidate) => candidate && isSigningAddress(candidate.wallet) ? [candidate.wallet] : []))];
  if (!wallets.length) return null;
  const ownerRows = rpcRows(await rpc('getMultipleAccounts', [wallets, { ...parsed, minContextSlot: tokenRows.slot }]),
    wallets.length, tokenRows.slot);
  if (!ownerRows) return null;
  const capturedAt = Math.ceil(now());
  const sources = new Map(wallets.map((wallet, index) => [wallet, fields(ownerRows.value[index])]));
  // Positive label hints can withhold a candidate. Missing labels confer no custody evidence.
  const labels = new Set(holderSnapshot(await holders, []).rows.flatMap(({ address, label }) =>
    address && label && infrastructureLabel.test(label) ? [address] : []));
  const members = new Map<string, { amount: bigint; accounts: string[] }>();
  let excluded = 0;
  let unresolved = 0;
  for (const [index, candidate] of candidates.entries()) {
    const account = accounts[index];
    const wallet = candidate?.wallet;
    const owner = wallet ? sources.get(wallet) : undefined;
    if (wallet && (wallet === system || wallet === incinerator || !sources.has(wallet) || owner?.executable === true)) {
      excluded++;
    } else if (!candidate || !owner || owner.owner !== system || owner.executable !== false || owner.space !== 0
      || labels.has(candidate.wallet) || labels.has(account)) {
      unresolved++;
    } else {
      const member = members.get(candidate.wallet) ?? { amount: 0n, accounts: [] };
      member.amount += candidate.amount;
      member.accounts.push(account);
      members.set(candidate.wallet, member);
    }
  }
  if (members.size < minWallets) return null;
  return { capturedAt, slot: tokenRows.slot, returned: accounts.length, excluded, unresolved,
    members: [...members].map(([wallet, { amount, accounts }]) => ({ wallet, amount: String(amount), accounts })) };
}

export function sampledWhaleEvidence(snapshot: WhaleSnapshot | null, cutoff: number, now: number,
  exclusions: ReadonlySet<string>, live = false) {
  const compatible = snapshot && cutoff <= now && snapshot.capturedAt <= Math.ceil(now)
    && now - snapshot.capturedAt < whaleFreshness
    && snapshot.capturedAt <= cutoff + (live ? whaleLiveSeconds : 0);
  const members = compatible ? snapshot.members.filter(({ wallet, accounts }) =>
    !exclusions.has(wallet) && !accounts.some((account) => exclusions.has(account))) : [];
  const retained = members.reduce((total, { accounts }) => total + accounts.length, 0);
  const usable = members.length >= minWallets;
  return {
    status: usable ? 'partial' as const : 'unavailable' as const,
    wallets: new Set(usable ? members.map(({ wallet }) => wallet) : []),
    reason: usable ? 'verified_large_account_sample' : compatible ? 'insufficient_verified_wallets' : 'holder_snapshot_outside_cutoff',
    excluded: compatible ? snapshot.returned - snapshot.unresolved - retained : 0,
    returned: compatible ? snapshot.returned : 0,
    snapshot: compatible ? 'returned' : 'unavailable',
    timing: usable && snapshot ? snapshot.capturedAt > cutoff ? 'after_cutoff' as const : 'at_or_before_cutoff' as const : null,
    updatedAt: compatible ? new Date(snapshot.capturedAt * 1000).toISOString() : null,
    unresolved: compatible ? snapshot.unresolved : null,
  };
}
