import { attrs, fields, number, type PageResult } from '../_shared/coingecko.ts';
import { timestamp, normalizeTrades } from '../_shared/trades.ts';
import { assessVolumeMakers, type VolumeTrade, type VolumeVerdict } from '../_shared/volume-makers.ts';
import type { WalletProfile } from '../_shared/flow-cache.ts';
import { portfolioMethodology, wrappedSol, type Portfolio, type Position } from './portfolio.ts';
import { rawAmount, type Holder, type Universe } from './universe.ts';

export const holderMethodology = 3;
const day = 86_400;

export function statistics(values: number[]) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return { count: sorted.length, mean: sorted.reduce((total, value) => total + value / sorted.length, 0),
    median: sorted.length % 2 ? sorted[mid] : sorted[mid - 1] / 2 + sorted[mid] / 2 };
}

export function portfolioMetrics(mint: string, wallets: ReadonlyMap<string, Portfolio>) {
  const totals: number[] = [];
  const assets = new Map<string, Position & { wallets: Set<string> }>();
  let priced = 0, complete = 0, partial = 0, omitted = 0;
  for (const [wallet, portfolio] of wallets) {
    const positions = portfolio.positions.filter((position) => position.mint !== mint
      && !(mint === wrappedSol && position.mint === 'native:sol'));
    const omissions = portfolio.omittedMints?.filter((asset) => asset !== mint && !(mint === wrappedSol && asset === 'native:sol')).length ?? portfolio.omitted;
    if (portfolio.complete) complete++;
    omitted += omissions;
    if (positions.length) priced++;
    if (positions.length || (portfolio.complete && !omissions)) {
      totals.push(positions.reduce((sum, position) => sum + position.usd, 0));
      if (!portfolio.complete || omissions) partial++;
    }
    for (const { usd, ...position } of positions) {
      if (usd < 1000) continue;
      const asset = assets.get(position.mint) ?? { ...position, usd: 0, wallets: new Set<string>() };
      asset.usd += usd;
      asset.image ??= position.image;
      asset.wallets.add(wallet);
      assets.set(position.mint, asset);
    }
  }
  const ranked = [...assets.values()].sort((a, b) => b.usd - a.usd || a.mint.localeCompare(b.mint));
  const usd = ranked.reduce((sum, asset) => sum + asset.usd, 0);
  const top = ranked.slice(0, 5);
  if (ranked.length > top.length) {
    const others = ranked.slice(top.length);
    top.push({ mint: 'others', symbol: 'Others', image: null, usd: others.reduce((sum, asset) => sum + asset.usd, 0),
      wallets: new Set(others.flatMap((asset) => [...asset.wallets])) });
  }
  return { portfolioMethodology, portfolio: statistics(totals), allocation: { evaluated: wallets.size, complete, priced, usd, partial, omitted,
    assets: top.map(({ wallets, ...asset }) => ({ ...asset, holders: wallets.size, share: asset.usd / usd })),
    oldestAt: wallets.size ? new Date(Math.min(...[...wallets.values()].map(({ observedAt }) => observedAt)) * 1000).toISOString() : null } };
}

export type Holding = { seconds: number; inbound: Map<string, bigint>; outbound: Map<string, bigint> };

type Transfer = { slot: number; time: number; signature: string; delta: bigint };

function holdingTransfers(page: PageResult, holder: Holder, mint: string, decimals: number, from: number, cutoff: number) {
  if (!holder.provider || from >= cutoff) return null;
  const expected = decimalRaw(holder.provider.amount, decimals);
  if (expected === null || expected === 0n) return null;
  const seen = new Set<string>();
  const transfers: Transfer[] = [];
  for (const row of page.rows) {
    const { id } = fields(row);
    const a = attrs(row);
    const amount = rawAmount(a.amount_raw);
    const time = timestamp(a.block_timestamp);
    const slot = number(a.block_number);
    if (typeof id !== 'string' || !id || seen.has(id) || a.token_address !== mint || number(a.decimals) !== decimals
      || amount === null || amount <= 0n || time === null || time < from || time > cutoff
      || slot === null || !Number.isSafeInteger(slot) || slot <= 0 || typeof a.tx_hash !== 'string' || !a.tx_hash) return null;
    seen.add(id);
    if (a.from_address === holder.wallet && a.to_address === holder.wallet) continue;
    const delta = a.direction === 'in' && a.to_address === holder.wallet ? amount
      : a.direction === 'out' && a.from_address === holder.wallet ? -amount : null;
    if (delta === null) return null;
    transfers.push({ slot, time, signature: a.tx_hash, delta });
  }
  return { transfers, expected };
}

