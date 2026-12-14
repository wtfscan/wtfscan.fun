import { describe, expect, it, vi } from 'vitest';
import { blockLaunchProof, deriveCurve, historyLaunchProof, pumpProgram, transactionProof } from '../supabase/functions/early-buyers-worker/pump.ts';
import { helius } from '../supabase/functions/early-buyers-worker/helius.ts';
import { verifyCandidate } from '../supabase/functions/early-buyers-worker/verify.ts';
import { workerHandler } from '../supabase/functions/early-buyers-worker/service.ts';
import type { scannerDatabase } from '../supabase/functions/_shared/scanner-db.ts';

const mint = 'J75fqQr7p4ghdHqMqUwm9Mzumo1ztaPGggmHzU8Bpump';
const curve = 'cQQvWopWoza9HiMwp4CrRqL7pfCEySJGk6zYVTe8NHd';
const wallet = '3tyLyij7gx7vz9hiJtdxDuGoG6PVDPJSLJ6s988fexHj';
const tokenProgram = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const dest = '2V1VcRwbu9qpdfApnZ8iMwX8dTjZJK8eRy55jR5Upump';
const vault = '5HEYfNPhrm5wpB7vEfzfNZrz7XSCggFsmtjAQTLsRGkX';
const sig = 'A'.repeat(87);
const start = 1796629789;
const slot = 478508350;
const fromHex = (hex: string) => {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = BigInt('0x' + hex);
  let value = '';
  for (; n > 0n; n /= 58n) value = alphabet[Number(n % 58n)] + value;
  return value;
};
function launch() {
  return {
    slot, blockTime: start,
    transaction: { signatures: [sig], message: { accountKeys: [{ pubkey: wallet, signer: true }], instructions: [
      { programId: pumpProgram, data: fromHex('d6904cec5f8b31b4'), accounts: [mint, '', curve, vault, '', '', '', tokenProgram] },
      { programId: pumpProgram, data: fromHex('66063d1201daebea'), accounts: ['', '', mint, curve, vault, dest, wallet, '', tokenProgram] },
    ] } },
    meta: { err: null as unknown, innerInstructions: [{ index: 1, instructions: [{ programId: tokenProgram, stackHeight: 2,
      parsed: { type: 'transferChecked', info: { authority: curve, source: vault, destination: dest, mint,
        tokenAmount: { amount: '12' } } } }] }] },
  };
}
function swap() {
  return { id: 'launch', attributes: {
    block_number: slot, block_timestamp: new Date(start * 1000).toISOString(), tx_hash: sig, tx_from_address: wallet,
    pool_address: curve, pool_dex: 'pump-fun', from_token_address: tokenProgram, to_token_address: mint,
    from_token_amount: '1', to_token_amount: '12', volume_in_usd: '8',
  } };
}

