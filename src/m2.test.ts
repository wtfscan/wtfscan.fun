import { describe, expect, it, vi } from 'vitest';
import { createHandler, settings } from '../supabase/functions/analysis/service.ts';
import { validationHandler } from '../supabase/functions/analysis/validation.ts';
import type { Database, Job } from '../supabase/functions/analysis/database.ts';
import { selectTimeframe } from '../supabase/functions/analysis/timeframe.ts';
import { windows } from '../supabase/functions/_shared/trades.ts';
import { mintAddress } from '../supabase/functions/analysis/market.ts';

const mint = '9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump';
const pool = 'So11111111111111111111111111111111111111112';
const wallet = '2zMMhcVQEXDtdE6vsFS7S7D5oUodfJHE8vd1gnBouauv';
const config = { ...settings(() => undefined), key: 'fixture', daily: 25 };
const start = () => new Request('http://localhost/analysis?mint=' + mint, { method: 'POST' });

function fixture(window: Job['window'] = '15M', options = config, extra: Partial<Job> = {}) {
  const now = Date.now();
  let job: Job = {
    id: '12345678-1234-1234-1234-123456789abc', mint, window, cutoff: Math.floor(now / 1000),
    state: 'running', updated_at: new Date(now).toISOString(), initial_at: null,
    fresh_until: new Date(now + 60_000).toISOString(), lease_until: new Date(now + 140_000).toISOString(),
    run_count: 1, attempts: 0, issue: null, initial: null, enrichment: null, ...extra,
  };
  let claimed = false;
  const publish = vi.fn<Database['publish']>(async (_, state, snapshot, issue) => {
    job = { ...job, state, issue };
    if (state === 'initial-ready') job.initial = snapshot as Job['initial'];
    else job.enrichment = snapshot;
    return true;
  });
  const tasks: Promise<void>[] = [];
  const db: Database = {
    snapshot: vi.fn(async () => null),
    throttle: vi.fn(async () => true),
    claim: vi.fn(async () => {
      const result = { job, claimed: !claimed };
      claimed = true;
      return result;
    }),
    reserveContext: vi.fn(async () => false), cachedMovements: vi.fn(async () => []),
    validationOpen: vi.fn(async () => false), reserveValidation: vi.fn(async () => 'validation_closed'),
    reserve: vi.fn(async () => 'ok'), publish,
    claimWhales: vi.fn(async () => null), reserveWhaleRpc: vi.fn(async () => false),
    finishWhales: vi.fn(async () => false),
    enqueueEarlyBuyers: vi.fn(async () => 0),
    earlyBuyersState: vi.fn(async () => null),
    claimEarlyBuyers: vi.fn(async () => null), reserveEarlyBuyers: vi.fn(async () => 'ok'),
    finishEarlyBuyers: vi.fn(async () => true),
    publishEarlyBuyers: vi.fn(async (claimedJob, _method, _verifiedAt, state, snapshot, issue) => publish(claimedJob, state, snapshot, issue)),
    publishMarket: vi.fn(async (_, market) => { job = { ...job, market }; return true; }),
    publishPreliminary: vi.fn(async (_, snapshot) => {
      if (job.state !== 'running' || job.initial) return false;
      job = { ...job, preliminary: { run: job.run_count, snapshot: snapshot as NonNullable<Job['preliminary']>['snapshot'] } };
      return true;
    }),
    metadata: vi.fn(async () => undefined),
    putMetadata: vi.fn(async () => undefined),
    wallets: vi.fn(async () => []),
    putWallet: vi.fn(async () => undefined),
    noteRateLimit: vi.fn(async () => true),
    chart: vi.fn(async () => undefined),
    freshRead: vi.fn(async () => []), freshLease: vi.fn(async () => null), freshReserve: vi.fn(async () => 'disabled'),
    freshFinish: vi.fn(async () => false), freshSuspend: vi.fn(async () => false), swapRead: vi.fn(async () => [] as never[]), swapWrite: vi.fn(async () => "ok"),
  };
  const request = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/trades/range') && url.pathname.includes('/tokens/')) {
      expect(url.searchParams.get('to')).toBe(String(job.cutoff));
      expect(url.searchParams.get('from')).toBe(String(job.cutoff - windows[window]));
      return Response.json({
        meta: { next_cursor: null },
        data: Array.from({ length: 7 }, (_, i) => ({
          id: String(i), attributes: {
            from_token_address: i < 4 ? pool : mint, to_token_address: i < 4 ? mint : pool,
            tx_from_address: wallet, volume_in_usd: i < 4 ? 100 : 10,
            block_timestamp: new Date((job.cutoff - i) * 1000).toISOString(),
          },
        })),
      });
    }
    if (url.pathname.endsWith('/ohlcv/minute')) {
      const to = Number(url.searchParams.get('before_timestamp')) + 1;
      const requestedAggregate = Number(url.searchParams.get('aggregate'));
      const limit = Number(url.searchParams.get('limit'));
      expect(requestedAggregate).toBe(window === '4H' ? 5 : 1);
      expect(limit).toBe(window === '4H' ? 48 : 15);
      return Response.json({ data: { attributes: {
        ohlcv_list: Array.from({ length: limit }, (_, i) => [to - (i + 1) * requestedAggregate * 60, 10, 11, 4, 5, 1]),
      } } });
    }
    if (url.pathname.includes('/wallets/')) {
      expect(job.state).toBe('initial-ready');
      expect(Number(url.searchParams.get('to'))).toBeLessThanOrEqual(job.cutoff);
      return Response.json({}, { status: 402 });
    }
    return Response.json({ data: { attributes: { address: mint, price_usd: '0.0012',
      last_trade_timestamp: job.cutoff }, relationships: { top_pools: { data: [{ id: 'solana_' + pool }] } } },
      included: [{ id: 'solana_' + pool, attributes: { address: pool, last_trade_timestamp: job.cutoff,
        price_change_percentage: { m5: '1', m15: '-12', h1: '37', h6: '110' } },
      relationships: { base_token: { data: { id: 'solana_' + mint } },
        quote_token: { data: { id: 'solana_' + wallet } } } }] });
  });
  const handle = createHandler(options, db, (task) => tasks.push(task), request);
  return { db, request, handle, tasks, job: () => job };
}

