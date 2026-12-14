import { attrs, paginate, type Get } from './coingecko.ts';
import { network } from './discovery.ts';
import { holderSnapshot } from './inspect.ts';
import { iso, normalizeTrades, timestamp } from './trades.ts';
import type { TradeSnapshot } from './flow-cache.ts';

/**
 * Primary groups in precedence order. `experienced` keeps its stored id: since TASK-047 (wallet model 2) it is Organic,
 * Frequent Trader qualification without Volume Maker or uncertain turnover evidence; before, it was Frequent Traders.
 */
export const cohorts = ['early_buyers', 'whales', 'volume_makers', 'experienced', 'fresh', 'others_unknown'] as const;
export type Cohort = typeof cohorts[number];
export type EvidenceStatus = 'available' | 'partial' | 'unavailable';
export type VerifiedEarlyBuyers = { tradingStart: number; wallets: readonly string[]; windowSeconds?: number };
/** V1: first 30 distinct buyers within five minutes. V2: every distinct buyer within ten minutes. */
export const earlyWindow = { 1: { seconds: 300, cap: 30 }, 2: { seconds: 600, cap: Infinity } } as const;
export type EarlyMethod = keyof typeof earlyWindow;

export interface CohortEvidence {
  /** Independently confirmed first trading time in Unix seconds. Pool creation alone is insufficient. */
  verifiedTradingStart?: number;
  /** Independently confirmed individual owner addresses. Provider labels alone are insufficient. */
  verifiedIndividualOwners?: ReadonlySet<string>;
  /** Independently resolved same-mint token account authorities for the holder snapshot. */
  holderAuthorities?: ReadonlyMap<string, string>;
  poolOrProgramAccounts?: ReadonlySet<string>;
}

export function earlyBuyers(snapshot: TradeSnapshot | undefined, mint: string, start: number | undefined, to: number,
  positions?: ReadonlyMap<string, { slot: number; transaction: number }>, indexedThrough?: number, method: EarlyMethod = 1) {
  const wallets = new Set<string>();
  const { seconds, cap } = earlyWindow[method];
  let status: EvidenceStatus = 'unavailable';
  if (start === undefined || !Number.isFinite(start)) return { status, wallets, reason: 'launch_unverified' };
  if (start + seconds > to) return { status, wallets, reason: 'launch_window_open' };
  // Membership is never derived from a USD-filtered dataset: a skipped small buy would change who the first buyers are.
  if (snapshot?.minUsd) return { status, wallets, reason: 'launch_history_filtered' };
  const end = indexedThrough ?? start + seconds;
  if (!snapshot || end <= start || end > start + seconds || snapshot.from > start || snapshot.to < end
    || (end < start + seconds && (method !== 1 || !positions || snapshot.from !== start)) || snapshot.page.termination !== 'last_page') {
    return { status, wallets, reason: 'launch_history_uncovered' };
  }
  const { all, trades, conflictingIds } = normalizeTrades(snapshot.page, mint, start, end);
  // An unplaceable row or an ambiguous buy could change the order of the first 30 buyers.
  if (all.some((trade) => trade.timestamp === null || (trade.timestamp >= start && trade.timestamp < end
    && (!trade.direction || !trade.id || conflictingIds.has(trade.id) || (trade.direction === 'buy' && !trade.wallet))))
    || !trades.some((trade) => trade.timestamp === start)) return { status, wallets, reason: 'launch_trades_unverified' };
  type Ordered = { time: number; slot: number; transaction: number };
  const order = (a: Ordered, b: Ordered) => a.slot - b.slot || a.time - b.time || a.transaction - b.transaction;
  const ordered = trades.filter((trade) => trade.direction === 'buy' && trade.timestamp! < end)
    .map((trade) => ({ wallet: trade.wallet!, time: trade.timestamp!, slot: 0, transaction: 0, ...positions?.get(trade.id!) }))
    .sort((a, b) => order(a, b) || (a.wallet < b.wallet ? -1 : a.wallet > b.wallet ? 1 : 0));
  const seen = new Set<string>();
  const distinct = ordered.filter(({ wallet }) => {
    if (seen.has(wallet)) return false;
    seen.add(wallet);
    return true;
  });
  if (end < start + seconds && distinct.length < cap) return { status, wallets, reason: 'launch_history_uncovered' };
  status = 'available';
  if (distinct.length > cap && order(distinct[cap - 1], distinct[cap]) === 0) {
    for (const trade of distinct) if (order(trade, distinct[cap - 1]) < 0) wallets.add(trade.wallet);
    status = 'partial';
  } else {
    for (const { wallet } of distinct.slice(0, cap)) wallets.add(wallet);
  }
  return { status, wallets, reason: status === 'partial' ? 'cutoff_tie' : 'verified',
    cutoffSlot: status === 'partial' ? distinct[cap - 1].slot : undefined };
}

