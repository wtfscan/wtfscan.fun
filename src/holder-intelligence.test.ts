import { expect, it, vi } from 'vitest';
import type { Get, PageResult } from '../supabase/functions/_shared/coingecko.ts';
import { readUniverse, type Holder, type Universe } from '../supabase/functions/holder-intelligence/universe.ts';
import { circulatingSupply, currentHolding, estimatedPnl, holderBehavior, holderDecision, holderMetrics, minimumHolding, portfolioMetrics, statistics, verifiedCirculatingSupply, verifiedPnl } from '../supabase/functions/holder-intelligence/metrics.ts';
import { handler } from '../supabase/functions/holder-intelligence/service.ts';
import type { HolderDatabase } from '../supabase/functions/holder-intelligence/database.ts';
import { isSigningAddress } from '../supabase/functions/_shared/mint.ts';
import { portfolioMethodology, readPortfolio, unlistedMarket, wrappedSol, type Portfolio } from '../supabase/functions/holder-intelligence/portfolio.ts';

const mint = 'ARoQ64qVWbLVeCHm87vg6YucgN6UCq7k15UoHMv5pump';
const system = '11111111111111111111111111111111';
const spl = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const wallet = 'DKtCHXT1X3P9ZqSSRVsntxwZJNkXsdtmVtyisuQM1D9J';
const other = 'AEdnzgqMSSR8pqQgSFuULQSHaJEodbmCzZ6HyuzYDygk';
const next = 'Ab9ZWCGNCdHMNTBrPj5R6MJU1NMst6YnRFgGxRyQvfP4';
const pool = 'DPAESVhGxr3ZMFfBQrS5VdWAwAL1AtUuQNoHJxnRXZYX';
const cutoff = 1_800_000_100;
const iso = (n: number) => new Date(n * 1000).toISOString();
const account = (owner: string, amount: string) => ({ owner: spl, executable: false,
  data: { parsed: { type: 'account', info: { mint, owner, state: 'initialized', tokenAmount: { amount } } } } });
const owner = { owner: system, executable: false, space: 0 };

it('uses the same verified ranked authority set for every metric, withholding custody, vaults and missing accounts', async () => {
  const keys = Array.from({ length: 3 }, (_, i) => '1'.repeat(31) + '234'[i]);
  const accounts = [wallet, ...keys, other, next];
  const provider = { data: { id: 'solana_' + mint, attributes: { last_updated_at: iso(cutoff), holders: accounts.map((address, i) =>
    ({ rank: i + 1, address, amount: ['30', '20', '10', '4', '3', '2'][i], label: i === 4 ? 'Exchange custody' : null })) } } };
  const rpc = vi.fn().mockResolvedValueOnce({ context: { slot: 10 }, value: [
    { owner: spl, executable: false, data: { parsed: { type: 'mint', info: { isInitialized: true, supply: '1000', decimals: 0 } } } },
    owner, account(wallet, '20'), account(wallet, '10'), account(pool, '4'), owner, null,
  ] });
  const universe = await readUniverse(mint, provider, rpc, cutoff);
  expect(universe).toMatchObject({ candidates: 6, excluded: 2, unresolved: 1, authorities: 1, supply: 1000,
    holders: [{ wallet, amount: 30 }] });
  expect(holderMetrics(universe!, mint, new Map(), new Map(), new Map(), [], null, []).concentration).toEqual({
    denominator: 'total', share: 0.03,
  });
  expect(await readUniverse(mint, provider, rpc, cutoff + 1801)).toBeNull();
});

it('verifies separately ranked token-account owners at a compatible slot', async () => {
  const key = '1'.repeat(31) + '2';
  const minted = { owner: spl, executable: false, data: { parsed: { type: 'mint',
    info: { isInitialized: true, supply: '1000', decimals: 0 } } } };
  const ranked = { data: { id: 'solana_' + mint, attributes: { last_updated_at: iso(cutoff),
    holders: [{ rank: 1, address: key, amount: '10' }] } } };
  const rpc = vi.fn().mockResolvedValueOnce({ context: { slot: 3 }, value: [minted, account(wallet, '10')] })
    .mockResolvedValueOnce({ context: { slot: 3 }, value: [owner] });
  expect(await readUniverse(mint, ranked, rpc, cutoff)).toMatchObject({ holders: [{ wallet, amount: 10, provider: null }] });
  expect(rpc.mock.calls[1]).toEqual([[wallet], 3]);
});

