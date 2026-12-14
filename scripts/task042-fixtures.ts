// Offline provider fixtures for TASK-042: a token-wide `/trades/range` feed served newest-first, 300 rows a page.
import { iso } from '../supabase/functions/_shared/trades.ts';

export const mint = 'Punch1111111111111111111111111111pump';
const quote = 'So11111111111111111111111111111111111111112';
export const pool = 'Poo1111111111111111111111111111111111111111';
const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export const wallet = (index: number) => {
  let text = '';
  for (let value = index + 1; value > 0; value = Math.floor(value / 58)) text = alphabet[value % 58] + text;
  return 'W' + text.padStart(40, '1');
};

/** Swaps in descending time order, produced on demand so dense days do not need to be materialized. */
export type Feed = { length: number; time(index: number): number; usd(index: number): number; buy(index: number): boolean;
  wallet(index: number): number; tx(index: number): number };

export function row(feed: Feed, index: number) {
  const buy = feed.buy(index);
  // Two swaps can share one transaction; their stable ids stay distinct.
  const signature = ('T' + feed.tx(index).toString(36)).padEnd(88, '1').replace(/[0OIl]/g, '1');
  return { id: 'swap-' + index, attributes: {
    block_timestamp: iso(feed.time(index)), tx_hash: signature, tx_from_address: wallet(feed.wallet(index)), pool_address: pool,
    kind: buy ? 'buy' : 'sell', from_token_address: buy ? quote : mint, to_token_address: buy ? mint : quote,
    from_token_amount: '1', to_token_amount: '1', volume_in_usd: String(feed.usd(index)) } };
}

/** First index with time <= t (times are descending). */
function lowerIndex(feed: Feed, t: number) {
  let lo = 0, hi = feed.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (feed.time(mid) > t) lo = mid + 1; else hi = mid; }
  return lo;
}

export function volume(feed: Feed, from: number, to: number) {
  let usd = 0, swaps = 0;
  for (let index = lowerIndex(feed, to); index < feed.length && feed.time(index) >= from; index++) { usd += feed.usd(index); swaps++; }
  return { usd, swaps };
}

/** Dense Punch-like activity: one swap every 0.3s (200/min), like the 2,794–3,058 swaps per 15M seen in production. */
export const dense = (cutoff: number): Feed => ({
  length: 288_000 + 600, time: (index) => cutoff - Math.floor(index * 0.3), usd: (index) => 20 + (index * 7919) % 180,
  buy: (index) => (index * 31) % 100 < 53, wallet: (index) => (index * 104_729) % 4_000, tx: (index) => Math.floor(index / 2),
});

export function explicit(times: number[]): Feed {
  const sorted = [...times].sort((a, b) => b - a);
  return { length: sorted.length, time: (index) => sorted[index], usd: (index) => 10 + (index % 13) * 5,
    buy: (index) => index % 3 !== 0, wallet: (index) => index % 37, tx: (index) => index };
}

/** A quiet token: 420 swaps spread over 24 hours. */
export const quiet = (cutoff: number) => explicit(Array.from({ length: 420 }, (_, index) => cutoff - 5 - index * 205));

/** Intermittent: three dense bursts (one swap per second for 20 minutes) and near-silence between them. */
export const intermittent = (cutoff: number) => explicit([
  ...[2, 9, 17].flatMap((hoursAgo) => Array.from({ length: 1_200 }, (_, index) => cutoff - hoursAgo * 3_600 - index)),
  ...Array.from({ length: 40 }, (_, index) => cutoff - 1_800 - index * 2_000),
]);

export type Fault = (url: URL, call: number) => Response | null;

/** A provider double that answers token ranges from `feed`, wallet history with empty pages, and counts calls. */
export function provider(feed: Feed, options: { fault?: Fault; delayMs?: number } = {}) {
  let calls = 0;
  const ranges: { from: number; to: number; cursor: number }[] = [];
  const request: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const call = ++calls;
    if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    const failed = options.fault?.(url, call);
    if (failed) return failed;
    if (!url.pathname.endsWith('/tokens/' + mint + '/trades/range')) return Response.json({ data: [], meta: { next_cursor: null } });
    const from = Number(url.searchParams.get('from'));
    const to = Number(url.searchParams.get('to'));
    const cursor = Number(url.searchParams.get('cursor') ?? 0);
    ranges.push({ from, to, cursor });
    const start = lowerIndex(feed, to) + cursor;
    const data = [];
    for (let index = start; index < feed.length && data.length < 300 && feed.time(index) >= from; index++) data.push(row(feed, index));
    const more = start + data.length < feed.length && feed.time(start + data.length) >= from;
    return Response.json({ data, meta: { next_cursor: more ? String(cursor + data.length) : null } });
  };
  return { request, ranges, calls: () => calls };
}
