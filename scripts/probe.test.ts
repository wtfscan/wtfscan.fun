import { describe, expect, it, vi } from 'vitest';
import { client, paginate, type Get } from '../supabase/functions/_shared/coingecko.ts';
import { parseTrade, summarizeTrades } from '../supabase/functions/_shared/trades.ts';
import { holderSnapshot } from '../supabase/functions/_shared/inspect.ts';
import { launch } from '../supabase/functions/_shared/discovery.ts';

const mint = 'A'.repeat(32);
const quote = 'B'.repeat(32);
const wallet = 'C'.repeat(32);
const signature = 'D'.repeat(88);
const time = Date.parse('2026-12-04T12:00:00Z') / 1_000;

function swap(id: string | undefined, attributes: Record<string, unknown> = {}) {
  return {
    id,
    attributes: {
      tx_hash: signature,
      tx_from_address: wallet,
      block_timestamp: '2026-12-04T12:00:00Z',
      kind: 'sell',
      from_token_address: quote,
      to_token_address: mint,
      volume_in_usd: '20.50',
      ...attributes,
    },
  };
}

describe('live payload regressions', () => {
  it('retains reported negative graduation progress as evidence without treating it as valid', () => {
    expect(launch({ completed: false, graduation_percentage: -62.9 }))
      .toMatchObject({ completed: false, progress: null, reportedProgress: -62.9 });
    expect(launch({ completed: true, graduation_percentage: 100 })).toMatchObject({ progress: 100 });
  });

  it('distinguishes an explicit empty holder snapshot from unavailable data', () => {
    expect(holderSnapshot({ data: { attributes: { holders: [] } } }, [])).toMatchObject({ state: 'empty', received: 0 });
    expect(holderSnapshot({ data: null }, [])).toMatchObject({ state: 'unavailable', received: 0 });
  });

  it('returns holder percentages and identifies known pools by address', () => {
    const body = { data: { attributes: { holders: [
      { rank: 1, address: wallet, percentage: '9.1345', label: null },
      { rank: 28, address: quote, percentage: '0.5', label: 'LP' },
    ] } } };
    expect(holderSnapshot(body, [quote]).rows).toMatchObject([
      { address: wallet, percentage: 9.1345, matchesKnownPool: false },
      { address: quote, percentage: 0.5, matchesKnownPool: true },
    ]);
  });
});

describe('Solana swaps', () => {
  it('derives direction from mint legs when provider kind differs', () => {
    const trade = parseTrade(swap('one'), mint);
    expect(trade).toMatchObject({ direction: 'buy', reportedKind: 'sell', wallet, signature, timestamp: time, usd: 20.5 });
    expect(parseTrade(swap('two', { from_token_address: mint, to_token_address: quote }), mint).direction).toBe('sell');
    expect(parseTrade(swap('three', { from_token_address: mint, to_token_address: mint }), mint).direction).toBeNull();
  });

  it('preserves distinct swaps in one transaction and tracks unattributed volume', () => {
    const first = swap('one');
    const rows = [
      first, first,
      swap('two', { from_token_address: mint, to_token_address: quote, volume_in_usd: '5' }),
      swap('three', { tx_from_address: null, volume_in_usd: '10' }),
      swap('four', { volume_in_usd: 'garbage' }),
      swap('five', { from_token_address: mint, volume_in_usd: '3' }),
      swap(undefined),
    ];
    const { summary } = summarizeTrades({ rows, pages: 2, termination: 'last_page' }, mint, time - 300, time);
    expect(summary).toMatchObject({
      rawTradeCount: 7, tradeCount: 5, duplicateRows: 1, uniqueWalletCount: 1,
      buyUsd: 30.5, sellUsd: 5, netUsd: 25.5, unknownBuyUsd: 10, excludedUsd: 3,
      missingFields: { id: 1, wallet: 1, usd: 1, direction: 1 },
      topWallets: [{ wallet, netUsd: 15.5 }],
      estimatedHistoryCredits: { exact: 2 },
    });
  });

  it('excludes conflicting identifiers and rows outside the requested bounds', () => {
    const rows = [swap('conflict'), swap('conflict', { volume_in_usd: '1' }), swap('old', { block_timestamp: '2026-12-04T11:00:00Z' })];
    const { summary } = summarizeTrades({ rows, pages: 4, termination: 'page_cap' }, mint, time - 300, time);
    expect(summary).toMatchObject({ tradeCount: 0, conflictingIds: 1, outOfBounds: 1, estimatedHistoryCredits: { lowerBound: 5 } });
  });
});

