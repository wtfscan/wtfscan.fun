import { attrs, fields, list, number, text, type Get } from '../_shared/coingecko.ts';
import { network, relationship } from '../_shared/discovery.ts';
import { mintAddress } from '../_shared/mint.ts';
import { tokenImageUrl } from '../_shared/token-image.ts';
import { rawAmount } from './universe.ts';

const pageSize = 100;
const liquidReserve = 10_000;
export const wrappedSol = 'So11111111111111111111111111111111111111112';
const nativeSol = 'native:sol';
const usdc = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const usdt = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const quoteMints = new Set([wrappedSol, usdc, usdt].map((mint) => 'solana_' + mint));
const protectedMints = new Map([
  ['USDC', new Set([usdc])], ['USDT', new Set([usdt])], ['SOL', new Set([nativeSol])],
  ['WSOL', new Set([nativeSol])], ['ETH', new Set(['7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs'])],
  ['WETH', new Set(['7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs'])],
  ['WBTC', new Set(['3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh'])], ['BTC', new Set<string>()],
]);
const reservedNames = /(?:bitcoin|ethereum|solana|stablecoin|tether|usdcoin|(?:wrapped|bridged)(?:btc|eth|sol))|^(?:[wstb]*btc|[wstb]*eth|[wstb]*sol|[a-z]*usd[a-z]*|dai|pyusd|eurc)$/i;
export const portfolioMethodology = 3;
export type Position = { mint: string; symbol: string; image: string | null; usd: number };
export type Portfolio = { version: typeof portfolioMethodology; positions: Position[]; observedAt: number; complete: boolean;
  omitted: number; omittedMints?: string[] };
type Market = { price: number; reserve: number; image: string | null };

function portfolioImage(url: unknown) {
  return typeof url === 'string' && url.length <= 160 ? tokenImageUrl(url) : null;
}

export async function unlistedMarket(get: Get, mint: string, now: number): Promise<Market | null> {
  const body = await get('allocation_pools', network + '/tokens/' + mint + '/pools', { include: 'base_token,quote_token,dex', page: 1 });
  const id = 'solana_' + mint;
  const token = list(body?.included).find((row) => fields(row).id === id && fields(row).type === 'token');
  const identity = attrs(token);
  if (!token || identity.address !== mint || !text(identity.symbol)
    || [identity.symbol, identity.name].some((label) => typeof label === 'string'
      && reservedNames.test(label.replace(/[^a-z0-9]/gi, '')))) return null;
  const pools = new Map<string, { price: number; reserve: number }>();
  const addresses = new Set<string>();
  for (const row of list(body?.data)) {
    const a = attrs(row);
    const base = fields(relationship(row, 'base_token')).id, quote = fields(relationship(row, 'quote_token')).id;
    const side = base === id && quoteMints.has(String(quote)) ? 'base' : quote === id && quoteMints.has(String(base)) ? 'quote' : null;
    const dex = text(fields(relationship(row, 'dex')).id);
    const created = Date.parse(String(a.pool_created_at)) / 1000;
    const price = side ? number(a[side + '_token_price_usd']) : null;
    const reserve = number(a.reserve_in_usd);
    const trades = fields(fields(a.transactions).h24);
    if (!mintAddress(a.address) || fields(row).id !== 'solana_' + a.address || addresses.has(a.address) || !dex || pools.has(dex)
      || !Number.isFinite(created) || now - created < 86_400 || price === null || price <= 0
      || reserve === null || reserve < 100_000 || (number(fields(a.volume_usd).h24) ?? 0) < 10_000
      || (number(trades.buyers) ?? 0) < 10 || (number(trades.sellers) ?? 0) < 10) continue;
    addresses.add(a.address);
    pools.set(dex, { price, reserve });
  }
  const eligible = [...pools.values()];
  if (eligible.length < 2) return null;
  const low = Math.min(...eligible.map(({ price }) => price));
  const high = Math.max(...eligible.map(({ price }) => price));
  if (high > low * 1.05) return null;
  return { price: low, reserve: eligible.reduce((sum, pool) => sum + pool.reserve, 0),
    image: portfolioImage(identity.image_url) };
}