export async function whaleEvidence(get: Get, mint: string, exclusions: Set<string>, asOf: number, now: number,
  maxAge: number, verifiedOwners?: ReadonlySet<string>, holderAuthorities?: ReadonlyMap<string, string>) {
  const path = network + '/tokens/' + mint + '/top_holders';
  const snapshot = holderSnapshot(await get('holders', path, { holders: 30 }), [...exclusions]);
  const updatedAt = timestamp(snapshot.lastUpdatedAt);
  // The endpoint is a current snapshot and cannot supply holdings for a historical replay.
  const current = updatedAt !== null && updatedAt <= asOf && now - updatedAt <= maxAge;
  const wallets = new Set<string>();
  let unresolved = 0;
  let excluded = 0;
  if (current) {
    const ranks = new Set<number>();
    for (const row of snapshot.rows) {
      if (row.rank === null || !Number.isInteger(row.rank) || row.rank < 1 || row.rank > 30) continue;
      ranks.add(row.rank);
      const authority = row.address ? holderAuthorities?.get(row.address) ?? row.address : null;
      if (row.matchesKnownPool || (authority && exclusions.has(authority)) || /\b(?:lp|pool|program)\b/i.test(row.label ?? '')) { excluded++; continue; }
      if (authority && verifiedOwners?.has(authority)) wallets.add(authority);
      else unresolved++;
    }
    unresolved += 30 - ranks.size;
  }
  const status: EvidenceStatus = !current ? 'unavailable' : !unresolved ? 'available' : wallets.size ? 'partial' : 'unavailable';
  const reason = snapshot.state === 'unavailable' ? 'holder_data_unavailable' : snapshot.state === 'empty' ? 'holder_snapshot_empty'
    : !current ? 'holder_snapshot_outside_cutoff' : unresolved ? 'individual_ownership_unresolved' : 'verified';
  return { status, wallets, reason, excluded, returned: snapshot.received, snapshot: snapshot.state, updatedAt: iso(updatedAt), unresolved: current ? unresolved : null };
}

export const walletLookback = 30 * 86_400;

const day = 86_400;
const datedOffsets = [18, 24, 9, 4];
export const maxDatedProbes = datedOffsets.length;

function assessHistory(rows: unknown[], from: number, to: number) {
  const { trades, all, conflictingIds } = normalizeTrades({ rows, pages: 0, termination: 'last_page' }, '', from, to);
  let earliest = Infinity;
  let latest = -Infinity;
  const days = new Set<number>();
  for (const trade of trades) {
    earliest = Math.min(earliest, trade.timestamp!);
    latest = Math.max(latest, trade.timestamp!);
    days.add(Math.floor(trade.timestamp! / day));
  }
  const shortfalls = [
    ...(trades.length < 50 ? ['swap_count'] : []),
    ...(latest - earliest < 14 * day ? ['day_span'] : []),
    ...(days.size < 5 ? ['active_days'] : []),
  ];
  return { qualified: !shortfalls.length, earliest: Number.isFinite(earliest) ? earliest : null, shortfalls,
    valid: !conflictingIds.size && all.every((trade) => trade.id && trade.timestamp !== null && trade.timestamp >= from && trade.timestamp <= to) };
}

export type WalletReason = 'qualified_recent' | 'qualified_dated' | 'below_threshold' | 'newest_pages_capped'
  | 'dated_samples_insufficient' | 'wallet_history_unavailable' | 'wallet_history_invalid';

export async function walletHistory(get: Get, wallet: string, to: number, pages: number, datedProbes = 0) {
  const from = to - walletLookback;
  const path = network + '/wallets/' + wallet + '/trades';
  const page = await paginate(get, 'wallet_trades', path, { from, to }, pages);
  const baseline = assessHistory(page.rows, from, to);
  let evidence = baseline;
  let datedPages = 0;
  let datedIncomplete = false;
  if (!baseline.qualified && page.termination === 'page_cap' && datedProbes > 0) {
    const rows = [...page.rows];
    const midnight = Math.floor(to / day) * day;
    for (const offset of datedOffsets.slice(0, datedProbes)) {
      const dayStart = midnight - offset * day;
      const dayEnd = dayStart + day - 1;
      const sample = await paginate(get, 'wallet_trades_dated', path, { from: dayStart, to: dayEnd }, 1);
      datedPages += sample.pages;
      if (!sample.pages) { datedIncomplete = true; break; }
      for (const row of sample.rows) {
        const time = timestamp(attrs(row).block_timestamp);
        if (time !== null && time >= dayStart && time <= dayEnd) rows.push(row);
      }
      evidence = assessHistory(rows, from, to);
      if (evidence.qualified) break;
    }
  }
  const complete = page.termination === 'last_page' && baseline.valid;
  const conclusive = evidence.qualified || complete;
  const reason: WalletReason = baseline.qualified ? 'qualified_recent' : evidence.qualified ? 'qualified_dated'
    : complete ? 'below_threshold' : page.termination === 'request_failed' || datedIncomplete ? 'wallet_history_unavailable'
    : page.termination !== 'page_cap' ? 'wallet_history_invalid'
    : datedPages ? 'dated_samples_insufficient' : 'newest_pages_capped';
  return { qualified: evidence.qualified, baselineQualified: baseline.qualified, conclusive,
    cacheable: conclusive || (page.termination === 'page_cap' && !datedIncomplete),
    earliest: evidence.earliest, reason, shortfalls: evidence.shortfalls, datedPages };
}