it('keeps Solana portfolio coverage separate and aggregates qualifying positions by mint', () => {
  const position = (mint: string, usd: number) => ({ mint, symbol: 'SAME', usd, image: null });
  const portfolio = (positions: ReturnType<typeof position>[], complete = true): Portfolio =>
    ({ version: portfolioMethodology, positions, complete, observedAt: cutoff, omitted: 0 });
  const result = portfolioMetrics(mint, new Map([
    [wallet, portfolio([position(mint, 20_000), position(other, 3300), position(next, 1200), position('native:sol', 50)])],
    [other, portfolio([position(other, 800), position(next, 1300)])],
    [next, portfolio([position(other, 1500)], false)],
  ]));
  expect(result.portfolio).toMatchObject({ count: 3, median: 2100 });
  expect(result.portfolio?.mean).toBeCloseTo(8150 / 3);
  expect(result.allocation).toMatchObject({ evaluated: 3, complete: 2, priced: 3, usd: 7300,
    partial: 1, omitted: 0, assets: [{ mint: other, usd: 4800, holders: 2 }, { mint: next, usd: 2500, holders: 2 }] });
});

it('excludes unreliable prices, preserves native SOL and distinguishes unavailable from a complete empty balance', async () => {
  const balance = (rows: object[]) => ({ data: { attributes: { wallet_address: wallet, total_holdings: rows.length, balances: rows } } });
  const get: Get = vi.fn().mockResolvedValueOnce(balance([
    { network: 'solana', token_type: 'native', value_usd: '100.1', price_usd: '100', balance_raw: '1001000000', decimals: 9 },
    { network: 'solana', address: other, value_usd: '50', price_usd: '1', total_reserve_in_usd: '100000', coingecko_coin_id: 'usd-coin', balance_raw: '50000000', decimals: 6 },
    { network: 'solana', address: 'HVsTZQBmomA6PvRbHfqFs897ApeLTdjKDE41CDNx6Pxk', value_usd: '42540659.34', price_usd: '1', balance_raw: '42540659340000', decimals: 6, total_reserve_in_usd: '50000000', coingecko_coin_id: 'bogus-ethereum', symbol: 'ETH' },
  ])).mockResolvedValueOnce(balance([])).mockResolvedValueOnce(undefined);
  expect(await readPortfolio(get, wallet, cutoff)).toMatchObject({ complete: true, omitted: 1,
    positions: [{ mint: 'native:sol', usd: 100.1 }, { mint: other, usd: 50 }] });
  expect(await readPortfolio(get, wallet, cutoff)).toMatchObject({ complete: true, positions: [] });
  expect(await readPortfolio(get, wallet, cutoff)).toBeNull();
});

it('requires positive frequent-trader qualification and sufficient model evidence', () => {
  const holders = [wallet, other, next, pool].map((wallet, i) => ({ wallet, amount: i + 1, provider: null, rank: i + 1 }));
  const result = holderBehavior(holders, new Map([
    [wallet, 'clear'], [other, 'volume_maker'], [next, 'uncertain'], [pool, 'clear'],
  ]), new Map([
    [wallet, { qualified: true, conclusive: true }], [other, { qualified: true, conclusive: true }],
    [next, { qualified: true, conclusive: true }], [pool, { qualified: false, conclusive: true }],
  ]));
  expect(result).toEqual({ organic: 1, organicShare: null, volumeMakers: 1, others: 1, insufficient: 1 });
});

