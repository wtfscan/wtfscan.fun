import { describe, expect, it, vi } from 'vitest';
import { classifyFresh, freshSeconds, lookupFresh, type FreshEvidence, type FreshRead } from '../supabase/functions/_shared/fresh-wallets.ts';
import { freshSource, type FreshStore } from '../supabase/functions/analysis/fresh.ts';
import { createFlowEngine, type FreshSource } from '../supabase/functions/_shared/capital-flow.ts';
import { iso } from '../supabase/functions/_shared/trades.ts';

const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function address(seed: number) {
  let value = 0n;
  for (let i = 0; i < 32; i++) value = value * 256n + BigInt((seed * 31 + i * 7 + 1) % 256);
  let out = '';
  while (value > 0n) { out = alphabet[Number(value % 58n)] + out; value /= 58n; }
  return out;
}
const sig = (n: number) => alphabet[n % 58].repeat(87);
const cutoff = Date.parse('2026-12-11T00:00:00Z') / 1000;
const wallet = address(1);
const funder = address(2);

function body(time: number, opts: { pre?: number; post?: number; inKeys?: boolean; signer?: boolean; err?: unknown; signature?: string; who?: string } = {}) {
  const keys = [{ pubkey: funder, signer: true }, ...(opts.inKeys === false ? [] : [{ pubkey: opts.who ?? wallet, signer: opts.signer ?? false }])];
  return { blockTime: time, slot: 300_000_000 + time % 1000, transaction: { signatures: [opts.signature ?? sig(1)], message: { accountKeys: keys } },
    meta: { err: opts.err ?? null, preBalances: [5e9, opts.pre ?? 0], postBalances: [4e9, opts.post ?? 1e8], preTokenBalances: [], postTokenBalances: [] } };
}
function rpc(first: unknown, before: unknown = []) {
  return vi.fn<FreshRead>(async (method) => method === 'getTransactionsForAddress' ? { data: first === undefined ? [] : [first] } : before);
}

describe('Fresh Wallet methodology', () => {
  it('admits only corroborated first activity within seven days, in at most two reads', async () => {
    const read = rpc(body(cutoff - 3 * 86_400));
    const evidence = await lookupFresh(read, wallet, cutoff, cutoff + 5);
    expect(evidence).toMatchObject({ state: 'indexed', corroborated: true, reason: 'corroborated', time: cutoff - 3 * 86_400,
      signature: sig(1), scope: { signer: false, native: true, token: false } });
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[0][1][1]).toMatchObject({ sortOrder: 'asc', limit: 1, commitment: 'finalized',
      filters: { status: 'succeeded', tokenAccounts: 'balanceChanged' } });
    expect(read.mock.calls[1]).toEqual(['getSignaturesForAddress', [wallet, { before: sig(1), limit: 1, commitment: 'finalized' }]]);
    expect(classifyFresh(evidence, cutoff)).toBe('fresh');
  });

  it('excludes on older qualifying activity with one read and keeps every ambiguity unknown', async () => {
    const older = rpc(body(cutoff - freshSeconds - 1));
    const excluded = await lookupFresh(older, wallet, cutoff, cutoff);
    expect(older).toHaveBeenCalledTimes(1);
    expect(classifyFresh(excluded, cutoff)).toBe('older');
    const cases: [FreshRead, FreshEvidence['reason']][] = [
      [rpc(undefined), 'no_indexed_activity'],
      [rpc(body(cutoff - 86_400, { pre: 5 })), 'prior_balance'],
      [rpc(body(cutoff - 86_400), [{ signature: sig(2) }]), 'earlier_direct_reference'],
      [rpc(body(cutoff - 86_400), null), 'corroboration_unavailable'],
      [rpc(body(cutoff + 60)), 'after_cutoff'],
      [rpc(body(cutoff - 86_400, { pre: 7, post: 7 })), 'not_qualifying'],
      [rpc(body(cutoff - 86_400, { err: { InstructionError: [] } })), 'invalid_response'],
      [rpc(body(cutoff - 86_400, { inKeys: false })), 'not_qualifying'],
      [vi.fn<FreshRead>(async () => { throw new Error('down'); }), 'provider_failure'],
      [vi.fn<FreshRead>(async () => null), 'provider_failure'],
    ];
    for (const [read, reason] of cases) {
      const evidence = await lookupFresh(read, wallet, cutoff, cutoff);
      expect(evidence.reason).toBe(reason);
      expect(classifyFresh(evidence, cutoff)).toBe('unknown');
    }
  });

  it('computes membership against each cutoff from one stored timestamp', () => {
    const stored = { state: 'indexed' as const, time: cutoff - freshSeconds, corroborated: true };
    expect(classifyFresh(stored, cutoff)).toBe('fresh'); // inclusive boundary
    expect(classifyFresh(stored, cutoff + 1)).toBe('older');
    expect(classifyFresh(stored, cutoff - freshSeconds - 1)).toBe('unknown');
    expect(classifyFresh({ ...stored, corroborated: false }, cutoff)).toBe('unknown');
    expect(classifyFresh({ ...stored, corroborated: false }, cutoff + 10 * 86_400)).toBe('older');
    expect(classifyFresh(undefined, cutoff)).toBe('unknown');
  });
});