describe('CoinGecko cursor pagination', () => {
  it('passes absolute bounds and the opaque cursor unchanged and stops at null', async () => {
    const get = vi.fn<Get>()
      .mockResolvedValueOnce({ data: [swap('one')], meta: { next_cursor: 'opaque+/==' } })
      .mockResolvedValueOnce({ data: [swap('two')], meta: { next_cursor: null } });
    const query = { from: time - 300, to: time };
    const result = await paginate(get, 'range', '/trades/range', query, 4);
    expect(result).toMatchObject({ pages: 2, termination: 'last_page' });
    expect(get).toHaveBeenNthCalledWith(2, 'range', '/trades/range', { ...query, per_page: 300, cursor: 'opaque+/==' });
  });

  it('does not treat a repeated cursor or missing cursor as complete', async () => {
    const loop = async () => ({ data: [], meta: { next_cursor: 'repeat' } });
    expect(await paginate(loop, 'range', '/range', {}, 4)).toMatchObject({ pages: 2, termination: 'repeated_cursor' });
    expect(await paginate(async () => ({ data: [] }), 'range', '/range', {}, 4)).toMatchObject({ pages: 1, termination: 'missing_cursor' });
  });
});

describe('CoinGecko request budget', () => {
  it('retries a successful response whose body timed out', async () => {
    vi.useFakeTimers();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(AbortSignal.abort());
    try {
      const interrupted = new Response();
      vi.spyOn(interrupted, 'json').mockRejectedValueOnce(new Error('interrupted body'));
      const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(interrupted).mockResolvedValueOnce(Response.json({ data: [] }));
      const api = client('fixture-key', 148, async () => {}, fetcher);
      const pending = api.get('range', '/range');
      await vi.advanceTimersByTimeAsync(1_001);
      expect(await pending).toEqual({ data: [] });
      expect(api.report()).toMatchObject({
        totalM0Attempts: 150,
        attempts: [{ status: 200, error: 'response_body_timeout' }, { status: 200 }],
      });
    } finally {
      timeout.mockRestore();
      vi.useRealTimers();
    }
  });

  it('records the last attempt before sending and refuses the next request', async () => {
    const record = vi.fn(async () => {});
    const fetcher = vi.fn<typeof fetch>(async () => {
      expect(record).toHaveBeenCalledTimes(1);
      return Response.json([{ id: 'test' }]);
    });
    const api = client('fixture-key', 149, record, fetcher);
    expect(await api.get('markets', '/coins/markets')).toEqual({ data: [{ id: 'test' }] });
    expect(await api.get('second', '/key')).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(api.report()).toMatchObject({ attempted: 1, totalM0Attempts: 150, estimatedCredits: 1, stop: 'attempt_budget_exhausted' });
  });

  it('stops on authentication failure without retaining the response message', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      status: { error_code: 10010, error_message: 'fixture-key' },
    }, { status: 401 }));
    const api = client('fixture-key', 0, async () => {}, fetcher);
    await api.get('usage', '/key');
    await api.get('discovery', '/onchain/networks/solana/new_pools');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(api.report()).toMatchObject({ attempted: 1, estimatedCredits: 0, stop: 'authentication' });
    expect(JSON.stringify(api.report())).not.toContain('fixture-key');
  });

  it('honors Retry-After, counts the retry and stops on persistent rate limiting', async () => {
    vi.useFakeTimers();
    try {
      const record = vi.fn(async () => {});
      const fetcher = vi.fn<typeof fetch>(async () => Response.json({}, {
        status: 429, headers: { 'retry-after': '3' },
      }));
      const api = client('fixture-key', 0, record, fetcher);
      const pending = api.get('range', '/range');
      await vi.advanceTimersByTimeAsync(2_999);
      expect(fetcher).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2);
      await pending;
      expect(record).toHaveBeenCalledTimes(2);
      expect(api.report()).toMatchObject({ attempted: 2, estimatedCredits: 0, stop: 'persistent_rate_or_quota' });
    } finally {
      vi.useRealTimers();
    }
  });
});
