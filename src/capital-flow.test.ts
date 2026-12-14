import { describe, expect, it, vi } from 'vitest';
import { createFlowEngine, explainCohorts, type CohortFlows } from '../supabase/functions/_shared/capital-flow.ts';
import { earlyBuyers } from '../supabase/functions/_shared/cohorts.ts';
import { iso } from '../supabase/functions/_shared/trades.ts';

const mint = 'A'.repeat(32);
const quote = 'B'.repeat(32);
const buyer = 'C'.repeat(32);
const seller = 'D'.repeat(32);
const pool = 'E'.repeat(32);
const unknownOwner = 'F'.repeat(32);
const other = 'G'.repeat(32);
const now = Date.parse('2026-12-04T12:00:00Z') / 1_000;
const signature = 'H'.repeat(88);

function swap(id: string | null, time: number, wallet: string | null, buy: boolean, usd: number | null, otherMint = quote) {
  return { id, attributes: { block_timestamp: iso(time), tx_hash: signature, tx_from_address: wallet, pool_address: pool,
    kind: buy ? 'sell' : 'buy', from_token_address: buy ? otherMint : mint, to_token_address: buy ? mint : otherMint, volume_in_usd: usd } };
}

const page = (data: unknown[], cursor: string | null = null) => Response.json({ data, meta: { next_cursor: cursor } });
// Five UTC days across 16 days, all within the 30-day request.
const history = Array.from({ length: 50 }, (_, index) =>
  swap('history-' + index, now - (17 - (index % 5) * 4) * 86_400, buyer, true, 1));
const tracked = (handler: (url: URL) => Response | Promise<Response>) =>
  vi.fn<typeof fetch>((input) => Promise.resolve(handler(new URL(String(input)))));
const make = (request: typeof fetch, limits: Parameters<typeof createFlowEngine>[0]['limits'] = {}) =>
  createFlowEngine({ apiKey: 'fixture', minUsd: 0, now: () => now, request, limits: { requestSpacingMs: 0, ...limits } });