function memoryStore(rows: FreshEvidence[] = [], permits: string[] = []) {
  const stored = new Map(rows.map((row) => [row.wallet, row]));
  const leases = new Map<string, number>();
  const store = {
    read: vi.fn(async (wallets: string[]) => wallets.flatMap((w) => stored.has(w) ? [stored.get(w)!] : [])),
    lease: vi.fn(async (w: string) => leases.has(w) ? null : (leases.set(w, 0), 'lease-' + w)),
    reserve: vi.fn(async (w: string) => {
      const used = leases.get(w)!;
      if (used >= 2) return 'lease_lost';
      const permit = permits.shift() ?? 'ok';
      if (permit === 'ok') leases.set(w, used + 1);
      return permit;
    }),
    finish: vi.fn(async (w: string, _l: string, evidence: FreshEvidence | null) => {
      leases.delete(w);
      if (evidence) stored.set(w, evidence);
      return true;
    }),
    suspend: vi.fn(async () => true),
  } satisfies FreshStore;
  return { store, stored };
}
const helius = (handler: (method: string, params: unknown[]) => unknown, status = 200) => vi.fn<typeof fetch>(async (_input, init) => {
  const { method, params } = JSON.parse(String(init!.body));
  return Response.json({ jsonrpc: '2.0', id: 1, result: handler(method, params) }, { status });
});