export async function readPortfolio(get: Get, wallet: string, now: number,
  market?: (mint: string) => Promise<Market | null>, exclude?: string): Promise<Portfolio | null> {
  const positions = new Map<string, Position>();
  const seen = new Set<string>();
  const omittedMints: string[] = [];
  const pending: { mint: string; value: number; balance: number; symbol: string; image: string | null }[] = [];
  let total: number | null = null;
  let complete = false;
  for (let page = 1; ; page++) {
    const body = await get('balances', '/onchain/wallets/' + wallet + '/balances', { networks: 'solana', page, per_page: pageSize });
    if (!body) break;
    const data = attrs(body.data);
    const count = number(data.total_holdings);
    if (data.wallet_address !== wallet || !Array.isArray(data.balances)
      || count === null || count < 0 || !Number.isInteger(count) || (total !== null && total !== count)
      || data.balances.length !== Math.min(pageSize, Math.max(0, count - seen.size))) break;
    total = count;
    let valid = true;
    for (const raw of data.balances) {
      const row = fields(raw);
      const mint = row.token_type === 'native' ? nativeSol : row.address;
      if (row.network !== 'solana' || (mint !== nativeSol && !mintAddress(mint)) || seen.has(mint)) {
        valid = false;
        break;
      }
      seen.add(mint);
      const key = mint === wrappedSol ? nativeSol : mint;
      const value = number(row.value_usd), price = number(row.price_usd), reserve = number(row.total_reserve_in_usd);
      const rawBalance = rawAmount(row.balance_raw);
      const decimals = number(row.decimals);
      const balance = rawBalance !== null && decimals !== null && Number.isInteger(decimals) && decimals >= 0 && decimals <= 255
        ? Number(rawBalance) / 10 ** decimals : null;
      const symbol = key === nativeSol ? 'SOL' : (text(row.symbol) ?? mint.slice(0, 6)).slice(0, 22);
      const image = portfolioImage(row.image_url);
      const allowedMints = protectedMints.get(symbol.toUpperCase());
      if (balance === 0 && (value === null || value === 0)) continue;
      if ((allowedMints && !allowedMints.has(key)) || value === null || value <= 0 || price === null || price <= 0 || balance === null || balance <= 0
        || Math.abs(value - price * balance) > Math.max(0.005, value * 0.01)) {
        omittedMints.push(key);
        continue;
      }
      if (key === nativeSol || (text(row.coingecko_coin_id) && reserve !== null && reserve >= liquidReserve && value <= reserve)) {
        const previous = positions.get(key);
        positions.set(key, { mint: key, symbol, image: image ?? previous?.image ?? null, usd: value + (previous?.usd ?? 0) });
      } else if (market && mint !== exclude && !text(row.coingecko_coin_id) && reserve !== null && reserve >= 200_000
        && value <= reserve * 0.01 && [row.symbol, row.name].every((label) => typeof label !== 'string'
          || !reservedNames.test(label.replace(/[^a-z0-9]/gi, '')))) {
        pending.push({ mint, value, balance, symbol, image });
      } else omittedMints.push(key);
    }
    if (!valid) break;
    if (seen.size === total) { complete = true; break; }
  }
  if (total === null) return null;
  await Promise.all(pending.sort((a, b) => b.value - a.value).map(async ({ mint, balance, value, symbol, image }) => {
    const quote = await market!(mint);
    const usd = quote ? balance * quote.price : 0;
    if (!quote || usd <= 0 || usd > quote.reserve * 0.01 || Math.abs(usd - value) > value * 0.10) omittedMints.push(mint);
    else positions.set(mint, { mint, symbol, image: quote.image ?? image, usd });
  }));
  return { version: portfolioMethodology, positions: [...positions.values()], observedAt: now, complete,
    omitted: omittedMints.length, omittedMints };
}