describe('capital flow engine', () => {
  it('normalizes mint-relative sides, deduplicates IDs, retains multi-swaps and isolates excluded records', async () => {
    const first = swap('a', now - 900, buyer, true, 20);
    const invalid = swap('ambiguous', now, buyer, true, 50, mint);
    const data = [first, first, swap('b', now, buyer, false, 4), swap('c', now, null, true, 5),
      swap('d', now, buyer, true, null), swap(null, now, buyer, true, 300), invalid, swap('out', now - 901, seller, false, 6)];
    const result = await make(tracked((url) => url.pathname.endsWith('trades/range') ? page(data) : Response.json({ data: null })),
      { walletLimit: 0 }).analyze({ mint });
    expect(result.window).toBe('15M');
    expect(result.totals).toMatchObject({ buyUsd: 25, sellUsd: 4, netUsd: 21, uniqueBuyers: 1, uniqueSellers: 1, measurableTrades: 3 });
    expect(result.coverage).toMatchObject({ trades: 'partial', duplicateRows: 1, excludedIdentityOrTime: 1, missingUsd: 1, outsideWindow: 1,
      excludedDirectionUsd: 50, unattributedBuyUsd: 5, classifiedBuyShare: 0, classifiedSellShare: 0 });
    expect(result.cohorts.others_unknown).toMatchObject({ buyUsd: 25, sellUsd: 4 });
    expect(result.topWallets[0].netUsd).toBe(16);
    expect(result.evidence.earlyBuyers.status).toBe('unavailable');
    expect(result.evidence.whales.status).toBe('unavailable');
  });

  it('uses primary priority, keeps secondary labels and requires verified whale ownership', async () => {
    const rows = [swap('one', now - 600, buyer, true, 70), swap('two', now - 10, buyer, false, 100),
      swap('three', now - 10, seller, false, 14), swap('four', now - 10, pool, false, 2),
      swap('five', now - 10, unknownOwner, false, 4), swap('six', now - 10, other, true, 10)];
    const holders = [buyer, seller, pool, unknownOwner].map((address, index) => ({ address, rank: index + 1 }));
    const request = tracked((url) => {
      if (url.pathname.endsWith('trades/range')) return page(rows);
      if (url.pathname.endsWith('top_holders')) return Response.json({ data: { attributes: { holders, last_updated_at: iso(now - 10) } } });
      return page(url.pathname.includes(buyer) || url.pathname.includes(other) ? history : []);
    });
    const result = await make(request).analyze({ mint, evidence: { verifiedTradingStart: now - 600,
      verifiedIndividualOwners: new Set([buyer, seller, pool]) } });
    expect(result.wallets.find((w) => w.wallet === buyer)).toMatchObject({ primary: 'early_buyers', secondary: ['whales', 'experienced'] });
    expect(result.wallets.find((w) => w.wallet === seller)?.primary).toBe('whales');
    expect(result.wallets.find((w) => w.wallet === other)?.primary).toBe('experienced');
    expect(result.wallets.find((w) => w.wallet === pool)?.primary).toBe('others_unknown');
    expect(result.wallets.find((w) => w.wallet === unknownOwner)?.primary).toBe('others_unknown');
    expect(result.totals).toMatchObject({ buyUsd: 80, sellUsd: 120, netUsd: -40 });
    for (const side of ['buyUsd', 'sellUsd', 'netUsd'] as const) {
      expect(Object.values(result.cohorts).reduce((sum, cohort) => sum + cohort[side], 0)).toBe(result.totals[side]);
    }
    expect(result.insight).toBe('Early buyers account for 83% of observed sell volume.');
  });

  it('reports capped pagination as partial and requests only the default window', async () => {
    const request = tracked((url) => url.pathname.endsWith('trades/range') ? page([swap('one', now, null, true, 10)], 'more') : page([]));
    const result = await make(request, { tradePages: 1 }).analyze({ mint });
    expect(result.coverage).toMatchObject({ trades: 'partial', termination: 'page_cap' });
    expect(request).toHaveBeenCalledTimes(1);
    const url = new URL(String(request.mock.calls[0][0]));
    expect(url.searchParams.get('from')).toBe(String(now - 900));
    expect(url.searchParams.get('to')).toBe(String(now));
  });

  it('prioritizes gross volume, enforces wallet and target limits, and caps parallel workers', async () => {
    const rows = [swap('one', now, buyer, true, 10), swap('two', now, seller, true, 50),
      swap('three', now, seller, false, 49), swap('four', now, other, false, 98), swap('five', now, unknownOwner, true, 11)];
    const order: string[] = [];
    let active = 0;
    let peak = 0;
    const request = tracked(async (url) => {
      if (url.pathname.endsWith('trades/range')) return page(rows);
      if (url.pathname.endsWith('top_holders')) return page([]);
      order.push(url.pathname.split('/').at(-2)!);
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      return page([]);
    });
    const result = await make(request, { walletLimit: 3, targetRequests: 4, concurrency: 2 }).analyze({ mint });
    expect(order).toEqual([seller, other]);
    expect(result.api.attempted).toBe(4);
    expect(peak).toBe(2);
    expect(result.coverage.classifiedBuyShare).toBe(0);
  });

  it('counts pagination against the hard request cap before each dispatch', async () => {
    let cursor = 0;
    const request = tracked(() => page([], String(++cursor)));
    const result = await make(request, { hardRequests: 2 }).analyze({ mint, window: '24H' });
    expect(result.api).toMatchObject({ attempted: 2, stop: 'attempt_budget_exhausted' });
    expect(result.coverage).toMatchObject({ trades: 'partial', pages: 2 });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('shares the concurrency limit across analyses on one engine', async () => {
    let active = 0;
    let peak = 0;
    const request = tracked(async () => {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      return page([]);
    });
    const engine = make(request, { concurrency: 2 });
    await Promise.all([engine.analyze({ mint }), engine.analyze({ mint: quote }), engine.analyze({ mint: pool })]);
    expect(request).toHaveBeenCalledTimes(3);
    expect(peak).toBe(2);
  });

  it('reuses complete larger snapshots and wallet profiles for covered windows', async () => {
    const request = tracked((url) => {
      if (url.pathname.endsWith('trades/range')) return page([swap('old', now - 301, buyer, true, 50), swap('now', now, buyer, true, 5)]);
      if (url.pathname.endsWith('top_holders')) return page([]);
      return page(history);
    });
    const engine = make(request);
    await engine.analyze({ mint });
    const result = await engine.analyze({ mint, window: '5M' });
    expect(result.coverage).toMatchObject({ trades: 'complete_indexed', cached: true, classifiedBuyShare: 1 });
    expect(result.totals.buyUsd).toBe(5);
    expect(result.evidence.experienced.cacheHits).toBe(1);
    expect(result.api.attempted).toBe(1);
  });

  it('does not reuse partial snapshots or resurrect an identity conflicted outside a cached subwindow', async () => {
    const request = tracked((url) => url.pathname.endsWith('trades/range')
      ? page([swap('conflict', now - 700, buyer, true, 50), swap('conflict', now, buyer, true, 5)], url.searchParams.get('from') === String(now - 300) ? 'next' : null)
      : page([]));
    const engine = make(request, { tradePages: 1 });
    await engine.analyze({ mint, window: '5M' });
    expect((await engine.analyze({ mint, window: '5M' })).coverage.cached).toBe(false);
    await engine.analyze({ mint, window: '15M' });
    const smaller = await engine.analyze({ mint, window: '5M' });
    expect(smaller.coverage).toMatchObject({ cached: true, conflictingIds: 1 });
    expect(smaller.totals.measurableTrades).toBe(0);
  });

  it('reuses bounded inconclusive evidence at the same cutoff without treating it as conclusive', async () => {
    const request = tracked((url) => {
      if (url.pathname.endsWith('trades/range')) return page([swap('one', now, buyer, true, 5)]);
      if (url.pathname.endsWith('top_holders')) return page([]);
      return page([history[0]], 'more');
    });
    const engine = make(request, { walletPages: 1 });
    await engine.analyze({ mint });
    const repeated = await engine.analyze({ mint, window: '5M' });
    expect(repeated.api.attempted).toBe(1);
    expect(repeated.evidence.experienced).toMatchObject({ status: 'unavailable', cacheHits: 1, conclusive: 0, qualifying: 0 });
  });
});

describe('cohort evidence and explanations', () => {
  it('selects the first 30 distinct buyers from newest-first indexed rows', () => {
    const start = now - 600;
    const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZ';
    const wallets = Array.from({ length: 32 }, (_, index) => 'W'.repeat(31) + alphabet[index]);
    const launch = swap('launch', start, wallets[0], true, 1);
    const rows = [launch, launch, swap('repeat-buyer', start + 1, wallets[0], true, 1),
      swap('sell', start + 1, seller, false, 1),
      ...wallets.slice(1).map((wallet, index) => swap(`buy-${index}`, start + index + 2, wallet, true, 1))];
    const snapshot = { mint, from: start, to: start + 300, expiresAt: now + 60,
      page: { rows: rows.reverse(), pages: 1, termination: 'last_page' as const } };

    expect(earlyBuyers(snapshot, mint, start, now)).toMatchObject({ status: 'available', wallets: new Set(wallets.slice(0, 30)) });
  });

  it('keeps a smaller set across pools when the independently anchored window is complete', () => {
    const created = now - 620;
    const start = now - 600;
    const migratedBuy = swap('destination-buy', start + 299, other, true, 1);
    migratedBuy.attributes.pool_address = unknownOwner;
    const rows = [migratedBuy, swap('boundary-buy', start + 300, seller, true, 1), swap('launch', start, buyer, true, 1)];
    const snapshot = { mint, from: created, to: start + 300, expiresAt: now + 60,
      page: { rows, pages: 2, termination: 'last_page' as const } };

    expect(earlyBuyers(snapshot, mint, start, now)).toMatchObject({ status: 'available', wallets: new Set([buyer, other]) });
    expect(earlyBuyers(snapshot, mint, created, now)).toMatchObject({ status: 'unavailable', reason: 'launch_trades_unverified' });
    expect(earlyBuyers(snapshot, mint, undefined, now)).toMatchObject({ status: 'unavailable', reason: 'launch_unverified' });
    expect(earlyBuyers({ ...snapshot, page: { ...snapshot.page, termination: 'page_cap' } }, mint, start, now))
      .toMatchObject({ status: 'unavailable', wallets: new Set(), reason: 'launch_history_uncovered' });
  });

  it('respects the first-five-minute boundary and withholds ambiguous cutoff ties', () => {
    const start = now - 600;
    const wallets = Array.from({ length: 32 }, (_, index) => String(++index).replace(/0/g, 'A').repeat(16).padEnd(35, 'B'));
    const rows = wallets.map((wallet, index) => swap('row-' + index, start + (index === 31 ? 300 : Math.min(index, 29)), wallet, true, 1));
    const snapshot = { mint, from: start, to: now, expiresAt: now + 60,
      page: { rows, pages: 1, termination: 'last_page' as const } };
    expect(earlyBuyers(snapshot, mint, start, now)).toMatchObject({ status: 'partial', wallets: new Set(wallets.slice(0, 29)) });
    expect(earlyBuyers(snapshot, mint, start, start + 299).status).toBe('unavailable');
  });

  it('requires 70% side coverage and 50% dominance independently', () => {
    const f = (sellUsd: number) => ({ sellUsd, buyUsd: 0, netUsd: -sellUsd, buyTrades: 0, sellTrades: 0 });
    const totals = { buyUsd: 0, sellUsd: 100 };
    const groups: CohortFlows = { early_buyers: f(0), whales: f(50), volume_makers: f(0), experienced: f(19), fresh: f(0), others_unknown: f(31) };
    expect(explainCohorts(totals, groups)).toBe('Wallet classification coverage is insufficient for a reliable conclusion.');
    groups.experienced = f(20);
    groups.others_unknown = f(30);
    expect(explainCohorts(totals, groups)).toBe('Whales account for 50% of observed sell volume.');
    groups.whales = f(49);
    groups.experienced = f(21);
    expect(explainCohorts(totals, groups)).toBe('Observed selling is spread across wallet groups.');
  });
});