describe('search-first Fresh enrichment', () => {
  const candidates = Array.from({ length: 10 }, (_, i) => ({ wallet: address(10 + i), volumeUsd: 100 - i, classified: i === 0 }));

  it('reuses cache and older evidence, then inspects at most six unclassified wallets by volume', async () => {
    const cachedRow = await lookupFresh(rpc(body(cutoff - 9 * 86_400, { who: candidates[1].wallet })), candidates[1].wallet, cutoff, cutoff);
    const { store, stored } = memoryStore([cachedRow]);
    const request = helius((method, params) => method === 'getTransactionsForAddress'
      ? { data: [body(cutoff - 86_400, { signature: sig(5), who: (params as string[])[0] })] } : []);
    const source = freshSource(store, 'key', Date.now() + 10_000, false, request);
    const result = await source(candidates, new Set([candidates[2].wallet]), cutoff);
    expect(result).toMatchObject({ cacheHits: 1, lookups: 6, selected: 6 });
    expect(store.lease.mock.calls.map(([w]) => w)).toEqual(candidates.slice(3, 9).map(({ wallet }) => wallet));
    expect(request).toHaveBeenCalledTimes(12);
    expect(result.classes.get(candidates[1].wallet)).toBe('older');
    expect([...result.classes.values()].filter((c) => c === 'fresh')).toHaveLength(6);
    expect(stored.size).toBe(7);

    // A second analysis reuses every stored row with no provider request.
    request.mockClear();
    const again = await freshSource(store, 'key', Date.now() + 10_000, false, request)(candidates.slice(3, 9), new Set(), cutoff + 60);
    expect(again).toMatchObject({ cacheHits: 6, lookups: 0 });
    expect(request).not.toHaveBeenCalled();
  });

  it('waits for rate-limited slots, caches nothing on refusal and suspends after a 429', async () => {
    const one = [{ wallet: address(40), volumeUsd: 5, classified: false }];
    const limited = memoryStore([], ['rate_limited', 'ok', 'daily_budget_exhausted']);
    const request = helius((method) => method === 'getTransactionsForAddress' ? { data: [body(cutoff - 86_400, { who: one[0].wallet })] } : []);
    const refused = await freshSource(limited.store, 'key', Date.now() + 10_000, false, request)(one, new Set(), cutoff);
    expect(request).toHaveBeenCalledTimes(1);
    expect(limited.store.reserve).toHaveBeenCalledTimes(3);
    expect(refused.classes.has(one[0].wallet)).toBe(false); // the engine treats a missing class as unknown
    expect(limited.stored.size).toBe(0);

    const throttled = memoryStore();
    const rejected = helius(() => null, 429);
    await freshSource(throttled.store, 'key', Date.now() + 10_000, false, rejected)(
      [...one, { wallet: address(41), volumeUsd: 4, classified: false }, { wallet: address(42), volumeUsd: 3, classified: false }], new Set(), cutoff);
    expect(throttled.store.suspend).toHaveBeenCalled();
    expect(rejected.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it('skips lookups for cache-only samples, missing keys and leased wallets', async () => {
    const { store } = memoryStore();
    const request = helius(() => ({ data: [] }));
    expect(await freshSource(store, 'key', Date.now() + 10_000, true, request)(candidates, new Set(), cutoff)).toMatchObject({ lookups: 0 });
    expect(await freshSource(store, '', Date.now() + 10_000, false, request)(candidates, new Set(), cutoff)).toMatchObject({ lookups: 0 });
    store.lease.mockResolvedValue(null);
    expect(await freshSource(store, 'key', Date.now() + 10_000, false, request)(candidates, new Set(), cutoff)).toMatchObject({ lookups: 0 });
    expect(request).not.toHaveBeenCalled();
  });
});

describe('Fresh cohort in the flow engine', () => {
  const mint = 'A'.repeat(32);
  const quote = 'B'.repeat(32);
  const [freshA, freshB, early, plain] = [address(60), address(61), address(62), address(63)];
  const swap = (id: string, time: number, w: string, buy: boolean, usd: number) => ({ id, attributes: { block_timestamp: iso(time),
    tx_hash: 'H'.repeat(88), tx_from_address: w, pool_address: 'E'.repeat(32), kind: buy ? 'sell' : 'buy',
    from_token_address: buy ? quote : mint, to_token_address: buy ? mint : quote, volume_in_usd: usd } });
  const rows = [swap('1', cutoff - 600, freshA, true, 300), swap('2', cutoff - 300, freshA, false, 100),
    swap('3', cutoff - 200, freshB, false, 50), swap('4', cutoff - 100, early, true, 40), swap('5', cutoff - 50, plain, true, 10)];

  it('applies Fresh below higher-priority groups and counts every swap once', async () => {
    const request = vi.fn<typeof fetch>(async (input) => new URL(String(input)).pathname.includes('/wallets/')
      ? Response.json({ data: [], meta: { next_cursor: null } }) : Response.json({ data: rows, meta: { next_cursor: null } }));
    const engine = createFlowEngine({ apiKey: 'fixture', now: () => cutoff, request, skipHolderLookup: true, limits: { requestSpacingMs: 0 } });
    const analysis = await engine.begin({ mint, window: '15M', asOf: cutoff });
    const seen: string[] = [];
    const source: FreshSource = async (candidates) => {
      seen.push(...candidates.filter(({ classified }) => !classified).map(({ wallet }) => wallet));
      return { classes: new Map([[freshA, 'fresh'], [freshB, 'fresh'], [early, 'fresh'], [plain, 'unknown']]), cacheHits: 0, lookups: 3, selected: 3 };
    };
    const result = await analysis.enrich(false, Promise.resolve({ tradingStart: cutoff - 5000, wallets: [early], windowSeconds: 600 }), undefined, source);
    expect(seen).not.toContain(early);
    expect(result.cohorts.fresh).toMatchObject({ buyUsd: 300, sellUsd: 150, buyTrades: 1, sellTrades: 2 });
    expect(result.cohorts.early_buyers.buyUsd).toBe(40);
    expect(result.wallets.find(({ wallet }) => wallet === early)).toMatchObject({ primary: 'early_buyers', secondary: ['fresh'] });
    const sum = (key: 'buyUsd' | 'sellUsd') => Object.values(result.cohorts).reduce((total, flow) => total + flow[key], 0);
    expect([sum('buyUsd'), sum('sellUsd')]).toEqual([result.totals.buyUsd, result.totals.sellUsd]);
    expect(result.evidence.fresh).toMatchObject({ status: 'checked', identified: 3, unknown: 1, older: 0 });
    const { groups } = analysis.timeline(result.wallets);
    expect(groups!.fresh.reduce((t, [buy, sell]) => [t[0] + buy, t[1] + sell], [0, 0])).toEqual([300, 150]);
    expect(result.coverage.classifiedBuyShare).toBeCloseTo(340 / 350);
  });
});
