import { describe, expect, it, vi } from 'vitest';
import { activityDefaults, explainActivity, measureActivity } from '../supabase/functions/_shared/activity.ts';
import { createFlowEngine } from '../supabase/functions/_shared/capital-flow.ts';
import { earlyBuyers, walletHistory, whaleEvidence } from '../supabase/functions/_shared/cohorts.ts';
import { iso } from '../supabase/functions/_shared/trades.ts';
import type { Get } from '../supabase/functions/_shared/coingecko.ts';

const mint = 'A'.repeat(32);
const a = 'B'.repeat(32);
const b = 'C'.repeat(32);
const c = 'D'.repeat(32);
const now = Date.parse('2026-12-04T12:00:00Z') / 1_000;
const wallet = (wallet: string, buyUsd: number, sellUsd: number, buyTrades: number, sellTrades: number) =>
  ({ wallet, buyUsd, sellUsd, buyTrades, sellTrades, netUsd: buyUsd - sellUsd });
const swap = (id: string, time: number, sender: string | null, usd: number) => ({ id, attributes: {
  from_token_address: c, to_token_address: mint, tx_from_address: sender, block_timestamp: iso(time), volume_in_usd: usd,
} });

describe('observed activity', () => {
  it('ranks gross buy, gross sell and absolute net separately, with repeat counts and largest swaps', () => {
    const rows = [wallet(a, 40, 50, 3, 1), wallet(b, 35, 0, 2, 0), wallet(c, 0, 25, 0, 2)];
    const trades = [
      { id: 'one', usd: 5, side: 'buy' as const, wallet: a, time: null },
      { id: 'two', usd: 25, side: 'sell' as const, wallet: null, time: null },
    ];
    const result = measureActivity(rows, trades, { buyUsd: 100, sellUsd: 100, buyTrades: 6, sellTrades: 4 },
      { buyUsd: 25, sellUsd: 25 }, activityDefaults);
    expect(result.buy.ranked.map(({ wallet }) => wallet)).toEqual([a, b]);
    expect(result.sell.ranked.map(({ wallet }) => wallet)).toEqual([a, c]);
    expect(result.byAbsoluteNet.map(({ wallet }) => wallet)).toEqual([b, c, a]);
    expect(result.buy.repeatedWallets.map(({ wallet }) => wallet)).toEqual([a, b]);
    expect(result.sell.repeatedWallets.map(({ wallet }) => wallet)).toEqual([c]);
    expect(result.largestTrades[0]).toMatchObject({ id: 'two', wallet: null });
    expect(result.buy.concentration.map(({ share }) => share)).toEqual([0.4, 0.75, 0.75]);
    expect(result.sell.concentration.map(({ share }) => share)).toEqual([0.5, 0.75, 0.75]);
    expect(result.buy.unattributedUsd).toBe(25);
  });

  it('publishes zero denominators, minimum-sample fallback, and imbalance without extrapolating', () => {
    const zero = measureActivity([], [], { buyUsd: 0, sellUsd: 0, buyTrades: 0, sellTrades: 0 },
      { buyUsd: 0, sellUsd: 0 }, activityDefaults);
    expect(zero.imbalance).toEqual({ buyToSell: null, sellToBuy: null, netShare: null });
    expect(explainActivity(zero, activityDefaults, 'complete_indexed').kind).toBe('empty');
    const buyOnly = measureActivity([], [], { buyUsd: 100, sellUsd: 0, buyTrades: 5, sellTrades: 0 },
      { buyUsd: 100, sellUsd: 0 }, activityDefaults);
    expect(explainActivity(buyOnly, activityDefaults, 'complete_indexed').kind).toBe('one_sided');
    expect(explainActivity(buyOnly, { ...activityDefaults, minTrades: 6 }, 'complete_indexed').kind).toBe('small_sample');
    const imbalance = measureActivity([], [], { buyUsd: 320, sellUsd: 100, buyTrades: 10, sellTrades: 4 },
      { buyUsd: 320, sellUsd: 100 }, activityDefaults);
    expect(explainActivity(imbalance, activityDefaults, 'partial').text).toBe('Buy volume is 3.2x observed sell volume.');
  });

  it('returns the same immutable window with or without enrichment and keeps the partial warning', async () => {
    const rows = Array.from({ length: 5 }, (_, i) => swap(String(i), now - i, a, i + 1));
    const request = vi.fn<typeof fetch>(async (url) => String(url).includes('/trades/range')
      ? Response.json({ data: rows, meta: { next_cursor: 'more' } }) : Response.json({ data: [] }));
    const engine = createFlowEngine({ apiKey: 'fixture', minUsd: 0, request, now: () => now, limits: { tradePages: 1, requestSpacingMs: 0 } });
    const run = await engine.begin({ mint });
    expect(request).toHaveBeenCalledTimes(1);
    expect(Object.isFrozen(run.initial.coverage.requested)).toBe(true);
    expect(run.initial.insight).toBe('One wallet accounts for 100% of observed buy volume. Trade coverage is partial.');
    const [one, two] = await Promise.all([run.enrich(), run.enrich()]);
    expect(one).toBe(two);
    expect(one.coverage.requested).toBe(run.initial.coverage.requested);
    expect(one.totals).toBe(run.initial.totals);
    expect(one.insight).toBe(run.initial.insight);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('keeps a strong sell insight when cohort dominance is evidenced only on the smaller buy side', async () => {
    const sales = Array.from({ length: 5 }, (_, i) => {
      const row = swap('sell' + i, now - i, b, 20);
      row.attributes.from_token_address = mint;
      row.attributes.to_token_address = c;
      return row;
    });
    const buys = Array.from({ length: 4 }, (_, i) => swap('buy' + i, now - i, a, 1));
    const history = Array.from({ length: 50 }, (_, i) => swap('history' + i, now - (17 - 4 * (i % 5)) * 86_400, a, 1));
    const request = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      const data = url.includes('/trades/range') ? [...sales, ...buys] : url.includes('/wallets/' + a) ? history : [];
      return Response.json({ data, meta: { next_cursor: null } });
    });
    const result = await createFlowEngine({ apiKey: 'fixture', minUsd: 0, request, now: () => now,
      limits: { requestSpacingMs: 0 } }).analyze({ mint });
    expect(result.coverage).toMatchObject({ classifiedBuyShare: 1, classifiedSellShare: 0 });
    expect(result.insight).toBe('One wallet accounts for 100% of observed sell volume.');
    expect(result.insightSource).toBe('activity');
  });
});

