import { attrs, fields, number, text, type PageResult } from './coingecko.ts';

export const windows = { '5M': 300, '15M': 900, '1H': 3_600, '4H': 14_400, '6H': 21_600, '24H': 86_400 };
// Swap timestamps repeat per second across rows and passes; a bounded memo avoids re-parsing them.
const parsedTimes = new Map<string, number | null>();
export const timestamp = (value: unknown) => {
  if (typeof value !== 'string') return null;
  let known = parsedTimes.get(value);
  if (known === undefined) {
    const date = Date.parse(value);
    known = Number.isFinite(date) ? date / 1_000 : null;
    if (parsedTimes.size >= 200_000) parsedTimes.clear();
    parsedTimes.set(value, known);
  }
  return known;
};
export function iso(value: number | null) {
  const date = new Date(value === null ? NaN : value * 1_000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}
export const address = (value: unknown) =>
  typeof value === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value) ? value : null;

export function parseTrade(row: unknown, mint: string, sourcePool?: string) {
  const data = attrs(row);
  const from = address(data.from_token_address);
  const to = address(data.to_token_address);
  const direction: 'buy' | 'sell' | null = from !== null && to !== null && from !== to
    ? to === mint ? 'buy' : from === mint ? 'sell' : null
    : null;
  const usd = number(data.volume_in_usd);
  return {
    id: text(fields(row).id),
    signature: typeof data.tx_hash === 'string' && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(data.tx_hash) ? data.tx_hash : null,
    timestamp: timestamp(data.block_timestamp),
    wallet: address(data.tx_from_address),
    pool: address(data.pool_address) ?? sourcePool ?? null,
    dex: text(data.pool_dex),
    from,
    to,
    fromAmount: number(data.from_token_amount),
    toAmount: number(data.to_token_amount),
    usd: usd !== null && usd >= 0 ? usd : null,
    direction,
    reportedKind: text(data.kind),
  };
}

type Trade = ReturnType<typeof parseTrade>;

export function swapFingerprint(trade: Trade) {
  const identity = [trade.signature, trade.pool, trade.timestamp, trade.from, trade.to, trade.fromAmount, trade.toAmount];
  return identity.includes(null) ? null : JSON.stringify(identity);
}

export function normalizeTrades(page: PageResult, mint: string, from: number, to: number, sourcePool?: string, cachedSubset = false) {
  const parsed = page.rows.map((row) => parseTrade(row, mint, sourcePool));
  const inWindow = (trade: Trade) => trade.timestamp !== null && trade.timestamp >= from && trade.timestamp <= to;
  const byId = new Map<string, Trade>();
  const conflictingIds = new Set<string>();
  let duplicateRows = 0;
  for (const trade of parsed) {
    if (!trade.id) continue;
    const existing = byId.get(trade.id);
    if (!existing) byId.set(trade.id, trade);
    else if (JSON.stringify(existing) !== JSON.stringify(trade)) conflictingIds.add(trade.id);
    else if (!cachedSubset || inWindow(trade)) duplicateRows++;
  }

  const all = cachedSubset ? parsed.filter((trade) => trade.timestamp === null || inWindow(trade)) : parsed;
  const trades = [...byId.values()].filter((trade) => !conflictingIds.has(trade.id!) && inWindow(trade));
  return { all, trades, conflictingIds, duplicateRows };
}

export function summarizeTrades(page: PageResult, mint: string, from: number, to: number, sourcePool?: string) {
  const { all, trades, conflictingIds, duplicateRows } = normalizeTrades(page, mint, from, to, sourcePool);
  const times = all.flatMap((trade) => trade.timestamp === null ? [] : [trade.timestamp]).sort((a, b) => a - b);
  const walletNet = new Map<string, number>();
  let buyUsd = 0;
  let sellUsd = 0;
  let unknownBuyUsd = 0;
  let unknownSellUsd = 0;
  let excludedUsd = 0;
  for (const trade of trades) {
    if (trade.usd === null) continue;
    if (!trade.direction) { excludedUsd += trade.usd; continue; }
    if (trade.direction === 'buy') buyUsd += trade.usd;
    else sellUsd += trade.usd;
    if (!trade.wallet) {
      if (trade.direction === 'buy') unknownBuyUsd += trade.usd;
      else unknownSellUsd += trade.usd;
      continue;
    }
    const net = trade.direction === 'buy' ? trade.usd : -trade.usd;
    walletNet.set(trade.wallet, (walletNet.get(trade.wallet) ?? 0) + net);
  }

  const known = trades.flatMap((trade) => trade.wallet ? [trade.wallet] : []);
  const earliest = times[0] ?? null;
  const latest = times.at(-1) ?? null;
  const missingFields = Object.fromEntries(
    (['id', 'signature', 'timestamp', 'wallet', 'pool', 'direction', 'usd', 'reportedKind'] as const)
      .map((key) => [key, all.filter((trade) => trade[key] === null).length]),
  );
  return {
    trades,
    summary: {
      requested: { from: iso(from), to: iso(to) },
      observed: { earliest: iso(earliest), latest: iso(latest), seconds: latest !== null && earliest !== null ? latest - earliest : null },
      secondsFromWindowStart: earliest === null ? null : earliest - from,
      secondsFromWindowEnd: latest === null ? null : to - latest,
      pages: page.pages,
      termination: page.termination,
      rawTradeCount: all.length,
      tradeCount: trades.length,
      uniqueWalletCount: new Set(known).size,
      duplicateRows,
      conflictingIds: conflictingIds.size,
      outOfBounds: times.filter((time) => time < from || time > to).length,
      missingFields,
      reportedKindDisagreements: all.filter((trade) => trade.direction && trade.reportedKind && trade.direction !== trade.reportedKind).length,
      estimatedHistoryCredits: page.termination === 'last_page'
        ? { exact: page.pages } : { lowerBound: page.termination === 'page_cap' ? page.pages + 1 : page.pages },
      buyUsd,
      sellUsd,
      netUsd: buyUsd - sellUsd,
      unknownBuyUsd,
      unknownSellUsd,
      excludedUsd,
      topWallets: [...walletNet].sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]) || a[0].localeCompare(b[0]))
        .slice(0, 5).map(([wallet, netUsd]) => ({ wallet, netUsd })),
      samples: trades.slice(0, 3).map(({ id, signature, timestamp, direction, reportedKind, wallet, pool, usd }) =>
        ({ id, signature, time: iso(timestamp), direction, reportedKind, wallet, pool, usd })),
    },
  };
}
