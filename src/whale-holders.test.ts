import { describe, expect, it, vi } from 'vitest';
import { readWhaleSnapshot, sampledWhaleEvidence } from '../supabase/functions/_shared/whale-holders.ts';

const mint = 'ARoQ64qVWbLVeCHm87vg6YucgN6UCq7k15UoHMv5pump';
const system = '11111111111111111111111111111111';
const spl = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const token2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const pool = 'DPAESVhGxr3ZMFfBQrS5VdWAwAL1AtUuQNoHJxnRXZYX';
const wallets = ['DKtCHXT1X3P9ZqSSRVsntxwZJNkXsdtmVtyisuQM1D9J',
  'AEdnzgqMSSR8pqQgSFuULQSHaJEodbmCzZ6HyuzYDygk', 'Ab9ZWCGNCdHMNTBrPj5R6MJU1NMst6YnRFgGxRyQvfP4',
  'Gkb9H6dWPrarMaFPRmDyR7CvoeEYdEb2eosmVAuQjXap', 'BL4xB2d6PEb6MREfj2GdXJVfAQC3SHNEFkoTNWMxdmmg',
  'Dvyho7XS4iFMEXLiYvjcecGG6kaRbwhSy8CxUHWKfn9d'];
const keys = Array.from({ length: 10 }, (_, i) => '1'.repeat(31) + '23456789AB'[i]);
const wrap = (value: unknown[], slot: number) => ({ context: { slot }, value });
const account = (owner: string, program = spl, token = mint, amount = '21') =>
  ({ owner: program, executable: false, data: { parsed: { type: 'account', info: {
    mint: token, owner, state: 'initialized', tokenAmount: { amount },
  } } } });

const mintRow = (program: string) => ({ owner: program, data: { parsed: { type: 'mint', info: { isInitialized: true } } } });

async function evidence(program = spl, labelTime: string | null = null) {
  const rpc = vi.fn()
    .mockResolvedValueOnce(wrap(keys.map((address) => ({ address })), 10))
    .mockResolvedValueOnce(wrap([
      mintRow(program), ...wallets.map((key) => account(key, program)), account(wallets[0], program, mint, '9007199254740993'),
      account(pool, program), account(system, program), account(wallets[0], program === spl ? token2022 : spl),
    ], 11))
    .mockImplementationOnce(async (_method: string, [addresses]: [string[]]) =>
      wrap(addresses.map(() => ({ owner: system, executable: false, space: 0 })), 12));
  const holderLabels = labelTime === 'missing' ? undefined : { data: { attributes: {
    last_updated_at: labelTime, holders: [{ address: wallets[5], label: 'Exchange custody' }],
  } } };
  const snapshot = await readWhaleSnapshot(rpc, mint, Promise.resolve(holderLabels), () => 1000.1);
  return { snapshot, rpc };
}

describe('finalized Whale scope', () => {
  it.each([spl, token2022])('resolves mint program %s, aggregates raw amounts, and excludes ineligible accounts', async (program) => {
    const { snapshot, rpc } = await evidence(program);
    expect(snapshot).toMatchObject({ capturedAt: 1001, returned: 10, excluded: 2, unresolved: 2, slot: 11 });
    expect(snapshot?.members).toHaveLength(5);
    expect(snapshot?.members[0]).toEqual({ wallet: wallets[0], amount: '9007199254741014', accounts: [keys[0], keys[6]] });
    expect(rpc.mock.calls.map(([method]) => method)).toEqual(['getTokenLargestAccounts', 'getMultipleAccounts', 'getMultipleAccounts']);
    expect(rpc.mock.calls[2][1][1]).toMatchObject({ minContextSlot: 11, commitment: 'finalized' });
  });

  it('only uses compatible fresh captures and avoids exact ranks even with a full candidate batch', async () => {
    const { snapshot } = await evidence();
    const assess = (cutoff: number, now: number, exclusions = new Set<string>(), live = false) =>
      sampledWhaleEvidence(snapshot, cutoff, now, exclusions, live);
    expect(assess(1000, 1001).status).toBe('unavailable');
    expect(assess(971, 1001, undefined, true)).toMatchObject({ status: 'partial', timing: 'after_cutoff' });
    expect(assess(970, 1001, undefined, true).status).toBe('unavailable');
    expect(assess(970, 1001).status).toBe('unavailable');
    expect(assess(1000, 1301, undefined, true).status).toBe('unavailable');
    expect(assess(1001, 1001)).toMatchObject({ status: 'partial', wallets: new Set(wallets.slice(0, 5)) });
    expect(assess(1001, 1300).status).toBe('partial');
    expect(assess(1001, 1301).status).toBe('unavailable');
    expect(assess(1001, 1001, new Set([keys[6]]))).toMatchObject({ status: 'unavailable', excluded: 4 });
  });


  it('handles missing label service and conservatively withholds positively flagged custody', async () => {
    const unlabeled = await evidence(spl, 'missing');
    const staleLabels = await evidence(spl, '1970-01-01T00:00:01Z');
    expect(unlabeled.snapshot).toMatchObject({ excluded: 2, unresolved: 1 });
    expect(unlabeled.snapshot?.members).toHaveLength(6);
    expect(staleLabels.snapshot?.members.map(({ wallet }) => wallet)).not.toContain(wallets[5]);
    expect(staleLabels.snapshot?.unresolved).toBe(2);
  });

  it('rejects missing lists or account reads from a lower slot', async () => {
    const malformed = vi.fn().mockResolvedValueOnce(wrap([{ address: keys[0] }], 10))
      .mockResolvedValueOnce(wrap([mintRow(spl), account(wallets[0])], 9));
    expect(await readWhaleSnapshot(malformed, mint, Promise.resolve(null))).toBeNull();
    expect(await readWhaleSnapshot(async () => null, mint, Promise.resolve(null))).toBeNull();
  });
});