describe('M2 analysis service', () => {
  it('serves saved snapshots read-only in the public job shape, without throttle, claim or provider requests', async () => {
    const { db, handle, request, tasks, job } = fixture();
    const id = '6f1c2a90-4b7e-4d61-9a1f-2f4c8e9b0d11';
    const current = job();
    const initial = { result: { coverage: { trades: 'complete_indexed' } }, chart: null, datasetId: 'd',
      timeline: { bucketSeconds: 30, all: [[1, 2, 3]] } };
    vi.mocked(db.snapshot).mockImplementation(async (value) => value === id ? {
      id, version: 1, source: 'analysis', mint: current.mint, window: '15M', cutoff: 1_765_000_000, state: 'complete', issue: null,
      initial: initial as never, enrichment: null, market: null, created_at: '2026-12-11T13:09:00Z', expires_at: '2026-12-18T13:09:00Z',
      metadata: { data: { name: 'Saved', symbol: 'SVD', imageUrl: null, pool: null, rolling: null }, fetched_at: '2026-12-11T13:08:00Z',
        expires_at: '2026-12-11T13:18:00Z' }, event_id: null,
    } : null);
    const response = await handle(new Request('http://localhost/analysis/snapshots/' + id));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id, mint: current.mint, window: '15M', state: 'complete',
      cutoff: '2025-12-06T05:46:40.000Z', timeline: { all: [[1, 2, 3]] }, metadata: { name: 'Saved' },
      snapshot: { id, source: 'analysis', savedAt: '2026-12-11T13:09:00Z', expiresAt: '2026-12-18T13:09:00Z' } });
    expect((await handle(new Request('http://localhost/analysis/snapshots/11111111-2222-4333-8444-555555555555'))).status).toBe(404);
    expect((await handle(new Request('http://localhost/analysis/snapshots/not-a-uuid'))).status).toBe(400);
    expect((await handle(new Request('http://localhost/analysis/snapshots/' + id + '?window=1H'))).status).toBe(400);
    expect(db.throttle).not.toHaveBeenCalled();
    expect(db.claim).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(tasks).toEqual([]);
  });

  it('validates decoded public keys, windows, duplicate parameters and UUIDs before storage', async () => {
    const { db, handle } = fixture();
    expect(mintAddress('1'.repeat(32))).toBe(true);
    expect(mintAddress('1'.repeat(33))).toBe(false);
    expect(mintAddress('A'.repeat(32))).toBe(false);
    for (const path of ['?mint=wrong', '?mint=' + mint + '&window=5m', '?mint=' + mint + '&window=',
      '?mint=' + mint + '&mint=' + mint]) {
      expect((await handle(new Request('http://localhost/analysis' + path, { method: 'POST' }))).status).toBe(400);
    }
    expect((await handle(new Request('http://localhost/analysis/jobs/not-a-uuid'))).status).toBe(400);
    expect(db.throttle).not.toHaveBeenCalled();
  });

  it('publishes same-cutoff, price-aligned activity before enrichment and preserves it on quota failure', async () => {
    const { handle, db, request, tasks, job } = fixture();
    const started = await handle(start());
    expect(started.status).toBe(202);
    expect(started.headers.get('retry-after')).toBe('2');
    expect(started.headers.get('access-control-expose-headers')).toBe('retry-after');
    await Promise.all(tasks);
    expect(vi.mocked(db.publish).mock.calls.map((call) => call[1])).toEqual(['initial-ready', 'partial']);
    const initial = job().initial;
    expect(job().market?.chart).toMatchObject({ coverage: 'complete', changePercent: -50, pool });
    expect(initial?.result.activity.buy.volumeUsd).toBe(400);
    expect(initial?.timeline?.all).toHaveLength(15);
    expect(initial?.timeline?.all.at(-1)).toEqual([400, 30, 7]);
    expect(initial?.timeline).not.toHaveProperty('groups');
    expect(initial?.result.coverage.requested.to).toBe(new Date(job().cutoff * 1000).toISOString());
    const calls = request.mock.calls.length;
    const cached = await handle(start());
    expect(cached.status).toBe(200);
    const response = await cached.json();
    expect(response).toMatchObject({ issue: 'provider_quota', result: {
      totals: initial?.result.totals, insight: { side: 'sell', kind: 'concentration' },
    }, timeline: { datasetId: initial?.datasetId, all: initial?.timeline?.all } });
    expect(response.timeline.groups.others_unknown.at(-1)).toEqual([400, 30, 7]);
    expect(response.timeline.groups).not.toHaveProperty('whales');
    expect(response.enrichment).not.toHaveProperty('timelineGroups');
    expect(request.mock.calls.filter(([input]) => String(input).includes('/tokens/' + mint + '/trades/range'))).toHaveLength(1);
    expect(request).toHaveBeenCalledTimes(calls);
  });

  it('publishes activity before a launch lookup and retains it when that lookup has no remaining budget', async () => {
    const { db, request, handle, tasks, job } = fixture();
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const launchStart = job().cutoff - 3_600;
    vi.mocked(db.claimEarlyBuyers).mockImplementation(async (_mint, _cutoff, _allow, method) => {
      expect(job().state).toBe('initial-ready');
      if (method === 2) return null; // No V2 membership: the reviewed V1 proof path continues.
      await gate;
      return { status: 'pending', lease: 'proof-lease', attempts: 0, trading_start: launchStart,
        curve: pool, launch_slot: 1234, launch_signature: 'A'.repeat(88), launch_wallet: wallet, start_verified_at: job().updated_at };
    });
    vi.mocked(db.reserveEarlyBuyers).mockResolvedValue('global_budget_exhausted');
    try {
      await handle(start());
      await vi.waitFor(() => expect(db.claimEarlyBuyers).toHaveBeenCalledWith(mint, job().cutoff, true, 1));
      expect(db.claimEarlyBuyers).toHaveBeenCalledWith(mint, job().cutoff, false, 2);
      expect(job().initial?.result.totals.buyUsd).toBe(400);
      expect(job().enrichment).toBeNull();
    } finally {
      release();
      await Promise.all(tasks);
    }
    expect(db.finishEarlyBuyers).toHaveBeenCalledWith(mint, 'proof-lease', 'budget_failure', []);
    expect(job().enrichment).toMatchObject({ earlyBuyers: { status: 'budget_failure' } });
    expect(request.mock.calls.some(([input]) => new URL(String(input)).searchParams.get('from') === String(launchStart))).toBe(false);
    expect(job().initial?.result.totals.buyUsd).toBe(400);
  });

  it('reserves one indexed launch page for an independently verified mint and publishes only ranked labels', async () => {
    const { db, request, handle, tasks, job } = fixture();
    const launchStart = job().cutoff - 3_600;
    const signature = 'A'.repeat(88);
    vi.mocked(db.claimEarlyBuyers).mockResolvedValue({ status: 'pending', lease: 'proof-lease', attempts: 0,
      trading_start: launchStart, curve: pool, launch_slot: 1234, launch_signature: signature, launch_wallet: wallet,
      start_verified_at: job().updated_at });
    const upstream = request.getMockImplementation()!;
    request.mockImplementation(async (input, init) => {
      const query = new URL(String(input)).searchParams;
      if (query.get('from') !== String(launchStart)) return upstream(input, init);
      expect(query.get('to')).toBe(String(launchStart + 300));
      expect(query.get('include_anomalous')).toBe('true');
      return Response.json({ meta: { next_cursor: null }, data: [{ id: 'launch-swap', attributes: {
        pool_dex: 'pump-fun', pool_address: pool, block_number: 1234, tx_hash: signature, tx_from_address: wallet,
        from_token_address: pool, to_token_address: mint, from_token_amount: '1', to_token_amount: '10',
        block_timestamp: new Date(launchStart * 1000).toISOString(),
      } }] });
    });
    await handle(start());
    await Promise.all(tasks);
    expect(db.reserveEarlyBuyers).toHaveBeenCalledTimes(1);
    expect(db.finishEarlyBuyers).toHaveBeenCalledWith(mint, 'proof-lease', 'verified', [wallet]);
    expect(job().enrichment).toMatchObject({ earlyBuyers: { status: 'verified', count: 1, wallets: [{ wallet, experienced: false }],
      flow: { buyUsd: 400, sellUsd: 30, netUsd: 370, buyShare: 1, sellShare: 1 } } });
  });

  it.each(['/ohlcv/minute', '/tokens/' + mint + '/trades/range'])(
    'publishes the available snapshot independently while %s is blocked', async (slow) => {
      const { db, request, handle, tasks, job } = fixture();
      const upstream = request.getMockImplementation()!;
      let release = () => {};
      const gate = new Promise<void>((resolve) => { release = resolve; });
      request.mockImplementation(async (input, init) => {
        if (String(input).includes(slow)) await gate;
        return upstream(input, init);
      });
      try {
        await handle(start());
        const tradeFirst = slow === '/ohlcv/minute';
        await vi.waitFor(() => {
          expect(tradeFirst ? job().initial?.result : job().market?.chart).toBeTruthy();
        }, { timeout: 2500 });
        const pending = await handle(new Request('http://localhost/analysis/jobs/' + job().id)).then((res) => res.json());
        expect(!!pending.chart).toBe(!tradeFirst);
        expect(!!pending.result).toBe(tradeFirst);
        expect(vi.mocked(db.publish).mock.calls.map((call) => call[1])).toEqual(tradeFirst ? ['initial-ready'] : []);
      } finally {
        release();
        await Promise.all(tasks);
      }
      expect(job().market?.chart?.coverage).toBe('complete');
      expect(job().initial?.result.coverage.requested.to).toBe(new Date(job().cutoff * 1000).toISOString());
    },
  );

  it('publishes compatible rolling change for incomplete candles without directing the swap insight', async () => {
    const { request, handle, tasks, job } = fixture();
    const upstream = request.getMockImplementation()!;
    request.mockImplementation(async (input, init) => String(input).includes('/ohlcv/')
      ? Response.json({ data: { attributes: { ohlcv_list: [] } } }) : upstream(input, init));
    await handle(start());
    await Promise.all(tasks);
    const result = await handle(new Request('http://localhost/analysis/jobs/' + job().id)).then((res) => res.json());
    expect(result.price).toMatchObject({ changePercent: null, coverage: 'unavailable' });
    expect(result.reportedMovement).toMatchObject({ changePercent: -12, pool });
    expect(result.result.insight).toMatchObject({ side: 'buy' });
  });

  // TASK-042: long windows spend their bounded history pages and classify the collected dataset (no cache-only mode).
  it('classifies wallets for a page-capped long sample within the 48-page plan', async () => {
    const { db, request, handle, tasks, job } = fixture('24H');
    const upstream = request.getMockImplementation()!;
    let pages = 0;
    vi.mocked(db.wallets).mockImplementation(async (_, cutoff) => [{
      wallet, checkedThrough: cutoff - 60, expiresAt: cutoff + 3600, earliest: cutoff - 16 * 86400,
      qualified: true, conclusive: true, baselineQualified: true, reason: 'qualified_recent', shortfalls: [],
    }]);
    vi.mocked(db.claimEarlyBuyers).mockResolvedValue({ status: 'verified', trading_start: job().cutoff - 1_000,
      wallets: [wallet], start_verified_at: job().updated_at });
    request.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.includes('/ohlcv/')) return Response.json({ data: { attributes: { ohlcv_list: [] } } });
      if (!path.endsWith('/trades/range') || !path.includes('/tokens/')) return upstream(input, init);
      // Serve every historical range from the fixture's single feed; out-of-range rows then prove no coverage there.
      const url = new URL(String(input));
      url.searchParams.set('from', String(job().cutoff - 86_400));
      url.searchParams.set('to', String(job().cutoff));
      const body = await upstream(url.toString(), init).then((response) => response.json());
      pages++;
      return Response.json({ data: body.data.map((row: { id: string }) => ({ ...row, id: pages + '-' + row.id })),
        meta: { next_cursor: String(pages) } });
    });
    await handle(new Request('http://localhost/analysis?mint=' + mint + '&window=24H', { method: 'POST' }));
    await Promise.all(tasks);
    expect(pages).toBe(48);
    // The newest-pages preview is written once, before the final initial snapshot, through the fenced RPC.
    expect(db.publishPreliminary).toHaveBeenCalledOnce();
    const initialCall = vi.mocked(db.publish).mock.calls.findIndex(([, state]) => state === 'initial-ready');
    expect(vi.mocked(db.publishPreliminary).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(db.publish).mock.invocationCallOrder[initialCall]);
    expect(job().initial!.result.coverage).toMatchObject({ trades: 'partial', pages: 48 });
    expect(job().initial!.result.totals.buyUsd).toBeGreaterThan(1_600); // Far more than the 4 newest pages.
    expect(db.claimEarlyBuyers).toHaveBeenCalledWith(mint, job().cutoff, false, 2);
    expect(db.claimEarlyBuyers).toHaveBeenCalledOnce(); // Verified V2 membership needs no V1 lookup.
    expect(db.reserveEarlyBuyers).not.toHaveBeenCalled();
    expect(job().enrichment).toMatchObject({ cacheOnly: false, cachedWallets: 1,
      // The only wallet makes every trade, so classified flow equals the collected dataset's totals.
      earlyBuyers: { status: 'verified', methodology: 2, wallets: [{ wallet, experienced: true }],
        flow: { buyUsd: job().initial!.result.totals.buyUsd, sellUsd: job().initial!.result.totals.sellUsd } },
      experienced: { flow: { buyUsd: 0, sellUsd: 0 } }, classified: { buyShare: 1, sellShare: 1 } });
  }, 30_000);

  it('fails closed when accounting is unavailable and throttles before claiming jobs', async () => {
    const { handle, db, request, tasks, job } = fixture();
    vi.mocked(db.reserve).mockRejectedValue(new Error('unavailable'));
    await handle(start());
    await Promise.all(tasks);
    expect(request).not.toHaveBeenCalled();
    expect(job()).toMatchObject({ state: 'failed', issue: 'reservation_unavailable' });
    vi.mocked(db.throttle).mockResolvedValue(false);
    expect((await handle(start())).status).toBe(429);
    expect(db.claim).toHaveBeenCalledTimes(1);
  });
  it('publishes exactly four hours of trades and completed five-minute candles on the same job', async () => {
    const { handle, job, tasks } = fixture('4H');
    const response = await handle(new Request('http://localhost/analysis?mint=' + mint + '&window=4H', { method: 'POST' }));
    expect(response.status).toBe(202);
    await Promise.all(tasks);
    const actual = await handle(new Request('http://localhost/analysis/jobs/' + job().id)).then((res) => res.json());
    expect(actual.window).toBe('4H');
    expect(Date.parse(actual.cutoff) - Date.parse(actual.from)).toBe(14_400_000);
    expect(actual.chart).toMatchObject({ intervalSeconds: 300, cutoff: actual.cutoff, coverage: 'complete' });
    expect(actual.chart.candles).toHaveLength(48);
    expect(Date.parse(actual.chart.to) - Date.parse(actual.chart.from)).toBe(14_400_000);
    // Measured pool coverage only over whole candles inside the swap window, same pool and currency.
    const pool = actual.enrichment.poolCoverage;
    expect(pool).toMatchObject({ pool: actual.chart.pool, currency: 'usd' });
    expect(pool.candleUsd).toBeGreaterThan(0);
    expect(pool.observedUsd).toBeGreaterThanOrEqual(0);
    expect(Date.parse(pool.from)).toBeGreaterThanOrEqual(Date.parse(actual.from));
    expect(Date.parse(pool.to)).toBeLessThanOrEqual(Date.parse(actual.cutoff) + 1000);
  });

  it('exposes a preliminary dataset only for the running run that wrote it, never as the result', async () => {
    const snapshot = { result: { coverage: { observedTrades: 1200 } }, timeline: { bucketSeconds: 900, all: [] } };
    for (const [extra, shown] of [[{ run_count: 1, preliminary: { run: 1, snapshot } }, true],
      [{ run_count: 2, preliminary: { run: 1, snapshot } }, false],
      [{ state: 'initial-ready' as const, preliminary: { run: 1, snapshot } }, false]] as const) {
      const { handle } = fixture('4H', config, extra as unknown as Partial<Job>);
      const reply = await handle(new Request('http://localhost/analysis/jobs/12345678-1234-1234-1234-123456789abc')).then((res) => res.json());
      expect('preliminary' in reply).toBe(shown);
      if (shown) expect(reply.result).toBeNull();
    }
  });

  it('ranks recent qualifying context by recency then shortest window and rejects stale or weak moves', () => {
    const now = 1_800_000_000_000;
    expect(selectTimeframe([
      { window: '5M', at: now, change: 9.9 }, { window: '15M', at: now, change: -21 },
      { window: '1H', at: now, change: 35 }, { window: '4H', at: now - 30_000, change: 50 },
    ], now)).toBe('15M');
    expect(selectTimeframe([
      { window: '4H', at: now, change: -45 }, { window: '5M', at: now - 60_000, change: 50 },
    ], now)).toBe('5M');
    expect(selectTimeframe([{ window: '24H', at: now - 301_000, change: 99 }], now)).toBeNull();
    expect(selectTimeframe([
      { window: '5M', at: now - 40_000, change: -12, source: 'candles' },
      { window: '1H', at: now, change: 90, source: 'rolling' },
      { window: '24H', at: now, change: 1508, source: 'rolling' },
    ], now)).toBe('5M');
  });

  it('uses a single reserved metadata lookup without claiming a detailed job', async () => {
    const { handle, db, request } = fixture();
    vi.mocked(db.reserveContext).mockResolvedValue(true);
    const response = await handle(new Request('http://localhost/analysis/context?mint=' + mint, { method: 'POST' }));
    expect(await response.json()).toMatchObject({ mint, window: '1H', source: 'market', metadata: { priceUsd: 0.0012 } });
    expect(db.reserveContext).toHaveBeenCalledTimes(1);
    expect(db.claim).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('uses compatible exact cached 4H metadata and falls back to 15M on the launch hold', async () => {
    const { handle, db, request, tasks, job } = fixture('15M', { ...config, daily: 0 });
    const context = () => handle(new Request('http://localhost/analysis/context?mint=' + mint, { method: 'POST' }))
      .then((res) => res.json());
    const now = new Date(Date.now() - 1000).toISOString();
    vi.mocked(db.metadata).mockResolvedValue({ data: { name: null, symbol: null, imageUrl: null, pool },
      fetched_at: now, expires_at: now });
    vi.mocked(db.cachedMovements).mockResolvedValue([{ window: '4H', pool, to: now, change: 50 }]);
    expect(await context()).toMatchObject({ window: '4H', source: 'market' });
    vi.mocked(db.cachedMovements).mockResolvedValue([{ window: '4H', pool: wallet, to: now, change: 50 }]);
    expect(await context()).toMatchObject({ window: '15M', source: 'default' });
    await handle(start());
    await Promise.all(tasks);
    expect(job()).toMatchObject({ state: 'failed', issue: 'daily_budget_exhausted' });
    expect(db.reserveContext).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it('fences hosted validation before any context lookup, scan, or retry', async () => {
    const held = { ...config, daily: 0 };
    const { db, request, tasks, job } = fixture('15M', held);
    const handle = validationHandler(held, db, (task) => tasks.push(task), request);
    const token = 'a'.repeat(64);
    const withToken = (path: string) => new Request('http://localhost/analysis' + path + '?mint=' + mint, {
      method: 'POST', headers: { 'x-wtfscan-validation-token': token },
    });
    expect((await handle(withToken('/context'))).status).toBe(403);
    expect(db.validationOpen).toHaveBeenCalledWith('ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb');
    expect(request).not.toHaveBeenCalled();
    vi.mocked(db.validationOpen).mockResolvedValue(true);
    await handle(new Request('http://localhost/analysis/context?mint=' + mint, { method: 'POST' }));
    expect(db.reserveValidation).not.toHaveBeenCalled();

    vi.mocked(db.reserveValidation).mockResolvedValueOnce('ok');
    expect(await handle(withToken('/context')).then((res) => res.json())).toMatchObject({ window: '1H', source: 'market' });
    expect(request).toHaveBeenCalledTimes(1);
    expect((await handle(withToken(''))).status).toBe(202);
    await Promise.all(tasks);
    expect(job()).toMatchObject({ state: 'failed', issue: 'validation_closed' });
    expect(db.reserve).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('restricts the legacy validation route to cached Early Buyers evidence', async () => {
    const { db, request, tasks, job } = fixture();
    vi.mocked(db.validationOpen).mockResolvedValue(true);
    vi.mocked(db.reserveValidation).mockResolvedValue('ok');
    vi.mocked(db.claimEarlyBuyers).mockResolvedValue({ status: 'pending' });
    const handle = validationHandler({ ...config, daily: 0 }, db, (task) => tasks.push(task), request);
    const response = await handle(new Request(start(), { headers: { 'x-wtfscan-validation-token': 'a'.repeat(64) } }));
    expect(response.status).toBe(202);
    await Promise.all(tasks);
    expect(db.claimEarlyBuyers).toHaveBeenCalledWith(mint, job().cutoff, false, 2);
    expect(db.claimEarlyBuyers).toHaveBeenCalledWith(mint, job().cutoff, false, 1);
    expect(db.reserveEarlyBuyers).not.toHaveBeenCalled();
    expect(job().enrichment).toMatchObject({ earlyBuyers: { status: 'pending' } });
  });
});

it('publishes initial activity before Whale evidence without using the provider on a cache hit', async () => {
  const f = fixture('15M', { ...config, whaleKey: 'fixture' });
  const capturedAt = f.job().cutoff - 30;
  const members = [wallet, ...'abcd'.split('').map((letter) => letter.repeat(32))]
    .map((address) => ({ wallet: address, accounts: [address], amount: '100' }));
  const releaseGate = Promise.withResolvers<void>();
  const wait = releaseGate.promise;
  vi.mocked(f.db.claimWhales).mockImplementation(async () => {
    expect(f.job().state).toBe('initial-ready');
    await wait;
    return { snapshot: { capturedAt, slot: 5, returned: 10, excluded: 4, unresolved: 1, members } };
  });
  await f.handle(start());
  await vi.waitFor(() => expect(f.db.claimWhales).toHaveBeenCalledOnce());
  expect(f.job().initial?.result.totals).toMatchObject({ buyUsd: 400, sellUsd: 30 });
  releaseGate.resolve();
  await Promise.all(f.tasks);
  expect(f.db.reserveWhaleRpc).not.toHaveBeenCalled();
  expect(f.job().enrichment).toMatchObject({
    whales: { status: 'partial', activity: 'observed', flow: { buyUsd: 400, sellUsd: 30 }, wallets: [{ wallet }] },
    classified: { buyShare: 1, sellShare: 1 },
  });
});

it('requires an explicit Whale flag', () => {
  const vars: Record<string, string> = { HELIUS_API_KEY: 'fixture' };
  expect(settings((key) => vars[key]).whaleKey).toBe('');
  vars.WTFSCAN_WHALES = 'true';
  expect(settings((key) => vars[key]).whaleKey).toBe('fixture');
});

it('counts overlapping Early Buyers, Whale and Experienced wallet swaps once', async () => {
  const f = fixture('15M', { ...config, whaleKey: 'fixture' });
  const cutoff = f.job().cutoff;
  const members = [wallet, ...'abcd'.split('').map((letter) => letter.repeat(32))]
    .map((address) => ({ wallet: address, accounts: [address], amount: '100' }));
  vi.mocked(f.db.claimWhales).mockResolvedValue({
    snapshot: { capturedAt: cutoff - 1, slot: 5, returned: 5, excluded: 0, unresolved: 0, members },
  });
  vi.mocked(f.db.claimEarlyBuyers).mockResolvedValue({
    status: 'verified', trading_start: cutoff - 600, wallets: [wallet], start_verified_at: new Date((cutoff - 500) * 1000).toISOString(),
  });
  vi.mocked(f.db.wallets).mockResolvedValue([{
    wallet, expiresAt: cutoff + 60, checkedThrough: cutoff - 30, earliest: cutoff - 600,
    qualified: true, baselineQualified: true, conclusive: true, reason: 'qualified_recent', shortfalls: [],
  }]);
  await f.handle(start());
  await Promise.all(f.tasks);
  expect(f.job().enrichment).toMatchObject({
    earlyBuyers: { status: 'verified', flow: { buyUsd: 400, sellUsd: 30 }, wallets: [{ wallet, experienced: true }] },
    whales: { status: 'partial', activity: 'zero', flow: { buyUsd: 0, sellUsd: 0 }, wallets: [{ wallet, experienced: true }] },
    experienced: { flow: { buyUsd: 0, sellUsd: 0 } },
    classified: { buyShare: 1, sellShare: 1 },
  });
  const final = await f.handle(start()).then((response) => response.json());
  expect(final.timeline.groups.early_buyers.at(-1)).toEqual([400, 30, 7]);
  expect(final.timeline.groups.whales.at(-1)).toEqual([0, 0, 0]);
  expect(final.timeline.groups.experienced.at(-1)).toEqual([0, 0, 0]);
  expect(final.timeline.groups.others_unknown.at(-1)).toEqual([0, 0, 0]);
});

it('enriches the first visit from a concurrent capture without reopening swaps or raising a dominance claim', async () => {
  const f = fixture('15M', { ...config, whaleKey: 'fixture' });
  const { cutoff, id } = f.job();
  const members = [wallet, ...'abcd'.split('').map((letter) => letter.repeat(32))]
    .map((address) => ({ wallet: address, accounts: [address], amount: '100' }));
  vi.mocked(f.db.claimWhales).mockResolvedValueOnce({ pending: true }).mockResolvedValueOnce({
    snapshot: { capturedAt: cutoff + 1, slot: 5, returned: 5, excluded: 0, unresolved: 0, members },
  });
  const first = await f.handle(start()).then((response) => response.json());
  expect(first).toMatchObject({ id, enrichment: null });
  await vi.waitFor(() => expect(f.db.claimWhales).toHaveBeenCalledOnce());
  expect(f.job().state).toBe('initial-ready');
  await Promise.all(f.tasks);
  const final = await f.handle(new Request('http://localhost/analysis/jobs/' + id)).then((response) => response.json());
  expect(final.cutoff).toBe(first.cutoff);
  expect(final.result.totals).toEqual(f.job().initial?.result.totals);
  expect(final.enrichment).toMatchObject({
    whales: { status: 'partial', timing: 'after_cutoff', activity: 'observed', flow: { buyUsd: 400, sellUsd: 30 } },
    classified: { buyShare: 1, sellShare: 1 },
    dominanceCoverage: { buyShare: 0, sellShare: 0 },
  });
  expect(final.timeline.groups.whales.at(-1)).toEqual([400, 30, 7]);
  const method = 'large-token-account-authorities-v1';
  expect(f.db.claimWhales).toHaveBeenNthCalledWith(1, mint, method, cutoff, true, id);
  expect(f.db.claimWhales).toHaveBeenNthCalledWith(2, mint, method, cutoff, false, id);
  expect(f.db.reserveWhaleRpc).not.toHaveBeenCalled();
  expect(f.request.mock.calls.filter(([input]) => String(input).includes('/tokens/' + mint + '/trades/range'))).toHaveLength(1);
});

it('keeps first-visit activity when the Whale RPC budget is exhausted', async () => {
  const f = fixture('15M', { ...config, whaleKey: 'fixture' });
  vi.mocked(f.db.claimWhales).mockResolvedValue({ lease: 'fixture-lease' });
  await f.handle(start());
  await Promise.all(f.tasks);
  expect(f.db.reserveWhaleRpc).toHaveBeenCalledOnce();
  expect(f.request.mock.calls.some(([input]) => String(input).includes('helius-rpc.com'))).toBe(false);
  expect(f.db.finishWhales).toHaveBeenCalledWith(mint, 'large-token-account-authorities-v1', 'fixture-lease', null);
  expect(f.job().initial?.result.totals).toMatchObject({ buyUsd: 400, sellUsd: 30 });
  expect(f.job().enrichment).toMatchObject({ whales: { status: 'unavailable' } });
});

it('applies membership verified after first publication to the same timed dataset', async () => {
  const f = fixture('15M', { ...config, automaticEarlyBuyers: true });
  // V2 and V1 are both absent at first publication; the worker then verifies V2.
  vi.mocked(f.db.claimEarlyBuyers).mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockImplementationOnce(async () => ({
    status: 'verified', trading_start: f.job().cutoff - 600, wallets: [wallet],
    start_verified_at: new Date((f.job().cutoff - 100) * 1000).toISOString(),
  }));
  await f.handle(start());
  await Promise.all(f.tasks);
  expect(f.db.reserveEarlyBuyers).not.toHaveBeenCalled();
  expect(f.db.enqueueEarlyBuyers).toHaveBeenCalledWith({ mint });
  expect(f.db.publishEarlyBuyers).toHaveBeenCalledOnce();
  const job = f.job();
  const enrichment = job.enrichment as { earlyBuyers: { status: string; flow: { buyUsd: number; sellUsd: number } };
    timelineGroups: { early_buyers: import('../supabase/functions/_shared/timeline.ts').FlowBucket[] } };
  expect(enrichment.earlyBuyers).toMatchObject({ status: 'verified', count: 1, methodology: 2 });
  expect(vi.mocked(f.db.publishEarlyBuyers).mock.calls[0][1]).toBe(2);
  expect(enrichment.timelineGroups.early_buyers.reduce((sum, [buy]) => sum + buy, 0))
    .toBeCloseTo(enrichment.earlyBuyers.flow.buyUsd);
  expect(enrichment.timelineGroups.early_buyers.reduce((sum, [, sell]) => sum + sell, 0))
    .toBeCloseTo(enrichment.earlyBuyers.flow.sellUsd);
});

it('TASK-044: queues a mint-only candidate without launchpad metadata and reports the discovery stage', async () => {
  const f = fixture('15M', { ...config, automaticEarlyBuyers: true });
  // Null launchpad metadata and no launch hint: the original production defect.
  vi.mocked(f.db.metadata).mockResolvedValue(null as never);
  let recorded = false;
  vi.mocked(f.db.enqueueEarlyBuyers).mockImplementation(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    recorded = true;
    return 1;
  });
  vi.mocked(f.db.earlyBuyersState).mockImplementation(async () => {
    expect(recorded).toBe(true); // The queue is read only after this search's candidate is recorded.
    return { status: 'unverified_launch', reason: 'unsupported_launch' };
  });
  await f.handle(start());
  await Promise.all(f.tasks);
  expect(f.db.enqueueEarlyBuyers).toHaveBeenCalledWith({ mint });
  expect(f.db.earlyBuyersState).toHaveBeenCalled();
  expect(f.job().initial?.result.totals).toMatchObject({ buyUsd: 400, sellUsd: 30 });
  expect((f.job().enrichment as { earlyBuyers: unknown }).earlyBuyers)
    .toEqual({ status: 'unverified_launch', reason: 'unsupported_launch' });
});

it('runs Fresh Wallets only for searched public analyses, after initial publication, from cached evidence', async () => {
  const freshConfig = { ...config, freshKey: 'helius-fixture' };
  const cutoff = Math.floor(Date.now() / 1000);
  const row = { wallet, method: 'helius-indexed-age-v1', state: 'indexed', time: cutoff - 3 * 86_400, slot: 1, signature: '5'.repeat(88),
    scope: { signer: false, native: true, token: false }, corroborated: true, reason: 'corroborated',
    source: 'helius_oldest_first+direct_signatures_before', checkedAt: cutoff - 60, cutoff: cutoff - 60 };
  const searched = fixture('15M', freshConfig, { public_analysis: false }); // m6_claim_public replies before setting the flag
  vi.mocked(searched.db.freshRead).mockImplementation(async () => {
    expect(searched.job().state).toBe('initial-ready');
    return [row as never];
  });
  await searched.handle(start());
  await Promise.all(searched.tasks);
  expect(searched.db.freshRead).toHaveBeenCalled();
  expect(searched.db.freshLease).not.toHaveBeenCalled();
  expect(searched.request.mock.calls.some(([input]) => String(input).includes('helius'))).toBe(false);
  const enrichment = searched.job().enrichment as { freshWallets: Record<string, unknown>; timelineGroups: Record<string, unknown> };
  expect(enrichment.freshWallets).toMatchObject({ status: 'identified', count: 1, activity: 'observed', cacheHits: 1, lookups: 0,
    flow: { buyUsd: 400, sellUsd: 30 }, wallets: [wallet] });
  expect(enrichment.timelineGroups).toHaveProperty('fresh');

  // A poll that recovers a lapsed non-public job is not a search.
  const unsearched = fixture('15M', freshConfig, { public_analysis: false });
  await unsearched.handle(new Request('http://localhost/analysis/jobs/12345678-1234-1234-1234-123456789abc'));
  await Promise.all(unsearched.tasks);
  expect(unsearched.db.freshRead).not.toHaveBeenCalled();
  expect(unsearched.job().enrichment).not.toHaveProperty('freshWallets');
  const disabled = fixture('15M', config, { public_analysis: true });
  await disabled.handle(start());
  await Promise.all(disabled.tasks);
  expect(disabled.db.freshRead).not.toHaveBeenCalled();
});

describe('TASK-045 final enrichment persistence and membership reuse', () => {
  const verified = (job: () => Job, wallets = [wallet]) => async () => ({ status: 'verified' as const,
    trading_start: job().cutoff - 30 * 86_400, wallets, start_verified_at: new Date((job().cutoff - 29 * 86_400) * 1000).toISOString() });

  it('names only the violated constraint from a rejected write', async () => {
    const { databaseFailure } = await import('../supabase/functions/analysis/database.ts');
    expect(await databaseFailure(Response.json({ code: '23514', message: 'new row for relation "analysis_jobs" violates check constraint "analysis_jobs_enrichment_check"',
      details: 'Failing row contains (secret payload)' }, { status: 400 }))).toBe('check_violation:analysis_jobs_enrichment_check');
    expect(await databaseFailure(Response.json({ code: '23505', message: 'duplicate key' }, { status: 409 }))).toBe('database_unavailable');
    expect(await databaseFailure(new Response('not json', { status: 500 }))).toBe('database_unavailable');
  });

  it('stores Frequent and Others buckets together so Organic can be drawn, and keeps wallet results when buckets are refused', async () => {
    const f = fixture('1H', { ...config, automaticEarlyBuyers: true });
    vi.mocked(f.db.claimEarlyBuyers).mockImplementation(verified(f.job));
    const save = vi.mocked(f.db.publish).getMockImplementation()!;
    vi.mocked(f.db.publish).mockImplementation(async (job, state, snapshot, issue) => {
      if (state !== 'initial-ready' && snapshot && 'timelineGroups' in (snapshot as object)) {
        // The organic series pair is present whenever buckets are.
        expect(Object.keys((snapshot as { timelineGroups: object }).timelineGroups)).toEqual(expect.arrayContaining(['others_unknown', 'experienced']));
        throw new Error('check_violation:analysis_jobs_enrichment_check');
      }
      return save(job, state, snapshot, issue);
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    await f.handle(start());
    await Promise.all(f.tasks);
    const enrichment = f.job().enrichment as Record<string, unknown> & { earlyBuyers: { status: string; count: number } };
    // The fixture's wallet history endpoint answers 402: that earlier, more precise reason is kept.
    expect(f.job()).toMatchObject({ state: 'partial', issue: 'provider_quota' });
    expect(enrichment).not.toHaveProperty('timelineGroups');
    expect(enrichment.earlyBuyers).toMatchObject({ status: 'verified', count: 1, activity: 'observed' });
    expect(logged.mock.calls[0][0]).toContain('"reason":"check_violation:analysis_jobs_enrichment_check"');
    logged.mockRestore();
  });

  it('records an actionable reason when even the compact result cannot be saved', async () => {
    const f = fixture('1H');
    const save = vi.mocked(f.db.publish).getMockImplementation()!;
    vi.mocked(f.db.publish).mockImplementation(async (job, state, snapshot, issue) => {
      if (state !== 'initial-ready' && snapshot) throw new Error('check_violation:analysis_snapshots_market_check');
      return save(job, state, snapshot, issue);
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    await f.handle(start());
    await Promise.all(f.tasks);
    expect(f.job()).toMatchObject({ state: 'partial', issue: 'persistence_failed:analysis_snapshots_market_check', enrichment: null });
    logged.mockRestore();
  });

  it('reuses verified membership in every window and applies it to that window\'s own swaps', async () => {
    const flows: Record<string, unknown> = {};
    for (const window of ['5M', '15M', '1H', '4H', '24H'] as const) {
      const f = fixture(window, { ...config, automaticEarlyBuyers: true });
      vi.mocked(f.db.claimEarlyBuyers).mockImplementation(verified(f.job));
      await f.handle(start());
      await Promise.all(f.tasks);
      const early = (f.job().enrichment as { earlyBuyers: { status: string; count: number; activity: string; flow: { buyUsd: number; sellUsd: number } } }).earlyBuyers;
      expect(early, window).toMatchObject({ status: 'verified', count: 1, methodology: 2, activity: 'observed' });
      expect(f.db.reserveEarlyBuyers).not.toHaveBeenCalled();
      flows[window] = early.flow;
    }
    expect(new Set(Object.values(flows).map((flow) => JSON.stringify(flow))).size).toBe(1);
  });

  it('distinguishes a verified zero from incomplete coverage for the same membership', async () => {
    const zero = fixture('24H', { ...config, automaticEarlyBuyers: true });
    vi.mocked(zero.db.claimEarlyBuyers).mockImplementation(verified(zero.job, ['3tyLyij7gx7vz9hiJtdxDuGoG6PVDPJSLJ6s988fexHj']));
    await zero.handle(start());
    await Promise.all(zero.tasks);
    expect((zero.job().enrichment as { earlyBuyers: object }).earlyBuyers).toMatchObject({ status: 'verified', activity: 'zero',
      flow: { buyUsd: 0, sellUsd: 0 } });
    const partial = fixture('24H', { ...config, automaticEarlyBuyers: true });
    vi.mocked(partial.db.claimEarlyBuyers).mockImplementation(verified(partial.job, ['3tyLyij7gx7vz9hiJtdxDuGoG6PVDPJSLJ6s988fexHj']));
    const respond = partial.request.getMockImplementation()!;
    partial.request.mockImplementation(async (input, init) => {
      const reply = await respond(input, init);
      if (!String(input).includes('/trades/range')) return reply;
      const body = await reply.json() as { data: { attributes: Record<string, unknown> }[] };
      body.data[0].attributes.volume_in_usd = null; // One unmeasurable swap: coverage is no longer complete.
      return Response.json(body);
    });
    await partial.handle(start());
    await Promise.all(partial.tasks);
    expect((partial.job().enrichment as { earlyBuyers: object }).earlyBuyers).toMatchObject({ status: 'verified', activity: 'incomplete' });
  });
});

describe('TASK-045 profile cache failure', () => {
  it('classifies wallets when the profile cache read times out, and logs failures without secrets', async () => {
    const f = fixture('1H');
    vi.mocked(f.db.wallets).mockRejectedValue(Object.assign(new Error('The signal has been aborted'), { name: 'TimeoutError' }));
    await f.handle(start());
    await Promise.all(f.tasks);
    // The read failure is treated as cache misses: the enrichment is saved, not replaced by analysis_unavailable.
    expect(f.job().issue).not.toBe('analysis_unavailable');
    expect(f.job().enrichment).toMatchObject({ earlyBuyers: expect.anything(), experienced: null });
    expect(f.job().state).toBe('partial');
    const { failureText } = await import('../supabase/functions/analysis/service.ts');
    expect(failureText(new Error('request https://mainnet.helius-rpc.com/?api-key=abc123 failed token=xyz')))
      .toBe('Error: request [url] failed token=[redacted]');
  });
});
