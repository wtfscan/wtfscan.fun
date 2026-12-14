// TASK-045: launch proofs for Pump.fun creates through a launcher's CPI and for Raydium LaunchLab, from finalized
// transactions retained offline (Helius getTransactionsForAddress, oldest first), plus fail-closed variants.
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { flatten, launchLabPool, structuredLaunchProof } from '../supabase/functions/early-buyers-worker/launch.ts';
import { deriveCurve, historyLaunchProof } from '../supabase/functions/early-buyers-worker/pump.ts';
import { verifyCandidate } from '../supabase/functions/early-buyers-worker/verify.ts';
import { verifyIndexedBuyers } from '../supabase/functions/analysis/early-buyers.ts';

type Tx = { slot: number; blockTime: number; transaction: { signatures: string[]; message: { accountKeys: { pubkey: string; signer: boolean }[];
  instructions: Record<string, unknown>[] } }; meta: { err: unknown; innerInstructions: { index: number; instructions: Record<string, unknown>[] }[];
  postTokenBalances: { accountIndex: number; mint: string; owner: string }[] } };
const load = (name: string) => JSON.parse(readFileSync(new URL('../tests/fixtures/' + name, import.meta.url), 'utf8')) as { data: Tx[] };
const mooncat = { mint: 'HrXVHg2C2ckdaKtVL9N1Ls8BjTi5v9gkV4XhXErcETCH', curve: 'DDBCfHyxh3uuvdD6LbtMNeiSgmZPKSJYQSfWvbzMQ5yu',
  launcher: 'EtchyCPrSYXREi3j2GpLuKH5vwL3pE2XYopH9UMsjVdb', wallet: '4xY9T1Q7foJzJsJ6YZDSsfp9zkzeZsXnxd45SixduMmr',
  history: () => load('task045-mooncat-curve-history.json').data };
const merkle = { mint: 'HHUW3cWCeKFRZu754hpiL5K954pFLp3HXrmqhrypiTEB', pool: 'FHqeTPLk7WK6W7egta7hB8Qxd8UN8Eb9QQAXZxy6Tcx',
  vault: 'GL3KsDkWdqHLFwN1dczuj2tYaSxKHD9UiMZgMspktCf7', wallet: 'HnkES74cYfnWn2NRBbD6t5h4Gjim24bB9n5hYuiDTBUM',
  quote: 'So11111111111111111111111111111111111111112', history: () => load('task045-merkle-mint-history.json').data };
const pump = (history: unknown[]) => structuredLaunchProof(history, mooncat.mint, 'pump', mooncat.curve, 'oldest_curve_history');
const lab = (history: unknown[]) => structuredLaunchProof(history, merkle.mint, 'raydium-launchlab', null, 'oldest_mint_history');
const fromHex = (hex: string) => {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = BigInt('0x' + hex);
  let value = '';
  for (; n > 0n; n /= 58n) value = alphabet[Number(n % 58n)] + value;
  return value;
};
const inner = (tx: Tx) => tx.meta.innerInstructions.flatMap(({ instructions }) => instructions);

/** Indexed swaps for the first ten minutes: the launch buy first, then later buyers. */
function swaps(proof: { trading_start: number; launch_slot: number; launch_signature: string; launch_wallet: string; curve: string },
  mint: string, dex: string, buyers: string[]) {
  const row = (index: number, wallet: string, signature: string, offset: number) => ({ id: 'swap-' + index, attributes: {
    block_number: proof.launch_slot + offset, block_timestamp: new Date((proof.trading_start + offset) * 1000).toISOString(),
    tx_hash: signature, tx_from_address: wallet, pool_address: proof.curve, pool_dex: dex,
    from_token_address: merkle.quote, to_token_address: mint, from_token_amount: '1', to_token_amount: '12', volume_in_usd: '8' } });
  return { data: [row(0, proof.launch_wallet, proof.launch_signature, 0),
    ...buyers.map((wallet, index) => row(index + 1, wallet, String(index + 1).repeat(88).slice(0, 88), 5 + index))], meta: { next_cursor: null } };
}