// An exact indexed duration requires reconciliation from a verified trading start.
export function currentHolding(page: PageResult, holder: Holder, mint: string, decimals: number,
  launch: number, cutoff: number): Holding | null {
  if (page.termination !== 'last_page') return null;
  const evidence = holdingTransfers(page, holder, mint, decimals, launch, cutoff);
  if (!evidence) return null;
  const { transfers, expected } = evidence;
  transfers.sort((a, b) => a.slot - b.slot);
  const inbound = new Map<string, bigint>();
  const outbound = new Map<string, bigint>();
  let balance = 0n, began = 0;
  for (const [index, item] of transfers.entries()) {
    const prior = transfers[index - 1];
    if (prior && (item.time < prior.time || (item.slot === prior.slot
      && (item.time !== prior.time || (item.delta > 0n) !== (prior.delta > 0n))))) return null;
    if (balance === 0n) {
      began = item.time;
      inbound.clear();
      outbound.clear();
    }
    balance += item.delta;
    if (balance < 0n) return null;
    const side = item.delta > 0n ? inbound : outbound;
    side.set(item.signature, (side.get(item.signature) ?? 0n) + (item.delta > 0n ? item.delta : -item.delta));
  }
  return balance === expected && began > 0 ? { seconds: cutoff - began, inbound, outbound } : null;
}

// Work backward from the ranked balance through a complete range or a newest-first
// indexed suffix. Stop at a possible exit, including ambiguous same-slot order.
export function minimumHolding(page: PageResult, holder: Holder, mint: string, decimals: number,
  from: number, cutoff: number): number | null {
  if (!page.pages || (page.termination !== 'last_page' && page.termination !== 'page_cap')) return null;
  const evidence = holdingTransfers(page, holder, mint, decimals, from, cutoff);
  if (!evidence) return null;
  const { transfers, expected } = evidence;
  const complete = page.termination === 'last_page';
  if (complete) transfers.sort((a, b) => b.slot - a.slot);
  let balance = expected;
  let oldest = complete ? from : cutoff;
  let continuityEnd: number | null = null;
  for (let index = 0; index < transfers.length;) {
    const first = transfers[index];
    const previous = transfers[index - 1];
    if (previous && (first.slot >= previous.slot || first.time > previous.time)) return null;
    let incoming = 0n, outgoing = 0n;
    do {
      const transfer = transfers[index++];
      if (transfer.time !== first.time) return null;
      if (transfer.delta > 0n) incoming += transfer.delta;
      else outgoing -= transfer.delta;
    } while (transfers[index]?.slot === first.slot);
    oldest = first.time;
    // The final slot of a capped page can straddle the cursor and is never reconstructed.
    if (!complete && index === transfers.length) break;
    const before = balance + outgoing - incoming;
    if (before < 0n) return null;
    if (continuityEnd === null && balance <= incoming) continuityEnd = first.time;
    balance = before;
  }
  const boundary = continuityEnd ?? (complete ? from : oldest);
  return boundary < cutoff ? cutoff - boundary : null;
}

