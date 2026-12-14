import { describe, expect, it, vi } from 'vitest';
import { feedHandler } from '../supabase/functions/feed/service.ts';
import { scannerDatabase } from '../supabase/functions/_shared/scanner-db.ts';
import {
  composition, confirmedEvents, defaults, discoverAll, marketRows, recordSightings, refreshAddresses, rotateWatch, shortlist, watchMetrics,
} from '../supabase/functions/scanner/market.ts';
import { scannerHandler, scannerSettings } from '../supabase/functions/scanner/service.ts';

const mint = 'A'.repeat(32);
const pool = 'B'.repeat(32);
const destination = 'C'.repeat(32);
const sol = 'So11111111111111111111111111111111111111112';
const end = 1_800_000_000;
const now = end + 15;
const time = (seconds: number) => new Date(seconds * 1000).toISOString();

function poolBody(base = mint, quote = sol, address = pool, extra = {}) {
  return { data: [{
    attributes: { address, reserve_in_usd: '6000', pool_created_at: time(end - 3600),
      price_change_percentage: { m5: 15, m15: 24 }, volume_usd: { m5: 1000, m15: 1400, h1: 2200 },
      transactions: { m5: { buys: 10, sells: 10 }, m15: { buys: 20, sells: 12 } }, ...extra },
    relationships: {
      base_token: { data: { id: 'solana_' + base } }, quote_token: { data: { id: 'solana_' + quote } }, dex: { data: { id: 'pump-fun' } },
    },
  }], included: [{ id: 'solana_' + mint, attributes: { name: 'Test Token', symbol: 'TEST', image_url: 'https://example.test/token.png' } }] };
}
function candles(change = 0, current = 30, previous = 10) {
  return Array.from({ length: 30 }, (_, index) => {
    const at = end - (30 - index) * 60;
    const close = index === 29 ? 100 + change : 100;
    return [at, 100, Math.max(100, close), Math.min(100, close), close, index >= 25 ? current : previous];
  });
}
const chart = (rows: number[][]) => ({ data: { attributes: { ohlcv_list: rows } } });

