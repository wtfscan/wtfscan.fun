import { describe, expect, it } from 'vitest';
import { verifyIndexedBuyers, type LaunchProof } from '../supabase/functions/analysis/early-buyers.ts';
import type { PageResult } from '../supabase/functions/_shared/coingecko.ts';
import { iso } from '../supabase/functions/_shared/trades.ts';

const mint = '9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump';
const quote = 'So11111111111111111111111111111111111111112';
const curve = '2zMMhcVQEXDtdE6vsFS7S7D5oUodfJHE8vd1gnBouauv';
const start = 1_800_000_000;
const digit = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const wallet = (index: number) => '1'.repeat(31) + digit[index + 1];
const signature = (index: number) => digit[index + 1].repeat(88);
const proof: LaunchProof = { trading_start: start, curve, launch_slot: 1234, launch_signature: signature(0), launch_wallet: wallet(0) };
const buy = (index: number, time = start + index, slot = 1234 + index) => ({
  id: `trade-${index}`, attributes: { pool_dex: 'pump-fun', pool_address: curve, tx_hash: signature(index),
    tx_from_address: wallet(index), block_timestamp: iso(time), block_number: slot,
    from_token_address: quote, from_token_amount: '1', to_token_address: mint, to_token_amount: '100' },
});
const complete = (...rows: unknown[]): PageResult => ({ rows, pages: 1, termination: 'last_page' });

describe('indexed Early Buyers verification', () => {
  it('requires the same mint, curve, first-swapping transaction, slot and attributed buyer', () => {
    const rows = complete(buy(0), buy(1));
    expect(verifyIndexedBuyers(mint, proof, rows)).toEqual([wallet(0), wallet(1)]);
    expect(verifyIndexedBuyers(quote, proof, rows)).toBeNull();
    for (const patch of [{ curve: quote }, { launch_wallet: wallet(1) }, { launch_signature: signature(1) },
      { launch_slot: proof.launch_slot - 1 }, { trading_start: start - 1 }]) {
      expect(verifyIndexedBuyers(mint, { ...proof, ...patch }, rows)).toBeNull();
    }
    expect(verifyIndexedBuyers(mint, proof, complete(buy(1)))).toBeNull();
  });

  it('withholds incomplete, unattributed or conflicting rows', () => {
    const winner = buy(1);
    const rows = complete(buy(0), winner);
    expect(verifyIndexedBuyers(mint, proof, { ...rows, termination: 'page_cap' })).toBeNull();
    expect(verifyIndexedBuyers(mint, proof, complete(buy(0), winner,
      { ...winner, attributes: { ...winner.attributes, block_number: winner.attributes.block_number + 1 } }))).toBeNull();
    expect(verifyIndexedBuyers(mint, proof, complete(buy(0),
      { ...winner, attributes: { ...winner.attributes, tx_from_address: '' } }))).toBeNull();
  });

  it('orders equal timestamps by slot and uses independently supplied transaction order at the cutoff', () => {
    const prefix = Array.from({ length: 29 }, (_, index) => buy(index));
    const later = buy(29, start + 29, 1264);
    const earlier = buy(30, start + 29, 1263);
    expect(verifyIndexedBuyers(mint, proof, complete(later, earlier, ...prefix.slice().reverse()))?.at(-1)).toBe(wallet(30));
    const sameSlot = buy(29, start + 29, 1263);
    const rows = complete(sameSlot, earlier, ...prefix.slice().reverse());
    expect(verifyIndexedBuyers(mint, proof, rows)).toBeNull();
    expect(verifyIndexedBuyers(mint, { ...proof, order_slot: 1263, order_signatures: [signature(30), signature(29)] }, rows)?.at(-1))
      .toBe(wallet(30));
    expect(verifyIndexedBuyers(mint, { ...proof, order_slot: 1263, order_signatures: [signature(30)] }, rows)).toBeNull();
  });
});