function decimalRaw(value: unknown, decimals: number) {
  if (typeof value !== 'string' || !/^\d{1,20}(?:\.\d{1,255})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  if (fraction.slice(decimals).replace(/0/g, '')) return null;
  return rawAmount((whole + fraction.slice(0, decimals).padEnd(decimals, '0')).replace(/^0+(?=\d)/, ''));
}

export function verifiedPnl(holder: Holder, holding: Holding, rows: unknown[], mint: string, decimals: number) {
  const pnl = number(holder.provider?.unrealized_pnl_usd);
  const value = number(holder.provider?.value);
  const percent = number(holder.provider?.unrealized_pnl_percentage);
  if (pnl === null || value === null || value < 0 || value - pnl <= 0) return null;
  if (percent !== null && Math.abs(percent - 100 * pnl / (value - pnl)) > Math.max(0.1, Math.abs(percent) * 0.01)) return null;
  const buys = new Map<string, bigint>(), sells = new Map<string, bigint>();
  const seen = new Set<string>();
  for (const row of rows) {
    const a = attrs(row), { id } = fields(row);
    if (typeof id !== 'string' || seen.has(id) || typeof a.tx_hash !== 'string'
      || a.tx_from_address !== holder.wallet) return null;
    seen.add(id);
    for (const [expected, accumulated, key, amount] of [
      [holding.inbound, buys, a.to_token_address, a.to_token_amount],
      [holding.outbound, sells, a.from_token_address, a.from_token_amount],
    ] as const) {
      if (key !== mint || !expected.has(a.tx_hash)) continue;
      const raw = decimalRaw(amount, decimals);
      if (raw === null || raw <= 0n) return null;
      accumulated.set(a.tx_hash, (accumulated.get(a.tx_hash) ?? 0n) + raw);
    }
  }
  if ([...holding.inbound].some(([signature, amount]) => buys.get(signature) !== amount)
    || [...holding.outbound].some(([signature, amount]) => sells.get(signature) !== amount)) return null;
  return { usd: pnl, percent };
}

type Pnl = { usd: number; percent: number | null };
const near = (observed: number, expected: number, fraction: number, absolute = 0.01) =>
  Math.abs(observed - expected) <= Math.max(absolute, Math.abs(expected) * fraction);

// An estimate uses provider PnL and its own reported return or position cost.
// The lifetime buy average is only a plausibility check on that implied cost.
export function estimatedPnl(holder: Holder, marketPrice: number | null): Pnl | null {
  const row = holder.provider;
  const price = purchasePrice(holder);
  const value = number(row?.value), usd = number(row?.unrealized_pnl_usd);
  const percent = number(row?.unrealized_pnl_percentage);
  const cost = number(row?.cost_basis_usd);
  if (price === null || marketPrice === null || !holder.amount || value === null || value <= 0 || usd === null
    || !near(value, holder.amount * marketPrice, 0.05) || (percent === null && cost === null)) return null;
  const implied = value - usd;
  if (implied <= 0 || !near(implied, holder.amount * price, 0.10)
    || (cost !== null && (cost <= 0 || !near(implied, cost, 0.01)))
    || (percent !== null && (percent <= -100 || !near(percent, 100 * usd / implied, 0.01, 0.1)))) return null;
  return { usd, percent: percent ?? 100 * usd / implied };
}

export function verifiedPositionPnl(holder: Holder, holding: Holding, rows: unknown[], mint: string, decimals: number, marketPrice: number | null): Pnl | null {
  // With no sells in this continuous position, all matched buys still contribute to its cost.
  if (holding.outbound.size || !verifiedPnl(holder, holding, rows, mint, decimals)) return null;
  const value = number(holder.provider?.value)!;
  if (marketPrice === null || !near(value, holder.amount * marketPrice, 0.05)) return null;
  const buys = rows.map(attrs).filter((row) => row.to_token_address === mint && holding.inbound.has(String(row.tx_hash)));
  const costs = buys.map((row) => row.is_anomalous === true ? null : number(row.volume_in_usd));
  if (!costs.length || costs.some((cost) => cost === null || cost <= 0)) return null;
  const cost = costs.reduce<number>((sum, price) => sum + price!, 0);
  const usd = value - cost;
  if (!near(number(holder.provider?.unrealized_pnl_usd)!, usd, 0.02, 0.10)) return null;
  return { usd, percent: 100 * usd / cost };
}

export function purchasePrice(holder: Holder) {
  const price = number(holder.provider?.average_buy_price_usd);
  const count = number(holder.provider?.total_buy_count);
  return price !== null && price > 0 && count !== null && Number.isSafeInteger(count) && count > 0 ? price : null;
}

export function rankedPrice(holders: Holder[]) {
  const marks = holders.flatMap(({ provider, amount }) => {
    const value = number(provider?.value);
    return value !== null && value >= 1 && amount > 0 ? [value / amount] : [];
  });
  const center = statistics(marks)?.median;
  if (!center || marks.filter((price) => near(price, center, 0.05, 0)).length < Math.max(3, marks.length * 0.75)) return null;
  return center;
}

type HolderVerdict = VolumeVerdict | 'quiet' | 'accumulating';

export function assessHolderTrades(page: PageResult, mint: string, holders: Set<string>, from: number, to: number,
  cached = false) {
  const verdicts = new Map<string, HolderVerdict>();
  if (page.termination !== 'last_page') return verdicts;
  const { all, trades, conflictingIds } = normalizeTrades(page, mint, from, to);
  if (conflictingIds.size || all.some((trade) => !trade.id || trade.timestamp === null || trade.timestamp < from
    || trade.timestamp > to || !trade.direction || trade.usd === null || !trade.wallet
    || !trade.signature || !trade.pool || (!cached && !holders.has(trade.wallet)))) return verdicts;
  const observed: VolumeTrade[] = trades.flatMap((trade) => trade.usd! >= 10 && holders.has(trade.wallet!)
    ? [{ id: trade.id!, time: trade.timestamp!, wallet: trade.wallet!, signature: trade.signature, side: trade.direction!,
      pool: trade.pool, usd: trade.usd!, tokens: trade.direction === 'buy' ? trade.toAmount : trade.fromAmount }] : []);
  for (const wallet of holders) verdicts.set(wallet, 'quiet');
  for (const [wallet, result] of assessVolumeMakers(observed, [{ minUsd: 10, spans: [[from, to]] }]).results) {
    verdicts.set(wallet, result.verdict);
  }
  const directions = new Map<string, { buy: number; sell: number; signatures: Set<string> }>();
  for (const trade of observed) {
    const movement = directions.get(trade.wallet) ?? { buy: 0, sell: 0, signatures: new Set<string>() };
    movement[trade.side] += trade.usd;
    if (trade.side === 'buy') movement.signatures.add(trade.signature!);
    directions.set(trade.wallet, movement);
  }
  for (const [wallet, movement] of directions) {
    const verdict = verdicts.get(wallet);
    if ((verdict === 'quiet' || verdict === 'insufficient' || verdict === 'clear') && movement.signatures.size >= 2
      && movement.buy >= 100 && movement.buy >= 4 * movement.sell) verdicts.set(wallet, 'accumulating');
  }
  return verdicts;
}

export function holderDecision(holder: Holder, verdict: HolderVerdict | undefined,
  profile: Pick<WalletProfile, 'qualified' | 'conclusive'> | undefined, observedDuration = 0, matchedPurchase = false) {
  if (verdict === 'volume_maker') return 'volumeMakers';
  if (!verdict || verdict === 'uncertain') return 'insufficient';
  if (verdict === 'clear' && profile?.qualified) return 'organic';
  if (verdict === 'accumulating') return 'organic'; // Two attributed directional buys are already positive purchase evidence.
  const buys = number(holder.provider?.total_buy_count);
  const sells = number(holder.provider?.total_sell_count);
  const sustained = observedDuration >= 7 * day || (observedDuration >= 2 * day
    && buys !== null && buys > 0 && buys <= 12 && Number.isSafeInteger(buys)
    && sells !== null && Number.isSafeInteger(sells) && sells >= 0 && sells <= buys);
  if ((purchasePrice(holder) !== null && sustained) || (observedDuration >= 2 * day && matchedPurchase)) return 'organic';
  return verdict === 'clear' && profile?.conclusive ? 'others' : 'insufficient';
}

export function holderBehavior(holders: Holder[], verdicts: ReadonlyMap<string, HolderVerdict>,
  profiles: ReadonlyMap<string, Pick<WalletProfile, 'qualified' | 'conclusive'>>,
  continuity: ReadonlyMap<string, number> = new Map(), acquisitions: ReadonlySet<string> = new Set()) {
  const counts = { organic: 0, volumeMakers: 0, others: 0, insufficient: 0 };
  let organicAmount = 0, sampledAmount = 0;
  for (const holder of holders) {
    const { wallet, amount } = holder;
    const decision = holderDecision(holder, verdicts.get(wallet), profiles.get(wallet), continuity.get(wallet), acquisitions.has(wallet));
    counts[decision]++;
    sampledAmount += amount;
    if (decision === 'organic') organicAmount += amount;
  }
  return { ...counts, organicShare: sampledAmount > 0 && counts.insufficient === 0 ? organicAmount / sampledAmount : null };
}

// A token-level USD cap marked as verified implies circulating supply at its paired price.
export function circulatingSupply(cap: unknown, price: unknown, total: number | null) {
  const capUsd = number(cap), priceUsd = number(price);
  if (capUsd === null || capUsd <= 0 || priceUsd === null || priceUsd <= 0 || total === null || total <= 0) return null;
  const implied = capUsd / priceUsd;
  return implied > 0 && implied <= total * 1.005 ? Math.min(implied, total) : null;
}

export function verifiedCirculatingSupply(body: unknown, mint: string, total: number, implied: number) {
  const data = fields(body), platforms = fields(data.platforms);
  const reported = number(fields(data.market_data).circulating_supply);
  if (data.asset_platform_id !== 'solana' || platforms.solana !== mint
    || Object.entries(platforms).some(([platform, contract]) => platform !== 'solana' && contract)
    || reported === null || reported <= 0 || reported > total * 1.005
    || Math.abs(reported / implied - 1) > 0.02) return null;
  return Math.min(reported, total);
}

export function matchedPositionPurchase(transfers: PageResult, trades: PageResult, holder: Holder, mint: string,
  decimals: number, from: number, cutoff: number, seconds: number) {
  if (seconds < 2 * day || !['last_page', 'page_cap'].includes(trades.termination)) return false;
  const validated = holdingTransfers(transfers, holder, mint, decimals, from, cutoff);
  if (!validated) return false;
  const start = cutoff - seconds;
  const inbound = new Map<string, bigint>();
  for (const { delta, time, signature } of validated.transfers) {
    if (time >= start && delta > 0n) inbound.set(signature, (inbound.get(signature) ?? 0n) + delta);
  }
  const seen = new Set<string>();
  const purchases = new Map<string, { amount: bigint; usd: number }>();
  for (const row of trades.rows) {
    const { id } = fields(row);
    const a = attrs(row);
    const time = timestamp(a.block_timestamp);
    if (typeof id !== 'string' || !id || seen.has(id) || time === null || time < from || time > cutoff
      || a.tx_from_address !== holder.wallet || typeof a.tx_hash !== 'string') return false;
    seen.add(id);
    if (time < start || a.to_token_address !== mint || a.is_anomalous === true || !inbound.has(a.tx_hash)) continue;
    const amount = decimalRaw(a.to_token_amount, decimals), usd = number(a.volume_in_usd);
    if (amount === null || amount <= 0n || usd === null || usd <= 0) return false;
    const previous = purchases.get(a.tx_hash);
    purchases.set(a.tx_hash, { amount: amount + (previous?.amount ?? 0n), usd: usd + (previous?.usd ?? 0) });
  }
  return [...purchases].some(([signature, { amount, usd }]) => usd >= 100 && amount === inbound.get(signature));
}

type HolderEvidence = {
  historicalSupply?: { amount: number; denominator: 'circulating' | 'fixed_total' };
  currentCirculation?: number | null;
  investigated?: number;
  acquisitions?: ReadonlySet<string>;
  continuity?: ReadonlyMap<string, number>;
  minimumDurations?: number[];
  estimatedPnls?: Pnl[];
};

export function holderMetrics(universe: Universe, mint: string, portfolios: ReadonlyMap<string, Portfolio>,
  verdicts: ReadonlyMap<string, HolderVerdict>, profiles: ReadonlyMap<string, Pick<WalletProfile, 'qualified' | 'conclusive'>>,
  durations: number[], launch: number | null, verifiedPnls: Pnl[], evidence: HolderEvidence = {},
) {
  const { holders, capturedAt, candidates, excluded, unresolved, authorities, supply } = universe;
  const { historicalSupply, currentCirculation, investigated, acquisitions, continuity, minimumDurations = [], estimatedPnls = [] } = evidence;
  const prices = holders.flatMap((holder) => {
    const price = purchasePrice(holder);
    return price === null ? [] : [price];
  });
  const priceStats = statistics(prices);
  const historical = historicalSupply && historicalSupply.amount > 0 ? historicalSupply : undefined;
  const valueAt = (denominator: number | null | undefined) => denominator && denominator > 0 && Number.isFinite(denominator)
    && prices.every((price) => Number.isFinite(price * denominator))
    ? statistics(prices.map((price) => price * denominator)) : null;
  const entry = valueAt(historical?.amount ?? supply);
  const capHistory = historical?.denominator === 'circulating';
  const entryCap = valueAt(capHistory ? historical.amount : currentCirculation);
  const held = holders.reduce((sum, holder) => sum + holder.amount, 0);
  const tokenAge = launch === null ? null : Math.floor(Date.parse(capturedAt) / 1000) - launch;
  const durationStats = (values: number[]) => {
    const result = statistics(values);
    return result && { ...result, ageShare: tokenAge && tokenAge > 0 && result.mean <= tokenAge ? result.mean / tokenAge : null };
  };
  const pnl = [...verifiedPnls, ...estimatedPnls];
  const pnlStats = (values: Pnl[]) => {
    const returns = statistics(values.flatMap(({ percent }) => percent === null ? [] : [percent]));
    return { count: values.length, usd: values.reduce((sum, result) => sum + result.usd, 0),
      profitable: values.filter(({ usd }) => usd > 0).length, medianReturn: returns?.median ?? null, returnCount: returns?.count ?? 0 };
  };
  return { status: 'ready' as const, methodology: holderMethodology, mint, capturedAt, count: holders.length, candidates, excluded, unresolved, authorities,
    rankThrough: holders.length ? Math.max(...holders.map(({ rank }) => rank)) : 0,
    ...portfolioMetrics(mint, portfolios), behavior: holderBehavior(holders, verdicts, profiles, continuity, acquisitions),
    ...(investigated !== undefined && { investigated }),
    ...(entryCap && { entryMarketCap: { ...entryCap, basis: capHistory ? 'mcap' as const : 'estimated_mcap' as const } }),
    concentration: supply && held > 0 && held <= supply ? { share: held / supply, denominator: 'total' as const } : null,
    entry: priceStats && { ...priceStats, basis: 'price' as const },
    entryValuation: entry && { ...entry, basis: historical?.denominator === 'circulating' ? 'mcap' as const
      : historical?.denominator === 'fixed_total' ? 'fdv' as const : 'estimated_fdv' as const },
    conviction: durationStats(durations), minimumConviction: durationStats(minimumDurations),
    pnl: pnl.length ? { ...pnlStats(pnl), verified: pnlStats(verifiedPnls), estimated: pnlStats(estimatedPnls) } : null };
}

export type HolderMetrics = ReturnType<typeof holderMetrics>;
type LegacyHolderMetrics = Omit<HolderMetrics, 'methodology' | 'entry' | 'entryValuation' | 'minimumConviction' | 'pnl' | 'allocation'> & {
  methodology?: undefined;
  entry: (NonNullable<HolderMetrics['entry']> & { basis: 'price' }) |
    (NonNullable<HolderMetrics['entryValuation']> & { basis: 'mcap' | 'fdv' }) | null;
  entryValuation?: undefined;
  minimumConviction?: undefined;
  pnl: (Omit<NonNullable<HolderMetrics['pnl']>, 'verified' | 'estimated'> & { verified?: undefined; estimated?: undefined }) | null;
  allocation: Omit<HolderMetrics['allocation'], 'omitted' | 'partial'> & { omitted?: undefined; partial?: undefined };
};
export type HolderUnavailableReason = 'holders_not_indexed_yet' | 'empty_ranked_response' | 'invalid_ranked_response'
  | 'no_verified_eligible_holders' | 'budget_exhausted' | 'temporary_provider_failure';
export type HolderResponse = { status: 'loading' } | { status: 'unavailable'; reason?: HolderUnavailableReason; retryAfter?: string } | ((HolderMetrics | LegacyHolderMetrics) & { working?: boolean; stale?: boolean });