it('keeps lifetime entry price, entry FDV and entry MCAP distinct and excludes missing prices', () => {
  const holders = [
    { wallet, amount: 10, rank: 1, provider: { average_buy_price_usd: '0.01', total_buy_count: 2 } },
    { wallet: other, amount: 3, rank: 2, provider: { average_buy_price_usd: '0.03', total_buy_count: 1 } },
    { wallet: next, amount: 2, rank: 3, provider: { average_buy_price_usd: '0', total_buy_count: 0 } },
  ];
  const universe: Universe = { holders, capturedAt: iso(cutoff), supply: 100, candidates: 3, authorities: 3,
    excluded: 0, unresolved: 0, decimals: 0 };
  const result = (supply?: NonNullable<Parameters<typeof holderMetrics>[8]>['historicalSupply']) =>
    holderMetrics(universe, mint, new Map(), new Map(), new Map(), [], null, [], { historicalSupply: supply });
  expect(result().entry).toMatchObject({ basis: 'price', mean: 0.02, median: 0.02, count: 2 });
  expect(result().entryValuation).toMatchObject({ basis: 'estimated_fdv', mean: 2, median: 2, count: 2 });
  expect(result({ amount: 100, denominator: 'fixed_total' }).entryValuation).toMatchObject({ basis: 'fdv', mean: 2 });
  expect(result({ amount: 50, denominator: 'circulating' }).entryValuation).toMatchObject({ basis: 'mcap', mean: 1 });
  expect(statistics([6, 12, 100])).toMatchObject({ mean: 118 / 3, median: 12 });
});

it('resets conviction on a full exit, includes incoming transfers, and withholds unsupported PnL', () => {
  const holder: Holder = { wallet, amount: 3, rank: 1, provider: {
    amount: '3', unrealized_pnl_usd: '1', unrealized_pnl_percentage: '50', value: '3',
  } };
  const launch = cutoff - 30;
  const move = (id: string, slot: number, raw: string, direction: 'in' | 'out') => ({ id, attributes: {
    tx_hash: id, block_number: slot, block_timestamp: iso(launch + slot), token_address: mint, decimals: 0,
    amount_raw: raw, direction, from_address: direction === 'in' ? other : wallet,
    to_address: direction === 'in' ? wallet : other,
  } });
  const page: PageResult = { pages: 1, termination: 'last_page', rows: [
    move('buy-1', 3, '5', 'in'), move('exit', 4, '5', 'out'), move('deposit', 6, '4', 'in'), move('sell', 8, '1', 'out'),
  ] };
  const result = currentHolding(page, holder, mint, 0, launch, cutoff);
  expect(result).toMatchObject({ seconds: 24, inbound: new Map([['deposit', 4n]]) });
  expect(currentHolding({ ...page, termination: 'page_cap' }, holder, mint, 0, launch, cutoff)).toBeNull();
  expect(minimumHolding(page, holder, mint, 0, launch, cutoff)).toBe(24);
  expect(minimumHolding({ ...page, termination: 'page_cap' }, holder, mint, 0, launch, cutoff)).toBeNull();
  expect(minimumHolding({ ...page, termination: 'page_cap', rows: [...page.rows].reverse() }, holder, mint, 0, launch, cutoff)).toBe(24);
  expect(minimumHolding({ ...page, rows: [move('partial-sale', 8, '1', 'out')] }, holder, mint, 0, launch, cutoff)).toBe(30);
  const mixedSlot = [move('refill', 8, '4', 'in'), move('sale', 8, '5', 'out')];
  expect(currentHolding({ ...page, rows: mixedSlot }, holder, mint, 0, launch, cutoff)).toBeNull();
  expect(minimumHolding({ ...page, rows: mixedSlot }, holder, mint, 0, launch, cutoff)).toBe(22);
  expect(currentHolding({ ...page, rows: [...page.rows, move('unknown', 9, '1', 'in')] }, holder, mint, 0, launch, cutoff)).toBeNull();
  expect(verifiedPnl(holder, result!, [], mint, 0)).toBeNull();
  expect(verifiedPnl(holder, result!, [
    { id: '1', attributes: { tx_hash: 'deposit', tx_from_address: wallet, to_token_address: mint, to_token_amount: '4' } },
    { id: '2', attributes: { tx_hash: 'sell', tx_from_address: wallet, from_token_address: mint, from_token_amount: '1' } },
  ], mint, 0)).toEqual({ usd: 1, percent: 50 });
});