describe('TASK-045 launch proofs', () => {
  it('proves a Pump.fun create made through a launcher CPI (MOONCAT via Etch) from instruction structure', async () => {
    expect(await deriveCurve(mooncat.mint)).toBe(mooncat.curve);
    // The direct top-level proof cannot establish it, and fails closed as before.
    expect(historyLaunchProof(mooncat.history(), mooncat.mint, mooncat.curve)).toBeNull();
    expect(await pump(mooncat.history())).toEqual({
      curve: mooncat.curve, trading_start: 1796950897, launch_slot: 480010245,
      launch_signature: mooncat.history()[0].transaction.signatures[0], launch_wallet: mooncat.wallet,
      provenance: { provider: 'helius', commitment: 'finalized', discovery: 'oldest_curve_history', create: 'create_v2',
        buy: 'buy_exact_quote_in_v3', createIndex: 3, buyIndex: 12, tokenProgram: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
        transferAmount: '129821438103208', venue: 'pump', route: 'cpi', launcher: mooncat.launcher, proofVersion: 2 },
    });
  });

  it('proves a Raydium LaunchLab launch with derived pool, vault and authority (Merkle)', async () => {
    expect(await launchLabPool(merkle.mint, merkle.quote)).toBe(merkle.pool);
    expect(await lab(merkle.history())).toMatchObject({
      curve: merkle.pool, trading_start: 1796964438, launch_slot: 480073382, launch_wallet: merkle.wallet,
      provenance: { create: 'initialize_v2', buy: 'buy_exact_in', venue: 'raydium-launchlab', route: 'top_level',
        launcher: 'LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj', quoteMint: merkle.quote, transferAmount: '50000000010946', proofVersion: 2 },
    });
    // The other venue's rules never prove it.
    expect(await structuredLaunchProof(merkle.history(), merkle.mint, 'pump', await deriveCurve(merkle.mint), 'oldest_mint_history')).toBeNull();
    expect(await structuredLaunchProof(mooncat.history(), mooncat.mint, 'raydium-launchlab', null, 'oldest_mint_history')).toBeNull();
  });

  it('fails closed on malformed or ambiguous launch evidence', async () => {
    const variants: [string, (tx: Tx[]) => void][] = [
      ['failed transaction', (h) => { h[0].meta.err = { InstructionError: [0, 'Custom'] }; }],
      ['missing call depth', (h) => { delete inner(h[0])[0].stackHeight; }],
      ['skipped call depth', (h) => { inner(h[0])[0].stackHeight = 3; }],
      ['buyer is not a signer', (h) => { h[0].transaction.message.accountKeys.forEach((key) => { if (key.pubkey === mooncat.wallet) key.signer = false; }); }],
      ['tokens paid to another owner', (h) => { h[0].meta.postTokenBalances.forEach((balance) => { if (balance.owner === mooncat.wallet) balance.owner = mooncat.launcher; }); }],
      ['mint not initialized by the create', (h) => { h[0].meta.innerInstructions.forEach((trace) => {
        trace.instructions = trace.instructions.filter((ix) => (ix.parsed as { type?: string } | undefined)?.type !== 'initializeMint2'); }); }],
      ['vault movement before the buy', (h) => { const [trace] = h[0].meta.innerInstructions.filter(({ index }) => index === 4);
        trace.instructions.push({ programId: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', stackHeight: 2,
          parsed: { type: 'transferChecked', info: { source: '4usC2eG3NKpp1QjvJAcPwjUH1wZx5ADzpd7VqvTMXsxv', destination: mooncat.wallet,
            authority: mooncat.curve, mint: mooncat.mint, tokenAmount: { amount: '1' } } } }); }],
      ['a second create', (h) => { const message = h[0].transaction.message;
        message.instructions.splice(4, 0, inner(h[0]).find((ix) => ix.programId === '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P')!);
        h[0].meta.innerInstructions.forEach((trace) => { if (trace.index >= 4) trace.index++; }); }],
      ['slots out of order', (h) => { h[1].slot = h[0].slot - 1; h.reverse(); }],
      ['unplaceable inner trace', (h) => { h[0].meta.innerInstructions[0].index = 99; }],
    ];
    for (const [name, change] of variants) {
      const history = mooncat.history();
      change(history);
      expect(await pump(history), name).toBeNull();
    }
    expect(await pump(Array.from({ length: 9 }, () => mooncat.history()[0])), 'more than eight rows').toBeNull();
    // LaunchLab: a sell, or a create naming a pool that is not derived from (mint, quote), proves nothing.
    const insert = async (hex: string) => {
      const history = merkle.history();
      const buy = history[0].transaction.message.instructions[7];
      history[0].transaction.message.instructions.splice(7, 0, { ...buy, data: fromHex(hex + '0102030405060708') });
      history[0].meta.innerInstructions.forEach((trace) => { if (trace.index >= 7) trace.index++; });
      return lab(history);
    };
    expect(await insert('9527de9bd37c981a'), 'sell before the first buy').toBeNull();
    // An unrecognized LaunchLab instruction that moves no tokens does not decide the launch; the next buy still does.
    expect(await insert('0102030405060708'), 'unknown instruction without vault movement').toMatchObject({ launch_wallet: merkle.wallet });
    const forged = merkle.history();
    for (const ix of forged[0].transaction.message.instructions) {
      if (Array.isArray(ix.accounts)) ix.accounts = ix.accounts.map((account: string) => account === merkle.pool ? mooncat.curve : account);
    }
    expect(await lab(forged), 'underived pool').toBeNull();
    expect(flatten(merkle.history()[0])?.filter(({ depth }) => depth === 1)).toHaveLength(9);
  });

  it('verifies LaunchLab membership from a mint-only search with two history reads and the venue dex', async () => {
    const proof = (await lab(merkle.history()))!;
    const now = proof.trading_start + 2 * 86_400;
    const buyer = '9VPZXeW3cnponnzc8AUdWe4q6U7EC3yfWUomsgWWxknP';
    const rpc = vi.fn(async (_method: string, params: unknown[]) => ({ data: params[0] === merkle.mint ? merkle.history() : [] }));
    const save = vi.fn();
    const get = vi.fn(async () => swaps(proof, merkle.mint, 'raydium-launchlab', [buyer]));
    const outcome = await verifyCandidate({ mint: merkle.mint, hint: null, curve_hint: null, proof: null }, get, rpc, now, () => 10, save, () => 0);
    expect(outcome).toMatchObject({ status: 'verified', reason: 'complete_indexed', wallets: [merkle.wallet, buyer] });
    expect(rpc.mock.calls.map(([method, [address]]) => [method, address]))
      .toEqual([['getTransactionsForAddress', await deriveCurve(merkle.mint)], ['getTransactionsForAddress', merkle.mint]]);
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ curve: merkle.pool, provenance: expect.objectContaining({ venue: 'raydium-launchlab' }) }));
    // A stored LaunchLab proof is re-derived from its quote mint, so the retry is not a curve mismatch.
    const stored = { mint: merkle.mint, hint: proof.trading_start, curve_hint: merkle.pool, proof };
    expect(await verifyCandidate(stored, get, vi.fn(), now, () => 10, vi.fn())).toMatchObject({ status: 'verified' });
    // The launch buy must be indexed under the LaunchLab dex: a Pump.fun-labelled launch row proves nothing.
    const mislabeled = vi.fn(async () => swaps(proof, merkle.mint, 'pump-fun', [buyer]));
    expect(await verifyCandidate(stored, mislabeled, vi.fn(), now, () => 10, vi.fn()))
      .toMatchObject({ status: 'incomplete', reason: 'launch_membership_unconfirmed' });
    // An unproven mint history keeps the unsupported terminal reason with the observed venue.
    const none = vi.fn(async () => ({ data: [] }));
    const venue = vi.fn(async () => ({ data: [{ attributes: { address: merkle.pool, pool_created_at: '2026-12-11T04:47:18Z' },
      relationships: { base_token: { data: { id: 'solana_' + merkle.mint } }, dex: { data: { id: 'raydium-launchlab' } } } }] }));
    expect(await verifyCandidate({ mint: merkle.mint, hint: null, curve_hint: null, proof: null }, venue, none, now, () => 10, vi.fn()))
      .toEqual({ status: 'unsupported_launch', reason: 'unsupported_launch:raydium-launchlab:1796964438' });
    expect(none).toHaveBeenCalledTimes(2);
  });

  it('TASK-045A: reads a dense launch within the 30-attempt searched allowance, unfiltered by USD', async () => {
    const proof = (await pump(mooncat.history()))!;
    const now = proof.trading_start + 86_400;
    const stored = { mint: mooncat.mint, hint: proof.trading_start, curve_hint: proof.curve, proof };
    // 15 pages of first-ten-minute swaps, all under $10: more than the old 10-attempt cap leaves after discovery.
    const digits = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
    const buyer = (index: number) => 'B'.repeat(40) + digits[Math.floor(index / 3364) % 58] + digits[Math.floor(index / 58) % 58] + digits[index % 58];
    const all = swaps(proof, mooncat.mint, 'pump-fun', Array.from({ length: 4_000 }, (_, index) => buyer(index))).data
      .map((row, index) => index === 0 ? row : { ...row, attributes: { ...row.attributes, tx_hash: 'T'.repeat(85) + buyer(index - 1).slice(-3),
        block_number: proof.launch_slot + 1 + Math.floor(index * 590 / 4_000),
        block_timestamp: new Date((proof.trading_start + 1 + Math.floor(index * 590 / 4_000)) * 1000).toISOString() } });
    const queries: Record<string, unknown>[] = [];
    const get = vi.fn(async (_label: string, _path: string, query: Record<string, unknown>) => {
      queries.push(query);
      const offset = Number(query.cursor ?? 0);
      return { data: all.slice(offset, offset + 300), meta: { next_cursor: offset + 300 < all.length ? String(offset + 300) : null } };
    });
    // 10 earlier attempts count toward the 30-attempt cap: 20 pages remain, enough for all 14.
    const verified = await verifyCandidate(stored, get as never, vi.fn(), now, () => 30 - 10, vi.fn());
    expect(verified).toMatchObject({ status: 'verified', reason: 'complete_indexed', pages: 14 });
    expect(queries.every((query) => !('trade_volume_in_usd_greater_than' in query))).toBe(true);
    // Under the old cap (8 pages left after discovery) the same launch stays incomplete at page_cap.
    expect(await verifyCandidate(stored, get as never, vi.fn(), now, () => 8, vi.fn())).toMatchObject({ status: 'incomplete', reason: 'page_cap' });
  });

  it('verifies CPI Pump membership with one history read, and keeps direct Pump verification unchanged', async () => {
    const proof = (await pump(mooncat.history()))!;
    const now = proof.trading_start + 86_400;
    const rpc = vi.fn(async () => ({ data: mooncat.history() }));
    const get = vi.fn(async () => swaps(proof, mooncat.mint, 'pump-fun', ['DrGRZrT2ESSvuUFGYnBYQxDg1GXTHwXM1AY6PHmsFAvC']));
    expect(await verifyCandidate({ mint: mooncat.mint, hint: null, curve_hint: null, proof: null }, get, rpc, now, () => 10, vi.fn(), () => 0))
      .toMatchObject({ status: 'verified', wallets: [mooncat.wallet, 'DrGRZrT2ESSvuUFGYnBYQxDg1GXTHwXM1AY6PHmsFAvC'],
        proof: { provenance: { route: 'cpi', launcher: mooncat.launcher } } });
    expect(rpc).toHaveBeenCalledOnce();
    // Proofs without a venue are Pump.fun: the launch row must carry the pump-fun dex.
    const legacy = { ...proof, provenance: undefined };
    expect(verifyIndexedBuyers(mooncat.mint, legacy, { rows: swaps(proof, mooncat.mint, 'pump-fun', []).data, pages: 1, termination: 'last_page' },
      undefined, undefined, 2)).toEqual([mooncat.wallet]);
    expect(verifyIndexedBuyers(mooncat.mint, legacy, { rows: swaps(proof, mooncat.mint, 'raydium-launchlab', []).data, pages: 1, termination: 'last_page' },
      undefined, undefined, 2)).toBeNull();
  });
});