describe('automatic Pump.fun verification', () => {
  it('derives the published PDA without using token suffixes', async () => {
    expect(await deriveCurve(mint)).toBe(curve);
    expect(await deriveCurve('2ZRumwPfWVmRzow8vmbirPYgY6jT5FQtAcEJHFuQUGjd')).toBe('5HEYfNPhrm5wpB7vEfzfNZrz7XSCggFsmtjAQTLsRGkX');
    expect(await deriveCurve('1'.repeat(33))).toBeNull();
  });

  it('requires successful matching instructions, execution order and positive token transfer', () => {
    const proof = (body: ReturnType<typeof launch>) => transactionProof(body, mint, curve, sig, 'indexed_curve_trade');
    expect(proof(launch())).toMatchObject({ launch_signature: sig, launch_wallet: wallet, trading_start: start, curve });
    const change = [
      (tx: ReturnType<typeof launch>) => { tx.meta.err = { InstructionError: [] }; },
      (tx: ReturnType<typeof launch>) => { tx.transaction.message.instructions[1].programId = dest; },
      (tx: ReturnType<typeof launch>) => { tx.transaction.message.instructions[0].accounts[0] = dest; },
      (tx: ReturnType<typeof launch>) => { tx.transaction.message.instructions[1].accounts[3] = dest; },
      (tx: ReturnType<typeof launch>) => tx.transaction.message.instructions.reverse(),
      (tx: ReturnType<typeof launch>) => { tx.meta.innerInstructions[0].instructions[0].parsed.info.tokenAmount.amount = '0'; },
      (tx: ReturnType<typeof launch>) => { tx.meta.innerInstructions[0].instructions[0].parsed.info.mint = dest; },
    ];
    for (const apply of change) {
      const tx = launch();
      apply(tx);
      expect(proof(tx)).toBeNull();
    }
  });

  it.each([
    ['buy_v3', '07051dc4f5176550'],
    ['buy_exact_quote_in_v3', 'e1f7501ed5b38488'],
  ])('verifies the %s account layout and rejects its mint and curve mismatches', (buy, discriminator) => {
    const tx = launch();
    const instruction = tx.transaction.message.instructions[1];
    instruction.data = fromHex(discriminator);
    instruction.accounts = ['', mint, '', tokenProgram, '', curve, vault, '', wallet, dest];
    const prove = () => transactionProof(tx, mint, curve, sig, 'indexed_curve_trade');
    expect(prove()).toMatchObject({ provenance: { buy }, launch_wallet: wallet, curve });
    instruction.accounts[1] = dest;
    expect(prove()).toBeNull();
    instruction.accounts[1] = mint;
    instruction.accounts[5] = dest;
    expect(prove()).toBeNull();
  });

  it('finds launch from indexed data, waits for indexing, and resumes without repeating RPC', async () => {
    const get = vi.fn(async () => ({ data: [swap()], meta: { next_cursor: null } }));
    const rpc = vi.fn(async () => launch());
    const save = vi.fn(async () => {});
    const candidate = { mint, hint: start, curve_hint: curve, proof: null };
    const pending = await verifyCandidate(candidate, get, rpc, start + 719, () => 5, save);
    expect(pending).toMatchObject({ status: 'pending', reason: 'awaiting_index' });
    expect(rpc.mock.calls).toEqual([['getTransaction', [sig, { commitment: 'finalized', encoding: 'jsonParsed', maxSupportedTransactionVersion: 1 }]]]);
    expect(get).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledOnce();
    const finished = await verifyCandidate({ ...candidate, proof: pending.proof! }, get, rpc, start + 720, () => 5, save);
    expect(finished).toMatchObject({ status: 'verified', wallets: [wallet] });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledOnce();
  });

  it('finds an omitted canonical transaction in one full finalized block read', async () => {
    const tx = launch();
    const result = { blockTime: start, blockhash: dest, transactions: [{ meta: { err: null } }, tx] };
    const competing = ['B', 'C', 'D'].map((letter) => {
      const trade = swap();
      trade.id = letter;
      trade.attributes.tx_hash = letter.repeat(87);
      return trade;
    });
    const get = vi.fn(async (label: string) => ({
      data: label === 'early_buyers_discover' ? competing : [swap()], meta: { next_cursor: null },
    }));
    const rpc = vi.fn(async () => result);
    const saved = vi.fn(async () => {});
    const candidate = { mint, hint: start, curve_hint: curve, proof: null };
    const checked = await verifyCandidate(candidate, get, rpc, start + 720, () => 5, saved);
    expect(checked).toMatchObject({ status: 'verified', wallets: [wallet], proof: {
      launch_signature: sig, provenance: { discovery: 'indexed_launch_block', launchBlockhash: dest },
    } });
    expect(rpc.mock.calls).toEqual([['getBlock', [slot, {
      commitment: 'finalized', maxSupportedTransactionVersion: 1, transactionDetails: 'full',
      encoding: 'jsonParsed', rewards: false,
    }]]]);
    tx.meta.innerInstructions[0].instructions[0].parsed.info.tokenAmount.amount = '0';
    expect(blockLaunchProof(result, mint, curve, slot)).toBeNull();
  });

  it('skips spent discovery pages and preserves the independent membership allowance', async () => {
    const get = vi.fn(async (_label: string) => ({ data: [swap()], meta: { next_cursor: null } }));
    const rpc = vi.fn(async (method: string) => method === 'getTransaction' ? launch() : [{ err: null, signature: sig, slot }]);
    const checked = await verifyCandidate({ mint, hint: start, curve_hint: curve, proof: null }, get, rpc,
      start + 720, () => 3, async () => {}, () => 0);
    expect(checked).toMatchObject({ status: 'verified', proof: { provenance: { discovery: 'curve_signatures' } } });
    expect(get).toHaveBeenCalledOnce();
    expect(get.mock.calls[0][0]).toBe('early_buyers_launch');
  });

  it('V2 keeps every distinct buyer in the first ten minutes, without a 30-wallet cap', async () => {
    const proof = transactionProof(launch(), mint, curve, sig, 'indexed_curve_trade')!;
    proof.provenance.discoveryRows = 300;
    const candidate = { mint, hint: start, curve_hint: curve, proof };
    const buyer = (index: number) => fromHex('1a'.repeat(31) + index.toString(16).padStart(2, '0'));
    const swaps = [swap(), ...Array.from({ length: 45 }, (_, index) => ({
      id: 'later-' + index,
      attributes: { ...swap().attributes, block_number: slot + 1 + index * 13,
        block_timestamp: new Date((start + 1 + index * 13) * 1000).toISOString(),
        tx_hash: 'B'.repeat(85) + fromHex((index + 100).toString(16)).padStart(2, 'B'), tx_from_address: buyer(index) },
    })), { id: 'repeat', attributes: { ...swap().attributes, block_number: slot + 590,
      block_timestamp: new Date((start + 590) * 1000).toISOString(), tx_hash: 'D'.repeat(87), tx_from_address: buyer(0) } },
    { id: 'boundary', attributes: { ...swap().attributes, block_number: slot + 600,
      block_timestamp: new Date((start + 600) * 1000).toISOString(), tx_hash: 'E'.repeat(87), tx_from_address: buyer(99) } }];
    const get = vi.fn(async (_label: string, _path: string, query: Record<string, unknown>) => ({
      data: swaps, meta: { next_cursor: null as string | null }, query,
    }));
    const rpc = vi.fn();
    const accepted = await verifyCandidate(candidate, get as never, rpc, start + 720, () => 5, vi.fn());
    expect(accepted).toMatchObject({ status: 'verified', reason: 'complete_indexed', indexedThrough: start + 600 });
    expect(accepted.wallets).toHaveLength(46);
    expect(accepted.wallets).not.toContain(buyer(99)); // Ten minutes is exclusive at the end.
    expect(get.mock.calls.map(([label, , query]) => [label, query.from, query.to]))
      .toEqual([['early_buyers_launch', start, start + 600]]);
    expect(rpc).not.toHaveBeenCalled();
    expect(await verifyCandidate(candidate, get as never, rpc, start + 719, () => 5, vi.fn()))
      .toMatchObject({ status: 'pending', reason: 'awaiting_index' });
  });

  it('proves a separate create and first buy from oldest-first finalized curve history', async () => {
    const createSig = 'C'.repeat(87);
    const create = launch();
    create.transaction.signatures = [createSig];
    create.slot = slot - 3;
    create.blockTime = start - 2;
    create.transaction.message.instructions = [create.transaction.message.instructions[0]];
    create.meta.innerInstructions = [];
    const buy = launch();
    buy.transaction.message.instructions = [buy.transaction.message.instructions[1]];
    buy.meta.innerInstructions[0].index = 0;
    const transfer = { meta: { err: null }, slot: slot - 2, blockTime: start - 1,
      transaction: { signatures: ['F'.repeat(87)], message: { accountKeys: [], instructions: [] } } };
    const proof = historyLaunchProof([create, transfer, buy], mint, curve);
    expect(proof).toMatchObject({ launch_signature: sig, launch_slot: slot, trading_start: start, launch_wallet: wallet,
      provenance: { discovery: 'oldest_curve_history', create: 'create_v2', createSignature: createSig, createSlot: slot - 3 } });
    // A later Pump instruction that is not a provable buy, a missing create or a reordered history fails closed.
    const sell = structuredClone(buy);
    sell.transaction.message.instructions[0].data = fromHex('33e685a4017f83ad');
    expect(historyLaunchProof([create, sell, buy], mint, curve)).toBeNull();
    expect(historyLaunchProof([buy], mint, curve)).toBeNull();
    expect(historyLaunchProof([create, { ...buy, slot: slot - 10 }], mint, curve)).toBeNull();
    const createAndUnknown = structuredClone(create);
    createAndUnknown.transaction.message.instructions.push({ programId: pumpProgram, data: fromHex('ffffffffffffffff'),
      accounts: ['', '', mint, curve, vault, dest, wallet, '', tokenProgram] });
    expect(historyLaunchProof([createAndUnknown, buy], mint, curve)).toBeNull();

    const get = vi.fn(async () => ({ data: [swap()], meta: { next_cursor: null } }));
    const rpc = vi.fn(async (method: string) => method === 'getTransactionsForAddress' ? { data: [create, buy] } : null);
    const old = start - 40 * 86_400;
    const historical = { mint, hint: start, curve_hint: curve, proof: null };
    const verified = await verifyCandidate(historical, get, rpc, start + 40 * 86_400, () => 10, vi.fn(), () => 0);
    expect(verified).toMatchObject({ status: 'verified', wallets: [wallet], proof: { provenance: { createSignature: createSig } } });
    expect(rpc.mock.calls.map(([method]) => method)).toEqual(['getTransactionsForAddress']);
    expect(old).toBeLessThan(start);
    const tooOld = await verifyCandidate(historical, get, rpc, start + 61 * 86_400, () => 10, vi.fn(), () => 0);
    expect(tooOld).toMatchObject({ status: 'incomplete', reason: 'canonical_launch_unconfirmed' });
  });

  it('TASK-044: discovers a mint-only candidate from oldest curve history, with precise terminal reasons', async () => {
    const swaps = vi.fn(async () => ({ data: [swap()], meta: { next_cursor: null } }));
    const mintOnly = { mint, hint: null, curve_hint: null, proof: null };
    const save = vi.fn();
    const history = vi.fn(async (method: string) => method === 'getTransactionsForAddress' ? { data: [launch()] } : null);
    // Launch identified without any hint or launchpad metadata, then V2 membership is verified.
    const verified = await verifyCandidate(mintOnly, swaps, history, start + 3 * 86_400, () => 10, save, () => 0);
    expect(verified).toMatchObject({ status: 'verified', wallets: [wallet], proof: { trading_start: start, curve } });
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ trading_start: start, curve,
      provenance: expect.objectContaining({ discovery: 'oldest_curve_history' }) }));
    expect(history.mock.calls.map(([method]) => method)).toEqual(['getTransactionsForAddress']);
    // A young launch is identified and waits for the full ten-minute index.
    expect(await verifyCandidate(mintOnly, swaps, history, start + 300, () => 10, vi.fn(), () => 0))
      .toMatchObject({ status: 'pending', reason: 'awaiting_index', retry: true });
    // Older than the 60-day horizon: terminal, and no proof is stored.
    const saveOld = vi.fn();
    expect(await verifyCandidate(mintOnly, swaps, history, start + 61 * 86_400, () => 10, saveOld, () => 0))
      .toEqual({ status: 'outside_horizon', reason: `launch_outside_horizon:${start}` });
    expect(saveOld).not.toHaveBeenCalled();
    // No Pump curve history: unsupported venue, recorded from the earliest observed pool (not the mint suffix).
    const empty = vi.fn(async () => ({ data: [] }));
    const pools = vi.fn(async (_label: string, _path: string, _query?: unknown) => ({ data: [
      { attributes: { address: vault, pool_created_at: '2026-11-02T00:00:00Z' },
        relationships: { base_token: { data: { id: 'solana_' + mint } }, dex: { data: { id: 'meteora-dbc' } } } },
      { attributes: { address: dest, pool_created_at: '2026-11-01T00:00:00Z' },
        relationships: { base_token: { data: { id: 'solana_' + mint } }, dex: { data: { id: 'raydium-launchlab' } } } },
    ] }));
    expect(await verifyCandidate(mintOnly, pools, empty, start, () => 10, vi.fn()))
      .toEqual({ status: 'unsupported_launch', reason: `unsupported_launch:raydium-launchlab:${Date.parse('2026-11-01T00:00:00Z') / 1000}` });
    expect(pools.mock.calls[0][0]).toBe('early_buyers_venue');
    // The venue lookup is best-effort: a provider failure keeps the terminal reason.
    expect(await verifyCandidate(mintOnly, vi.fn(async () => { throw new Error('down'); }), empty, start, () => 10, vi.fn()))
      .toEqual({ status: 'unsupported_launch', reason: 'unsupported_launch' });
    // A Pump curve created through another program's CPI whose structure does not prove the first buy (here: no call
    // depths and no mint initialization in the create) stays unverified, with the launcher named (TASK-045).
    const launcher = 'EtchyCPrSYXREi3j2GpLuKH5vwL3pE2XYopH9UMsjVdb';
    const wrapped = launch();
    const [create, buy] = wrapped.transaction.message.instructions;
    // Create through the launcher's CPI, then a top-level Pump buy in the same transaction (as observed live).
    wrapped.transaction.message.instructions = [{ programId: launcher, data: '', accounts: [mint, curve] } as never, buy];
    wrapped.meta.innerInstructions = [{ index: 0, instructions: [create] as never }, ...wrapped.meta.innerInstructions];
    const cpi = vi.fn(async () => ({ data: [wrapped] }));
    expect(await verifyCandidate(mintOnly, swaps, cpi, start + 3 * 86_400, () => 10, vi.fn()))
      .toEqual({ status: 'incomplete', reason: `cpi_launch_unconfirmed:${launcher}` });
    // A hinted candidate keeps the previous behavior.
    expect(await verifyCandidate({ ...mintOnly, hint: start, curve_hint: curve }, swaps, cpi, start + 3 * 86_400, () => 10, vi.fn(), () => 0))
      .toMatchObject({ status: 'incomplete', reason: 'canonical_launch_unconfirmed' });
    // A failed history read is a retryable provider failure, never "unsupported".
    expect(await verifyCandidate(mintOnly, swaps, vi.fn(async () => null), start, () => 10, vi.fn()))
      .toMatchObject({ status: 'provider_failure', reason: 'launch_history_unavailable', retry: true });
  });

  it('withholds membership on a dense page cap or a missing indexed launch', async () => {
    const proof = transactionProof(launch(), mint, curve, sig, 'indexed_curve_trade')!;
    const candidate = { mint, hint: start, curve_hint: curve, proof };
    const rpc = vi.fn();
    const save = vi.fn();
    const dense = vi.fn(async () => ({ data: Array.from({ length: 300 }, swap), meta: { next_cursor: 'more' } }));
    expect(await verifyCandidate(candidate, dense, rpc, start + 720, () => 1, save))
      .toMatchObject({ status: 'incomplete', reason: 'page_cap', rows: 300 });
    expect(await verifyCandidate(candidate, async () => ({ data: [], meta: { next_cursor: null } }), rpc, start + 720, () => 5, save))
      .toMatchObject({ status: 'incomplete', reason: 'launch_membership_unconfirmed', retry: true });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('fails closed on denied budget and accounts for provider throttling', async () => {
    const reserve = vi.fn(async () => 'budget_unavailable');
    const release = vi.fn(async () => {});
    const fetcher = vi.fn<typeof fetch>(async () => new Response(null, { status: 429 }));
    const rpc = helius('secret-fixture', reserve, release, Date.now() + 3000, fetcher);
    await expect(rpc('getBlock', [slot])).rejects.toMatchObject({ status: 'budget_failure' });
    expect(fetcher).not.toHaveBeenCalled();
    reserve.mockResolvedValue('ok');
    await expect(rpc('getBlock', [slot])).rejects.toMatchObject({ status: 'provider_failure' });
    expect(reserve).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(new URL(String(fetcher.mock.calls[0][0])).hostname).toBe('mainnet.helius-rpc.com');
    expect(fetcher.mock.calls[0][1]?.redirect).toBe('error');
  });

  it('does no provider work without the internal token and both server keys', async () => {
    const token = 'a'.repeat(64);
    const db = { rpc: vi.fn() } as unknown as ReturnType<typeof scannerDatabase>;
    const fetcher = vi.fn<typeof fetch>();
    const handler = workerHandler({ key: '', coin: 'fixture', token }, db, fetcher);
    expect((await handler(new Request('https://example.test/', { method: 'POST' }))).status).toBe(401);
    expect((await handler(new Request('https://example.test/', {
      method: 'POST', headers: { 'x-wtfscan-early-buyers-token': token },
    }))).status).toBe(503);
    expect(db.rpc).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('rejects incorrect tokens and fails closed without a provisioned secret', async () => {
    const token = 'b'.repeat(64);
    const db = { rpc: vi.fn() } as unknown as ReturnType<typeof scannerDatabase>;
    const fetcher = vi.fn<typeof fetch>();
    const post = (value?: string) => new Request('https://example.test/', {
      method: 'POST', headers: value === undefined ? {} : { 'x-wtfscan-early-buyers-token': value },
    });
    const ready = workerHandler({ key: 'fixture', coin: 'fixture', token }, db, fetcher);
    for (const wrong of ['', 'c'.repeat(64), token.slice(1), token + 'b', token.toUpperCase(), 'Bearer ' + token]) {
      const reply = await ready(post(wrong));
      expect(reply.status).toBe(401);
      expect(await reply.text()).not.toContain(token);
    }
    expect((await ready(new Request('https://example.test/', { method: 'GET' }))).status).toBe(401);
    for (const secret of ['', 'short', 'z'.repeat(64)]) {
      const unset = workerHandler({ key: 'fixture', coin: 'fixture', token: secret }, db, fetcher);
      expect((await unset(post(secret))).status).toBe(401);
    }
    expect(db.rpc).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });
});
