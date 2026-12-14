import { attrs, fields, list, number, text, type Fields } from '../_shared/coingecko.ts';
import { isSigningAddress, mintAddress } from '../_shared/mint.ts';
import { incinerator, infrastructureLabel, parsed, rpcRows, system, tokenAccount, tokenPrograms } from '../_shared/whale-holders.ts';

export const rankLimit = 40; // CoinGecko's documented Solana ceiling.
export const sampleLimit = 30;
export type Holder = { wallet: string; rank: number; amount: number; provider: Fields | null };

export const rawAmount = (value: unknown) =>
  typeof value === 'string' && /^\d{1,20}$/.test(value) && BigInt(value) <= 2n ** 64n - 1n ? BigInt(value) : null;

const burn = (address: string) => address === system || address === incinerator;
const isWallet = (account: Fields) => account.owner === system && account.executable === false && account.space === 0;

export function rankedPayload(mint: string, body: unknown, now: number) {
  const data = fields(fields(body).data);
  const result = attrs(data);
  const updated = Date.parse(text(result.last_updated_at) ?? '') / 1000;
  if (data.id !== 'solana_' + mint || !Array.isArray(result.holders) || result.holders.length > rankLimit) return null;
  if (!result.holders.length) return { updated, rows: [], addresses: [] };
  if (!Number.isFinite(updated) || updated > now + 5 || updated < now - 1800) return null;
  const rows = list(result.holders).map(fields);
  const ranks = rows.map((row) => number(row.rank));
  if (ranks.some((rank, i) => rank !== i + 1)) return null;
  const addresses = rows.map(({ address }) => address).filter(mintAddress);
  if (addresses.length !== rows.length || new Set(addresses).size !== rows.length || addresses.includes(mint)) return null;

  return { updated, rows, addresses };
}

export async function readUniverse(
  mint: string, body: unknown, rpc: (keys: string[], minSlot?: number) => Promise<unknown>, now: number,
) {
  const ranked = rankedPayload(mint, body, now);
  if (!ranked?.rows.length) return null;
  const { updated, rows, addresses } = ranked;
  const resolved = rpcRows(await rpc([mint, ...addresses]), rows.length + 1);
  const [mintAccount, ...accounts] = resolved?.value.map(fields) ?? [];
  const mintData = fields(fields(mintAccount?.data).parsed);
  const mintInfo = fields(mintData.info);
  const program = mintAccount?.owner;
  const decimals = number(mintInfo.decimals);
  const supply = rawAmount(mintInfo.supply);
  const supplyRaw = supply && supply > 0n ? supply : null;
  const validMint = resolved && typeof program === 'string' && tokenPrograms.has(program)
    && mintAccount.executable === false && mintData.type === 'mint' && mintInfo.isInitialized === true
    && decimals !== null && Number.isInteger(decimals) && decimals >= 0 && decimals <= 255;
  const scale = validMint ? 10 ** decimals : null;
  const candidates = validMint ? accounts.map((account) => tokenAccount(account, mint, program)) : [];
  const byAddress = new Map(addresses.map((address, index) => [address, accounts[index]]));
  const extra = [...new Set(candidates.flatMap((candidate) => candidate && !byAddress.has(candidate.wallet)
    && !burn(candidate.wallet) && isSigningAddress(candidate.wallet) ? [candidate.wallet] : []))];
  if (extra.length && resolved) {
    const owners = rpcRows(await rpc(extra, resolved.slot), extra.length, resolved.slot);
    owners?.value.forEach((entry, index) => byAddress.set(extra[index], fields(entry)));
  }

  const blocked = new Set<string>();
  for (const [index, row] of rows.entries()) {
    if (infrastructureLabel.test(text(row.label) ?? '')) {
      blocked.add(addresses[index]);
      const owner = candidates[index]?.wallet;
      if (owner) blocked.add(owner);
    }
  }
  const eligible = new Map<string, { rank: number; accountTotal: bigint; authority: Fields | null }>();
  let excluded = 0, unresolved = 0;
  for (const [index, row] of rows.entries()) {
    const candidate = candidates[index];
    const address = addresses[index];
    const wallet = candidate?.wallet ?? address;
    const account = byAddress.get(wallet);
    if (burn(wallet) || blocked.has(wallet) || blocked.has(address) || account?.executable === true
      || (account?.owner && !isWallet(account)) || (candidate && !isSigningAddress(wallet))) {
      excluded++;
      continue;
    }
    const amount = number(row.amount);
    if (!validMint || !account || !isWallet(account) || !isSigningAddress(wallet)
      || amount === null || amount <= 0 || (candidate && (!scale
        || Math.abs(Number(candidate.amount) / scale - amount) > amount * 1e-6))) {
      unresolved++;
      continue;
    }
    const holder = eligible.get(wallet) ?? { rank: index + 1, accountTotal: 0n, authority: null };
    if (candidate) holder.accountTotal += candidate.amount;
    else holder.authority = row;
    eligible.set(wallet, holder);
  }
  const holders: Holder[] = [];
  for (const [wallet, entry] of eligible) {
    const sum = Number(entry.accountTotal) / (scale ?? 1);
    const reported = number(entry.authority?.amount);
    if (reported !== null && reported < sum * (1 - 1e-6)) {
      unresolved += rows.filter((_, index) => addresses[index] === wallet || candidates[index]?.wallet === wallet).length;
      continue;
    }
    holders.push({ wallet, rank: entry.rank, amount: reported ?? sum, provider: entry.authority });
  }
  holders.sort((a, b) => b.amount - a.amount || a.rank - b.rank);
  return { capturedAt: new Date(updated * 1000).toISOString(), candidates: rows.length, excluded, unresolved,
    authorities: holders.length, holders: holders.slice(0, sampleLimit),
    supply: supplyRaw !== null && scale !== null ? Number(supplyRaw) / scale : null, decimals };
}

export type Universe = NonNullable<Awaited<ReturnType<typeof readUniverse>>>;
export function rpcParams(keys: string[], minContextSlot?: number) {
  return [keys, minContextSlot === undefined ? parsed : { ...parsed, minContextSlot }];
}