it('uses positive continuous-holder evidence while preserving uncertain and Volume Maker classifications', () => {
  const provider = { total_buy_count: 1, total_sell_count: 0, average_buy_price_usd: '0.1' };
  const holders = [wallet, other, next, pool].map((wallet, rank) => ({ wallet, rank, provider, amount: 1 }));
  const verdicts = new Map([[wallet, 'quiet'], [next, 'volume_maker'], [pool, 'accumulating']] as const);
  const continuity = new Map([[wallet, 2 * 86_400], [other, 30 * 86_400], [next, 30 * 86_400]]);
  expect(holderBehavior(holders, verdicts, new Map(), continuity))
    .toEqual({ organic: 2, organicShare: null, volumeMakers: 1, others: 0, insufficient: 1 });
  expect(holderBehavior([{ ...holders[0], provider: null }], verdicts, new Map(), continuity).organic).toBe(0);
});

it('uses internally consistent provider PnL without inferring a missing cost basis from lifetime buys', () => {
  const holder: Holder = { wallet, rank: 1, amount: 100,
    provider: { total_buy_count: 2, average_buy_price_usd: '1', value: '150', unrealized_pnl_usd: '50', unrealized_pnl_percentage: '50' } };
  expect(estimatedPnl(holder, 1.5)).toEqual({ usd: 50, percent: 50 });
  expect(estimatedPnl(holder, 2)).toBeNull();
  for (const evidence of [{ unrealized_pnl_percentage: null }, { unrealized_pnl_percentage: '75' },
    { cost_basis_usd: '120' }, { total_buy_count: 0 }, { average_buy_price_usd: '0.25' }]) {
    expect(estimatedPnl({ ...holder, provider: { ...holder.provider, ...evidence } }, 1.5)).toBeNull();
  }
});

it('corroborates an unlisted mint across independent active DEX pools and folds SOL balances once', async () => {
  const reference = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  const makePool = (address: string, dex: string, price: number) => ({
    id: 'solana_' + address, attributes: { address, base_token_price_usd: price, reserve_in_usd: 250_000,
      pool_created_at: iso(cutoff - 100_000), transactions: { h24: { buyers: 20, sellers: 25 } }, volume_usd: { h24: 42_000 } },
    relationships: { base_token: { data: { id: 'solana_' + other } }, quote_token: { data: { id: 'solana_' + reference } },
      dex: { data: { id: dex } } },
  });
  const pools = { data: [makePool(pool, 'one', 1), makePool(next, 'two', 1.02)],
    included: [{ id: 'solana_' + other, type: 'token', attributes: { address: other, symbol: 'FOO', name: 'Foo' } }] };
  expect(await unlistedMarket(vi.fn().mockResolvedValue(pools), other, cutoff)).toMatchObject({ price: 1, reserve: 500_000 });
  expect(await unlistedMarket(vi.fn().mockResolvedValue({ ...pools, data: [pools.data[0], makePool(next, 'one', 1)] }), other, cutoff)).toBeNull();
  expect(await unlistedMarket(vi.fn().mockResolvedValue({ ...pools, data: [pools.data[0], makePool(next, 'two', 2)] }), other, cutoff)).toBeNull();
  const raw = { network: 'solana', price_usd: '10', value_usd: '1000', balance_raw: '100000000000', decimals: 9 };
  const balances = vi.fn().mockResolvedValue({ data: { attributes: { wallet_address: wallet, total_holdings: 3, balances: [
    { ...raw, token_type: 'native' }, { ...raw, token_type: 'spl', address: wrappedSol },
    { ...raw, token_type: 'spl', address: other, symbol: 'FOO', value_usd: '100', price_usd: '1', total_reserve_in_usd: '250000' },
  ] } } });
  const market = vi.fn().mockResolvedValue({ price: 1, reserve: 500_000, image: null });
  const result = await readPortfolio(balances, wallet, cutoff, market);
  expect(result?.positions).toEqual([{ mint: 'native:sol', symbol: 'SOL', usd: 2000, image: null },
    { mint: other, symbol: 'FOO', usd: 100, image: null }]);
  const priced = new Map([[wallet, result!]]);
  expect(portfolioMetrics(wrappedSol, priced).portfolio?.mean).toBe(100);
  expect(portfolioMetrics(mint, priced).allocation.assets).toMatchObject([{ mint: 'native:sol', usd: 2000, holders: 1 }]);
});

