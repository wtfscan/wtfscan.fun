import { describe, expect, it } from 'vitest';
import { fetchMetadata, reportedMovement } from '../supabase/functions/analysis/market.ts';
import { valuation } from '../supabase/functions/_shared/valuation.ts';

const mint = '2V1VcRwbu9qpdfApnZ8iMwX8dTjZJK8eRy55jR5Upump';
const sol = 'So11111111111111111111111111111111111111112';
const pool = '2zMMhcVQEXDtdE6vsFS7S7D5oUodfJHE8vd1gnBouauv';
const now = Math.floor(Date.now() / 1000);
const iso = (time: number) => new Date(time * 1000).toISOString();

function providerResponse(base = mint, quote = sol, dex = 'raydium', trackedPool = pool, launch = {}) {
  return {
    data: {
      attributes: { address: mint, market_cap_usd: null, fdv_usd: '1240000', last_trade_timestamp: now - 16 },
      relationships: { top_pools: { data: [{ id: 'solana_' + pool }] } },
    },
    included: [{ id: 'solana_' + pool, attributes: {
      address: trackedPool, reserve_in_usd: 7000, pool_created_at: iso(now - 5 * 3600), last_trade_timestamp: now - 16,
      market_cap_usd: '777000', price_change_percentage: { m5: '-4.13', m15: '-5.41', h1: '-1.87', h6: '400', h24: '1508.61' },
      launchpad_details: launch,
    }, relationships: {
      base_token: { data: { id: 'solana_' + base } }, quote_token: { data: { id: 'solana_' + quote } },
      dex: { data: { id: dex } },
    } }],
  };
}

describe('CoinGecko market provenance', () => {
  it('prefers positive verified market cap and explicitly falls back to valid FDV', () => {
    expect(valuation({ market_cap_usd: '735000', fdv_usd: 1240000 })).toEqual({ kind: 'market_cap', usd: 735000 });
    for (const value of [undefined, null, '', '0', 0, -1, NaN, Infinity, '1e999', true]) {
      expect(valuation({ market_cap_usd: value, fdv_usd: '1240000' })).toEqual({ kind: 'fdv', usd: 1240000 });
      expect(valuation({ market_cap_usd: value, fdv_usd: value })).toBeNull();
    }
  });

  it('reads token valuation and distinguishes pool creation and launchpad evidence', async () => {
    const base = await fetchMetadata(async () => providerResponse(), mint);
    expect(base?.data).toMatchObject({
      pool, valuation: { kind: 'fdv', usd: 1240000 }, liquidityUsd: 7000, poolCreatedAt: iso(now - 5 * 3600), launchpad: null,
    });
    expect(base?.data).not.toHaveProperty('tokenCreatedAt');
    const venueOnly = await fetchMetadata(async () => providerResponse(mint, sol, 'pump-fun'), mint);
    expect(venueOnly?.data.launchpad).toBeNull();
    const verified = await fetchMetadata(async () => providerResponse(mint, sol, 'pump-fun', pool, { completed: false }), mint);
    expect(verified?.data.launchpad).toEqual({ name: 'Pump.fun', source: 'coingecko_launch_curve' });
    const reversed = await fetchMetadata(async () => providerResponse(sol, mint, 'pump-fun', pool, { completed: true }), mint);
    expect(reversed?.data).toMatchObject({ pool, rolling: null, launchpad: null, valuation: { kind: 'fdv', usd: 1240000 } });
    const mismatched = await fetchMetadata(async () => providerResponse(mint, sol, 'raydium', sol), mint);
    expect(mismatched?.data).toMatchObject({ rolling: null, pool: null, poolCreatedAt: null, liquidityUsd: null });
  });

  it('accepts only compatible rolling values anchored to the immutable cutoff', async () => {
    const { data } = (await fetchMetadata(async () => providerResponse(), mint))!;
    const rolling = { ...data.rolling!, observedAt: iso(now) };
    expect(reportedMovement(rolling, mint, pool, '24H', now)?.changePercent).toBe(1508.61);
    expect(reportedMovement(rolling, mint, pool, '15M', now)?.changePercent).toBe(-5.41);
    for (const window of ['4H', '6H'] as const) expect(reportedMovement(rolling, mint, pool, window, now)).toBeNull();
    expect(reportedMovement(rolling, sol, pool, '24H', now)).toBeNull();
    expect(reportedMovement(rolling, mint, sol, '24H', now)).toBeNull();
    expect(reportedMovement(rolling, mint, pool, '24H', now + 61)).toBeNull();
    expect(reportedMovement(rolling, mint, pool, '24H', now - 17)).toBeNull();
    expect(reportedMovement({ ...rolling, lastTradeAt: iso(now - 301) }, mint, pool, '24H', now)).toBeNull();
  });
});