describe('classification diagnostics', () => {
  it('recovers qualifying wallet evidence from distinct earlier slices while retaining the original thresholds', async () => {
    const day = 86_400;
    const get = vi.fn<Get>(async (_label, _path, query) => {
      const from = Number(query?.from);
      const recent = from === now - 30 * day;
      const rows = recent ? Array.from({ length: 50 }, (_, i) => swap('recent-' + i, now - i, a, 1))
        : [swap('older-' + from, from + 5, a, 1)];
      return { data: rows, meta: { next_cursor: recent ? 'has-more' : null } };
    });
    const outcome = await walletHistory(get, a, now, 1, 4);
    expect(outcome).toMatchObject({ baselineQualified: false, qualified: true, reason: 'qualified_dated', datedPages: 4 });
    expect(new Set(get.mock.calls.map(([, , query]) => query?.from)).size).toBe(5);
  });

  it('distinguishes dated coverage gaps, provider failure, and verified below-threshold observations', async () => {
    const capped = async (name: string) => name === 'wallet_trades' ? { data: [], meta: { next_cursor: 'capped' } } :
      { data: [], meta: { next_cursor: null } };
    expect(await walletHistory(capped, a, now, 1, 0)).toMatchObject({ reason: 'newest_pages_capped', conclusive: false });
    expect(await walletHistory(capped, a, now, 1, 4)).toMatchObject({ reason: 'dated_samples_insufficient', conclusive: false });
    expect(await walletHistory(async () => undefined, a, now, 2, 4)).toMatchObject({ reason: 'wallet_history_unavailable', conclusive: false });
    expect(await walletHistory(async () => ({ data: [], meta: { next_cursor: null } }), a, now, 2, 4))
      .toMatchObject({ reason: 'below_threshold', conclusive: true, shortfalls: ['swap_count', 'day_span', 'active_days'] });
    expect(earlyBuyers(undefined, mint, undefined, now).reason).toBe('launch_unverified');
    expect(earlyBuyers(undefined, mint, now - 600, now).reason).toBe('launch_history_uncovered');
  });

  it('requires independent individual evidence even for resolved holder authorities', async () => {
    const get = async () => ({ data: { attributes: { last_updated_at: iso(now), holders: [
      { rank: 1, address: a }, { rank: 2, address: b },
    ] } } });
    const authorities = new Map([[a, c], [b, mint]]);
    const exclusions = new Set([mint]);
    expect(await whaleEvidence(get, mint, exclusions, now, now, 60, new Set(), authorities))
      .toMatchObject({ reason: 'individual_ownership_unresolved', excluded: 1, wallets: new Set() });
    expect(await whaleEvidence(get, mint, exclusions, now, now, 60, new Set([c, mint]), authorities))
      .toMatchObject({ wallets: new Set([c]), excluded: 1 });
  });
});