describe('scanner detection', () => {
  it('uses mint-oriented closed USD candles to detect pumps and dumps', () => {
    const row = marketRows(poolBody(), now)[0];
    expect(confirmedEvents(row, chart(candles(10, 10)), end, now, defaults)[0]).toMatchObject({
      window: '5M', change: 10, direction: 'pumping', price: true, volumeAnomaly: false,
    });
    const quote = marketRows(poolBody(sol, mint, pool, { price_change_percentage: {}, volume_usd: {} }), now)[0];
    expect(shortlist([quote], [], now, defaults)).toHaveLength(1);
    expect(quote).toMatchObject({ mint, pool: { orientation: 'quote', symbol: 'TEST' } });
    expect(confirmedEvents(quote, chart(candles(-20, 10)), end, now, defaults)).toEqual(expect.arrayContaining([
      expect.objectContaining({ window: '15M', change: -20, direction: 'dumping', price: true }),
    ]));
  });

  it('compares adjacent closed windows, rejects invented baselines and ignores open bars', () => {
    const row = marketRows(poolBody(), now)[0];
    const withOpen = [...candles(), [end, 100, 200, 100, 200, 1e9]];
    expect(confirmedEvents(row, chart(withOpen), end, now, defaults)[0]).toMatchObject({
      window: '5M', volume: 150, baseline: 50, multiple: 3, price: false, direction: 'neutral', volumeAnomaly: true,
    });
    const missing = candles().filter(([at]) => at !== end - 6 * 60);
    expect(confirmedEvents(row, chart(missing), end, now, defaults)).toEqual([]);
    expect(confirmedEvents(row, chart(candles(0, 30, 0)), end, now, defaults)).toEqual([]);
    expect(confirmedEvents(row, chart(candles().slice(0, -1)), end, now, defaults)).toEqual([]);
    expect(confirmedEvents(row, chart([...candles(), [end - 60, 100, 100, 100, 100, 800]]), end, now, defaults)).toEqual([]);
  });

  it('excludes stale, missing, inactive and below-liquidity data', () => {
    expect(marketRows(undefined, now)).toEqual([]);
    const stale = marketRows(poolBody(), now - 91);
    const illiquid = marketRows(poolBody(mint, sol, pool, { reserve_in_usd: '4999' }), now);
    const inactive = marketRows(poolBody(mint, sol, pool, { transactions: {} }), now);
    expect(shortlist([...stale, ...illiquid, ...inactive], [], now, defaults)).toEqual([]);
    expect(confirmedEvents(stale[0], chart(candles()), end, now, defaults)).toEqual([]);
    expect(marketRows(poolBody(sol, 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'), now)).toEqual([]);
  });

  it('reads every discovery source once per hourly pass and observes new qualifications without refreshing low-liquidity pools', async () => {
    const fetch = vi.fn(async () => undefined);
    const pages = await discoverAll(fetch);
    expect(pages.map(({ source, page }) => [source, page])).toEqual([
      ['megafilter', 1], ['trending', 1], ['new', 1], ['curve', 1],
    ]);
    expect(fetch).toHaveBeenCalledTimes(4);
    const low = marketRows(poolBody(mint, sol, pool, { reserve_in_usd: 4_999 }), now);
    expect(refreshAddresses(low)).toEqual([]);
    expect(rotateWatch([], low, [], now)).toEqual([]);
    const later = now + 960;
    const active = marketRows(poolBody(mint, sol, pool, { reserve_in_usd: 5_000 }), later);
    const sightings = recordSightings(recordSightings([], low, now), active, later);
    expect(later - sightings[0].firstSeen).toBe(960);
    const watch = rotateWatch([], active, [], later);
    expect(watch).toHaveLength(1);
    expect(watchMetrics([], watch, sightings, later)).toEqual({
      admission: { eligible: 1, admitted: 1, latencySeconds: [960], qualifyingLatencySeconds: [0] },
      refreshAgeSeconds: { median: 0, oldest: 0 },
    });
    expect(refreshAddresses(watch, active)).toEqual([]);
    // An inactive entry survives one hourly observation plus 15 minutes of grace.
    const inactive = marketRows(poolBody(mint, sol, pool, { transactions: {} }), later + 4500);
    expect(rotateWatch(watch, [], inactive, later + 4500)).toHaveLength(1);
    expect(rotateWatch(watch, [], inactive, later + 4501)).toEqual([]);
    expect(rotateWatch(watch, low.map((row) => ({ ...row, pool: { ...row.pool, observedAt: later } })), [], later)).toEqual([]);
  });

  it('keeps bounded graduation evidence if the curve drops below admission before the destination arrives', () => {
    const closed = marketRows(poolBody(mint, sol, pool, { reserve_in_usd: 500, launchpad_details: {
      completed: true, completed_at: time(now), migrated_destination_pool_address: destination,
    } }), now);
    const pending = recordSightings([], closed, now);
    expect(rotateWatch([], closed, [], now, defaults, pending)).toEqual([]);
    expect(refreshAddresses([], [], defaults, pending, now + 120)).toEqual([destination]);
    const attempted = recordSightings(pending, [], now + 120, [], [destination]);
    expect(refreshAddresses([], [], defaults, attempted, now + 240)).toEqual([]);
    expect(refreshAddresses([], [], defaults, attempted, now + 5401)).toEqual([]);
    const reversed = marketRows(poolBody(sol, mint, destination), now + 480);
    expect(rotateWatch([], [], reversed, now + 480, defaults, attempted)[0].pool).toMatchObject({
      address: destination, curvePool: pool, orientation: 'quote', launchpad: { name: 'Pump.fun' },
    });
  });

  it('caps active selection at 100 and ranks by eligible recent activity', () => {
    const template = marketRows(poolBody(), now)[0];
    const watch = Array.from({ length: 110 }, (_, index) => ({
      ...template, mint: 'token-' + index, pool: { ...template.pool, address: 'pool-' + index,
        liquidityUsd: index === 109 ? 1_000_000 : 6_000 },
    }));
    const active = rotateWatch([], watch, [], now);
    expect(active).toHaveLength(100);
    expect(active[0].mint).toBe('token-109');
  });

  it('refreshes every active pool over two saturated ticks with eight graduation probes per tick', () => {
    const template = marketRows(poolBody(), now)[0];
    let watch = Array.from({ length: 100 }, (_, index) => ({
      ...template, mint: 'token-' + index, pool: { ...template.pool, address: 'pool-' + index },
    }));
    const activeAddresses = new Set(watch.map(({ pool }) => pool.address));
    for (const [index, tick] of [now + 120, now + 240].entries()) {
      const candidates = Array.from({ length: 8 }, (_, probe) => ({
        ...template, mint: 'curve-' + probe,
        pool: { ...template.pool, address: 'curve-pool-' + probe, liquidityUsd: 100,
          launch: { ...template.pool.launch, destination: 'destination-' + probe } },
      }));
      const batch = new Set(refreshAddresses(watch, candidates, defaults, [], tick));
      expect(batch.size).toBe(100);
      expect([...batch].filter((address) => activeAddresses.has(address))).toHaveLength(92);
      const refreshed = watch.filter(({ pool }) => batch.has(pool.address))
        .map((row) => ({ ...row, pool: { ...row.pool, observedAt: tick } }));
      const overdue = watch.filter(({ pool }) => pool.observedAt < tick - 120);
      if (index > 0) expect(overdue.every(({ pool }) => batch.has(pool.address))).toBe(true);
      watch = rotateWatch(watch, [], refreshed, tick);
      expect(watch).toHaveLength(100);
      expect(watchMetrics([], watch, [], tick).refreshAgeSeconds).toEqual({ median: 0, oldest: 120 });
    }
  });

  it('attributes valuation to the selected mint and only carries evidenced launchpad identity', () => {
    const base = marketRows(poolBody(mint, sol, pool, { market_cap_usd: '735000', fdv_usd: '1000000' }), now)[0];
    expect(base.pool.valuation).toEqual({ kind: 'market_cap', usd: 735000 });
    expect(base.pool.launchpad).toBeNull();
    const quote = poolBody(sol, mint, pool, { market_cap_usd: 9000, launchpad_details: { completed: true } });
    expect(marketRows(quote, now)[0].pool).toMatchObject({ valuation: null, launchpad: null });
    Object.assign(quote.included[0].attributes, { market_cap_usd: '0', fdv_usd: '24000' });
    expect(marketRows(quote, now)[0].pool.valuation).toEqual({ kind: 'fdv', usd: 24000 });
  });

  it('keeps one market per mint and follows verified migration through a reversed pair', () => {
    const pre = marketRows(poolBody(mint, sol, pool, { launchpad_details: { completed: false, graduation_percentage: 95 } }), now - 2);
    expect(composition(pre, now).pre_graduation).toBe(1);
    const graduated = marketRows(poolBody(mint, sol, pool, { launchpad_details: {
      completed: true, completed_at: time(end), migrated_destination_pool_address: destination,
    } }), now);
    const otherPool = marketRows(poolBody(mint, sol, 'D'.repeat(32), { reserve_in_usd: '60000' }), now);
    expect(refreshAddresses(rotateWatch(pre, graduated, [], now))).toEqual([destination, pool]);
    const next = marketRows(poolBody(sol, mint, destination), now);
    const watch = rotateWatch(pre, graduated, [...otherPool, ...next], now);
    expect(watch).toHaveLength(1);
    expect(watch[0].pool).toMatchObject({ address: destination, orientation: 'quote', curvePool: pool, launchpad: { name: 'Pump.fun' } });
    expect(composition(watch, now).recent_graduation).toBe(1);
    expect(rotateWatch(watch, [], [], now + 4 * 3600 + 1)).toEqual([]);
  });
});

describe('scanner and feed HTTP', () => {
  const config = { url: 'https://db.test', secret: 'test-secret' };
  const url = 'https://functions.test/scanner';
  const secret = 'ab'.repeat(32);
  const settings = scannerSettings((name) => name === 'WTFSCAN_SCANNER_TOKEN' ? secret : undefined);

  it('rejects anonymous and incorrect tokens before making database or provider calls', async () => {
    const fetcher = vi.fn();
    const db = scannerDatabase(config, fetcher);
    const handler = scannerHandler(settings, db, fetcher);
    for (const headers of [{}, { 'x-wtfscan-scanner-token': 'aa'.repeat(32) }]) {
      expect((await handler(new Request(url, { method: 'POST', headers: headers as HeadersInit }))).status).toBe(401);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('publishes a detected anomaly before the asynchronous Early Buyers enqueue settles', async () => {
    const mint = 'MVRKdwkfjCxTvhfo6fXMgpQdn7U1AdbVy84G1Fvpump';
    const pool = '2LGBJYybRm6WzedQ9Yn5qLLrUxtXMdMpypycFCGK7JpP';
    const current = Math.floor(Date.now() / 1000);
    let lastClosed = 0;
    const saved = vi.fn();
    const snapshot = vi.fn();
    const tasks: Promise<unknown>[] = [];
    const held = Promise.withResolvers<Response>();
    const enqueued = vi.fn();
    const flow = vi.fn(async (input: URL | RequestInfo) => {
      const parsed = new URL(String(input));
      if (parsed.pathname.includes('ohlcv')) {
        expect(parsed.searchParams.get('token')).toBe(mint);
        lastClosed = Number(parsed.searchParams.get('before_timestamp')) + 1;
        expect(lastClosed % 60).toBe(0);
        return Response.json(chart(candles(16, 10).map(([at, ...rest]) => [at - end + lastClosed, ...rest])));
      }
      if (parsed.pathname.endsWith('/trades/range')) {
        const cutoff = Number(parsed.searchParams.get('to'));
        expect(cutoff).toBe(lastClosed);
        return Response.json({
          data: Array.from({ length: 6 }, (_, index) => ({
            id: 'swap-' + index,
            attributes: { from_token_address: sol, to_token_address: mint, block_timestamp: time(cutoff - 15 - index),
              tx_from_address: 'D'.repeat(32), volume_in_usd: 100 },
          })),
          meta: { next_cursor: 'same-opaque-cursor' },
        });
      }
      return Response.json(poolBody(mint, sol, pool, { pool_created_at: time(current - 3600) }));
    });
    const db = scannerDatabase(config, async (input, init) => {
      const path = new URL(String(input)).pathname.split('/').at(-1);
      switch (path) {
        case 'm3_claim': return Response.json({ status: 'claimed', lease: 'lease', cutoff: current, rotation: 0 });
        case 'scanner_state': case 'scanner_watch': case 'm3_recent': case 'analysis_jobs': return Response.json([]);
        case 'm5c_save_watch': case 'm3_finish': return Response.json(true);
        case 'm3_reserve': return Response.json('ok');
        case 'm3_publish': saved(JSON.parse(String(init?.body))); return Response.json(1);
        case 'm8_publish_event_snapshot': snapshot(JSON.parse(String(init?.body))); return Response.json('snapshot');
        case 'm5d1b_enqueue':
          expect(saved).toHaveBeenCalledOnce();
          enqueued(JSON.parse(String(init?.body)));
          return held.promise;
        default: return new Response(null, { status: 500 });
      }
    });
    const response = await scannerHandler({ ...settings, key: 'synthetic-key', automaticEarlyBuyers: true }, db, flow, (task) => tasks.push(task))(
      new Request(url, { method: 'POST', headers: { 'x-wtfscan-scanner-token': secret } }));
    expect(response.status).toBe(200);
    expect(enqueued).toHaveBeenCalledWith(expect.objectContaining({ p_on_demand: false,
      p_items: [expect.objectContaining({ mint, curve_hint: pool })] }));
    held.resolve(new Response(null, { status: 503 }));
    await Promise.all(tasks);
    expect(await response.json()).toMatchObject({ status: 'complete', attempts: 7, attemptsByKind: { market: 4, confirmation: 1, analysis: 2 }, watchSize: 1,
      admission: { eligible: 1, admitted: 1, latencySeconds: [0], qualifyingLatencySeconds: [0] }, eventId: 1 });
    expect(saved).toHaveBeenCalledWith(expect.objectContaining({ p_event: expect.objectContaining({
      direction: 'pumping',
      analysis: expect.objectContaining({ status: 'partial', coverage: 'partial',
        insight: 'One wallet accounts for 100% of observed buy volume. Trade coverage is partial.' }),
    }) }));
    // The event snapshot reuses this run's swap sample and confirmation candles: no extra requests (attempts stay 7),
    // and no wallet classifications.
    expect(snapshot).toHaveBeenCalledOnce();
    const { p_lease, p_event, p_initial, p_metadata } = snapshot.mock.calls[0][0];
    expect([p_lease, p_event]).toEqual(['lease', 1]);
    expect(p_initial.result.totals.measurableTrades).toBeGreaterThan(0);
    expect(p_initial.chart).toMatchObject({ scope: 'single_pool', pool, intervalSeconds: 60 });
    expect(p_initial.chart.candles.length).toBeGreaterThan(0);
    expect(p_initial.chart.candles.every(([at]: number[]) => at < lastClosed)).toBe(true);
    expect(p_initial.timeline.all.length).toBeGreaterThan(0);
    expect(p_initial).not.toHaveProperty('enrichment');
    expect(p_metadata.data).toMatchObject({ pool });
  });

  it('serves a filtered page and keeps its cursor tied to that filter', async () => {
    const fetcher = vi.fn(async () => Response.json({ high: 30, rows: [
      { hour: 491000, score: 20, id: 29, event: { direction: 'pumping', analysis: { status: 'unavailable', insight: null } } },
      { hour: 490999, score: 90, id: 30, event: { direction: 'pumping' } },
    ] }));
    const handler = feedHandler(scannerDatabase(config, fetcher));
    const response = await handler(new Request('https://edge.test/feed?filter=Pumping&limit=1'));
    expect(await response.json()).toMatchObject({ filter: 'pumping', nextCursor: 'pumping.30.491000.20.29', freshness: 'last_24_hours',
      events: [{ id: 29, analysis: { status: 'unavailable', insight: null } }] });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect((await handler(new Request('https://edge.test/feed?filter=Dumping&cursor=pumping.30.491000.20.29'))).status).toBe(400);
    expect((await handler(new Request('https://edge.test/feed?filter=Pumping&cursor=pumping.30.20.29'))).status).toBe(400);
    expect((await handler(new Request('https://edge.test/feed', { method: 'POST' }))).status).toBe(405);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