it('keeps an all-unpriced portfolio out of observed wealth while retaining coverage', () => {
  const result = portfolioMetrics(mint, new Map([[wallet, {
    version: portfolioMethodology, observedAt: cutoff, positions: [], complete: true, omitted: 1, omittedMints: [other],
  }]]));
  expect(result.portfolio).toBeNull();
  expect(result.allocation).toMatchObject({ evaluated: 1, complete: 1, priced: 0, omitted: 1 });
});

it('keeps current circulation estimates separate from total supply and prefers verified historical circulation', () => {
  expect(circulatingSupply('400', '0.5', 1000)).toBe(800);
  expect(circulatingSupply('900', '0.5', 1000)).toBeNull();
  expect(circulatingSupply(null, '0.5', 1000)).toBeNull();
  const coin = { asset_platform_id: 'solana', platforms: { solana: mint }, market_data: { circulating_supply: 803 } };
  expect(verifiedCirculatingSupply(coin, mint, 1000, 800)).toBe(803);
  expect(verifiedCirculatingSupply({ ...coin, platforms: { solana: mint, ethereum: '0xA' } }, mint, 1000, 800)).toBeNull();
  expect(verifiedCirculatingSupply(coin, mint, 700, 800)).toBeNull();
  const holder: Holder = { wallet, rank: 1, amount: 100, provider: { average_buy_price_usd: 0.1, total_buy_count: 1 } };
  const universe: Universe = { holders: [holder], capturedAt: iso(cutoff), candidates: 1, excluded: 0, unresolved: 0,
    authorities: 1, supply: 1000, decimals: 0 };
  const metrics = holderMetrics(universe, mint, new Map(), new Map(), new Map(), [], null, [], { currentCirculation: 800 });
  expect(metrics.entryMarketCap).toMatchObject({ basis: 'estimated_mcap', mean: 80, median: 80 });
  expect(metrics.entryValuation).toMatchObject({ basis: 'estimated_fdv', mean: 100 });
  expect(holderMetrics(universe, mint, new Map(), new Map(), new Map(), [], null, [], {
    currentCirculation: 800, historicalSupply: { amount: 500, denominator: 'circulating' },
  }).entryMarketCap).toMatchObject({ basis: 'mcap', mean: 50 });
  expect(holderDecision(holder, 'uncertain', undefined, 1_000_000, true)).toBe('insufficient');
  expect(holderDecision(holder, 'volume_maker', undefined, 1_000_000, true)).toBe('volumeMakers');
});

it.each([Infinity, 36])('assesses all eligible holders or records lost lease (%i)', async (sharedCap) => {
  vi.useFakeTimers({ now: cutoff * 1000 });
  try {
    const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
    const wallets: string[] = [];
    for (let n = 1; wallets.length < 30; n++) {
      const address = '1'.repeat(30) + alphabet[Math.floor(n / 58) + 1] + alphabet[n % 58];
      if (isSigningAddress(address)) wallets.push(address);
    }
    let reservations = 0;
    const ordering: string[] = [];
    const publish = vi.fn().mockResolvedValue(true);
    const database = {
      claim: async () => ({ lease: 'fixture' }),
      reserve: vi.fn(async (_mint, _lease, provider: string) => {
        if (provider === 'helius') return 'ok';
        if (reservations >= sharedCap) return 'lease_lost';
        reservations++;
        return 'ok';
      }),
      publish, metadata: async () => undefined, swaps: async () => [], wallets: async () => [],
      putWallet: async () => {}, launch: async () => null, portfolios: async () => new Map(), savePortfolios: async () => {},
    } as unknown as HolderDatabase;
    const acquired = cutoff - 3 * 86_400;
    const request: typeof fetch = async (input) => {
      const url = new URL(String(input)), endpoint = url.pathname.split('/').at(-1)!;
      const address = url.pathname.split('/').at(-2);
      ordering.push(endpoint);
      if (url.hostname === 'mainnet.helius-rpc.com') return Response.json({ jsonrpc: '2.0', id: 1,
        result: { context: { slot: 10 }, value: [
          { owner: spl, executable: false, data: { parsed: { type: 'mint', info: { isInitialized: true, supply: '10000', decimals: 0 } } } },
          ...wallets.map(() => owner),
        ] } });
      if (endpoint === 'top_holders') return Response.json({ data: { id: 'solana_' + mint,
        attributes: { last_updated_at: iso(cutoff), holders: wallets.map((address, i) => ({ rank: i + 1, address, amount: '100' })) } } });
      if (endpoint === 'transfers') return Response.json({ data: [{ id: 'transfer', attributes: {
        token_address: mint, decimals: 0, amount_raw: '100', block_timestamp: iso(acquired), block_number: 12, tx_hash: 'swap',
        direction: 'in', from_address: other, to_address: address,
      } }], meta: { next_cursor: null } });
      if (endpoint === 'trades') return Response.json({ data: Number(url.searchParams.get('from')) === acquired
        ? [{ id: 'trade', attributes: { tx_hash: 'swap', block_timestamp: iso(acquired), tx_from_address: address,
          to_token_address: mint, to_token_amount: '100', volume_in_usd: '150' } }] : [], meta: { next_cursor: null } });
      if (endpoint === 'balances') {
        const page = Number(url.searchParams.get('page'));
        const balances = Array.from({ length: page < 5 ? 100 : 1 }, (_, i) => {
          const n = 256 + (page - 1) * 100 + i;
          return { address: '1'.repeat(30) + alphabet[Math.floor(n / 58)] + alphabet[n % 58], network: 'solana',
            coin_id: 'fixture', coingecko_coin_id: 'fixture', symbol: 'FIX', balance_raw: '2', decimals: 0,
            price_usd: 2, value_usd: 4, total_reserve_in_usd: 20_000 };
        });
        return Response.json({ data: { attributes: { wallet_address: address, total_holdings: 401, balances } } });
      }
      return Response.json({ data: { id: 'solana_' + mint, attributes: { address: mint, normalized_total_supply: '10000' } } });
    };
    let background: Promise<void> | undefined;
    const run = handler({ key: 'fixture', helius: 'fixture', mode: 'public' }, database,
      (work) => { background = work; }, request);
    const started = await run(new Request('https://local.example/?mint=' + mint, { method: 'POST' }));
    expect(started.status).toBe(202);
    await vi.runAllTimersAsync();
    await background;
    const [, , result, diagnostics, terminal] = publish.mock.lastCall!;
    expect(terminal).toBe(true);
    expect(result).toMatchObject({ count: 30, methodology: 3 });
    expect(diagnostics.coreMs).toBeLessThan(3000);
    expect(diagnostics.elapsedMs).toBeLessThan(60_000);
    if (sharedCap === Infinity) {
      const firstBalance = ordering.indexOf('balances');
      expect(ordering.slice(0, firstBalance).filter((label) => label === 'trades')).toHaveLength(30);
      expect(ordering.slice(0, firstBalance).filter((label) => label === 'transfers')).toHaveLength(30);
      expect(result).toMatchObject({ investigated: 30, behavior: { organic: 30, insufficient: 0 }, portfolio: { count: 30 } });
      expect(diagnostics.probes.unresolved).toEqual([]);
      expect(reservations).toBeGreaterThan(150);
    } else {
      expect(result.investigated).toBeLessThan(30);
      expect(result.behavior).toMatchObject({ insufficient: 30 });
      expect(diagnostics.probes.unresolved).toHaveLength(30);
      expect(diagnostics.probes.unresolved.some(({ reasons }: { reasons: string[] }) => reasons.includes('lease_lost'))).toBe(true);
      expect(reservations).toBe(sharedCap);
    }
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  { scenario: 'empty', expected: 'empty_ranked_response', rankCalls: [true, false], rpc: 0 },
  { scenario: 'young', expected: 'holders_not_indexed_yet', rankCalls: [true, false], rpc: 0 },
  { scenario: 'invalid', expected: 'invalid_ranked_response', rankCalls: [true], rpc: 0 },
  { scenario: 'no eligible', expected: 'no_verified_eligible_holders', rankCalls: [true], rpc: 1 },
  { scenario: 'fallback', expected: null, rankCalls: [true, false], rpc: 1 },
  { scenario: 'direct', expected: null, rankCalls: [true], rpc: 1 },
])('only publishes a nonempty Holder universe ($scenario)', async ({ scenario, expected, rankCalls, rpc }) => {
  vi.useFakeTimers({ now: cutoff * 1000 });
  try {
    const publish = vi.fn().mockResolvedValue(true);
    const seen: boolean[] = [];
    let calls = 0;
    const db = {
      claim: async () => ({ lease: 'fixture' }), reserve: async () => 'ok', publish,
      swaps: async () => [], wallets: async () => [], portfolios: async () => new Map(),
      metadata: async () => undefined, savePortfolios: async () => {}, putWallet: async () => {},
      launch: async () => scenario === 'young' ? cutoff - 60 : null,
    } as unknown as HolderDatabase;
    const fetchProvider: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.hostname === 'mainnet.helius-rpc.com') {
        calls++;
        return Response.json({ jsonrpc: '2.0', id: 1, result: { context: { slot: 1 }, value: [
          { owner: spl, executable: false, data: { parsed: { type: 'mint', info: { isInitialized: true, supply: '10000', decimals: 0 } } } },
          owner,
        ] } });
      }
      if (url.pathname.endsWith('/top_holders')) {
        const pnl = url.searchParams.get('include_pnl_details') === 'true';
        seen.push(pnl);
        const holders = scenario === 'invalid' ? null : scenario === 'no eligible' || scenario === 'direct' || (scenario === 'fallback' && !pnl)
          ? [{ rank: 1, address: wallet, amount: '100', ...(scenario === 'no eligible' && { label: 'Exchange custody' }) }] : [];
        return Response.json({ data: { id: 'solana_' + mint, attributes: { last_updated_at: iso(cutoff), holders } } });
      }
      if (url.pathname.endsWith('/balances')) return Response.json({ data: { attributes: { wallet_address: wallet, total_holdings: 0, balances: [] } } });
      return Response.json({ data: [], meta: { next_cursor: null } });
    };
    let background: Promise<void> | undefined;
    const run = handler({ key: 'fixture', helius: 'fixture', mode: 'public' }, db,
      (work) => { background = work; }, fetchProvider);
    const response = await run(new Request('https://local.example/?mint=' + mint, { method: 'POST' }));
    expect(response.status).toBe(202);
    await vi.runAllTimersAsync();
    await background;
    expect(seen).toEqual(rankCalls);
    expect(calls).toBe(rpc);
    if (expected) {
      expect(publish).toHaveBeenCalledTimes(1);
      expect(publish.mock.lastCall).toMatchObject([mint, 'fixture', { status: 'unavailable', reason: expected }, { probes: { failure: expected } }, true]);
    } else {
      expect(publish.mock.calls.every(([, , result]) => result.status === 'ready' && result.count === 1)).toBe(true);
      expect(publish.mock.lastCall?.[4]).toBe(true);
    }
  } finally { vi.useRealTimers(); }
});
