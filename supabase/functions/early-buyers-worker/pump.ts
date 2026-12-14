import { fields, list } from '../_shared/coingecko.ts';
import { isEdwardsPoint, mintAddress } from '../_shared/mint.ts';
import type { LaunchProof } from '../analysis/early-buyers.ts';

export const pumpProgram = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
const splToken = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const token2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export const signatureAddress = (value: unknown): value is string =>
  typeof value === 'string' && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(value);

export function decode(s: string) {
  let n = 0n;
  for (const c of s) {
    const digit = alphabet.indexOf(c);
    if (digit < 0) return new Uint8Array();
    n = n * 58n + BigInt(digit);
  }
  const bytes: number[] = [];
  for (; n > 0n; n >>= 8n) bytes.push(Number(n & 255n));
  for (const c of s) {
    if (c !== '1') break;
    bytes.push(0);
  }
  return Uint8Array.from(bytes.reverse());
}

export function encode(bytes: Uint8Array) {
  let n = bytes.reduce((value, byte) => 256n * value + BigInt(byte), 0n);
  let out = '';
  for (; n > 0n; n /= 58n) out = alphabet[Number(n % 58n)] + out;
  for (const byte of bytes) {
    if (byte !== 0) break;
    out = '1' + out;
  }
  return out;
}

/** Solana program-derived address: seeds are UTF-8 strings or base58 addresses (32 bytes each). */
export async function findAddress(seeds: readonly (string | { address: string })[], program: string) {
  const utf8 = new TextEncoder();
  const parts: Uint8Array[] = [];
  for (const seed of seeds) {
    if (typeof seed === 'string') { parts.push(utf8.encode(seed)); continue; }
    const key = mintAddress(seed.address) ? decode(seed.address) : null;
    if (key?.length !== 32) return null;
    parts.push(key);
  }
  const prefix = Uint8Array.from(parts.flatMap((part) => [...part]));
  const owner = decode(program);
  if (owner.length !== 32) return null;
  const seed = Uint8Array.from([...prefix, 0, ...owner, ...utf8.encode('ProgramDerivedAddress')]);
  for (let bump = 255; bump >= 0; bump--) {
    seed[prefix.length] = bump;
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', seed));
    if (!isEdwardsPoint(hash)) return encode(hash);
  }
  return null;
}

export const deriveCurve = (mint: string) => findAddress(['bonding-curve', { address: mint }], pumpProgram);

// Discriminators and account positions from the Pump program IDL. Legacy
// account tails vary, so match the named accounts used by the proof.
export const definitions = [
  { name: 'create', discriminator: '181ec828051c0777', mint: 0, curve: 2, vault: 3, tokenProgram: 9 },
  { name: 'create_v2', discriminator: 'd6904cec5f8b31b4', mint: 0, curve: 2, vault: 3, tokenProgram: 7 },
  { name: 'buy', discriminator: '66063d1201daebea', mint: 2, curve: 3, vault: 4, wallet: 6, destination: 5, tokenProgram: 8 },
  { name: 'buy_exact_sol_in', discriminator: '38fc74089edfcd5f', mint: 2, curve: 3, vault: 4, wallet: 6, destination: 5, tokenProgram: 8 },
  { name: 'buy_v2', discriminator: 'b817ee6167c5d33d', mint: 1, curve: 10, vault: 11, wallet: 13, destination: 14, tokenProgram: 3 },
  { name: 'buy_exact_quote_in_v2', discriminator: 'c2ab1c46684d5b2f', mint: 1, curve: 10, vault: 11, wallet: 13, destination: 14, tokenProgram: 3 },
  { name: 'buy_v3', discriminator: '07051dc4f5176550', mint: 1, curve: 5, vault: 6, wallet: 8, destination: 9, tokenProgram: 3 },
  { name: 'buy_exact_quote_in_v3', discriminator: 'e1f7501ed5b38488', mint: 1, curve: 5, vault: 6, wallet: 8, destination: 9, tokenProgram: 3 },
] as const;

export type AutomaticProof = LaunchProof & {
  provenance: {
    provider: 'helius'; commitment: 'finalized';
    discovery: 'indexed_curve_trade' | 'curve_signatures' | 'indexed_launch_block' | 'oldest_curve_history' | 'oldest_mint_history';
    /** TASK-045 venue-specific provenance. Absent on earlier proofs, which are all direct top-level Pump.fun launches. */
    venue?: 'pump' | 'raydium-launchlab';
    route?: 'top_level' | 'cpi';
    /** Top-level program whose instruction contains the create (the launcher, for a CPI launch). */
    launcher?: string;
    quoteMint?: string;
    proofVersion?: 2;
    create: string; buy: string; createIndex: number; buyIndex: number;
    tokenProgram: string; transferAmount: string;
    discoveryRows?: number;
    /** Present only when the first buy followed the create in a separate finalized transaction. */
    createSignature?: string;
    createSlot?: number;
    launchBlockhash?: string;
    orderBlockhash?: string;
    indexedDigest?: string;
  };
};

type ExternalCreate = { name: string; index: number; vault: string; tokenProgram: string; signature: string; slot: number };

function pumpMatches(body: unknown, mint: string, curve: string) {
  const tx = fields(body);
  const message = fields(fields(tx.transaction).message);
  return list(message.instructions).flatMap((row, index) => {
    const ix = fields(row);
    if (ix.programId !== pumpProgram || typeof ix.data !== 'string' || ix.data.length > 2048) return [];
    const discriminator = Array.from(decode(ix.data).subarray(0, 8), (byte) => byte.toString(16).padStart(2, '0')).join('');
    const def = definitions.find((entry) => entry.discriminator === discriminator);
    const accounts = list(ix.accounts);
    if (!def || accounts[def.mint] !== mint || accounts[def.curve] !== curve) return [];
    return [{ def, index, accounts }];
  });
}

// Any Pump instruction, top-level or inner, that names both the mint and its curve.
function touchesCurve(body: unknown, mint: string, curve: string) {
  const tx = fields(body);
  const rows = [...list(fields(fields(tx.transaction).message).instructions),
    ...list(fields(tx.meta).innerInstructions).flatMap((row) => list(fields(row).instructions))];
  return rows.some((row) => {
    const ix = fields(row);
    const accounts = list(ix.accounts);
    return ix.programId === pumpProgram && accounts.includes(mint) && accounts.includes(curve);
  });
}

/** A successful transaction whose only Pump instruction for this curve is its single create. */
function createOnly(body: unknown, mint: string, curve: string, signature: string): ExternalCreate | null {
  const tx = fields(body);
  const { slot } = tx;
  if (fields(tx.meta).err !== null || list(fields(tx.transaction).signatures)[0] !== signature
    || typeof slot !== 'number' || !Number.isSafeInteger(slot) || slot <= 0) return null;
  const matches = pumpMatches(body, mint, curve);
  if (matches.length !== 1 || 'wallet' in matches[0].def) return null;
  // Fail closed on any other Pump instruction naming the curve, including unknown trade versions.
  const all = [...list(fields(fields(tx.transaction).message).instructions),
    ...list(fields(tx.meta).innerInstructions).flatMap((row) => list(fields(row).instructions))];
  if (all.filter((row) => fields(row).programId === pumpProgram && list(fields(row).accounts).includes(curve)).length !== 1) return null;
  const [{ def, index, accounts }] = matches;
  const vault = accounts[def.vault];
  const tokenProgram = accounts[def.tokenProgram];
  if (!mintAddress(vault) || (tokenProgram !== splToken && tokenProgram !== token2022)) return null;
  return { name: def.name, index, vault, tokenProgram, signature, slot };
}

/**
 * Oldest-first, successful-only curve history. The first entry must create the curve. The first
 * later transaction with any Pump instruction for this curve must itself be a provable buy.
 */
export function historyLaunchProof(rows: unknown[], mint: string, curve: string): AutomaticProof | null {
  let created: ExternalCreate | null = null;
  let lastSlot = 0;
  for (const raw of rows) {
    const tx = fields(raw);
    const signature = list(fields(tx.transaction).signatures)[0];
    if (!signatureAddress(signature) || typeof tx.slot !== 'number' || tx.slot < lastSlot) return null;
    lastSlot = tx.slot;
    if (!created) {
      const combined = transactionProof(raw, mint, curve, signature, 'oldest_curve_history');
      if (combined) return combined;
      created = createOnly(raw, mint, curve, signature);
      if (!created) return null;
      continue;
    }
    if (!touchesCurve(raw, mint, curve)) continue;
    if (tx.slot < created.slot) return null;
    return transactionProof(raw, mint, curve, signature, 'oldest_curve_history', created);
  }
  return null;
}

export function transactionProof(body: unknown, mint: string, curve: string, signature: string,
  discovery: AutomaticProof['provenance']['discovery'], external?: ExternalCreate): AutomaticProof | null {
  const tx = fields(body);
  const meta = fields(tx.meta);
  const transaction = fields(tx.transaction);
  const message = fields(transaction.message);
  const { slot, blockTime } = tx;
  if (meta.err !== null || !signatureAddress(signature) || list(transaction.signatures)[0] !== signature
    || typeof slot !== 'number' || !Number.isSafeInteger(slot) || slot <= 0
    || typeof blockTime !== 'number' || !Number.isSafeInteger(blockTime) || blockTime <= 0) return null;

  const matches = pumpMatches(body, mint, curve);
  const creates = matches.filter(({ def }) => !('wallet' in def));
  const buy = matches.find(({ def }) => 'wallet' in def);
  if (creates.length !== (external ? 0 : 1) || !buy || !('wallet' in buy.def)) return null;
  const create = external ?? { name: creates[0].def.name, index: creates[0].index,
    vault: creates[0].accounts[creates[0].def.vault], tokenProgram: creates[0].accounts[creates[0].def.tokenProgram] };
  const startIndex = external ? -1 : create.index;
  const tokenProgram = buy.accounts[buy.def.tokenProgram];
  const wallet = buy.accounts[buy.def.wallet];
  const source = buy.accounts[buy.def.vault];
  const destination = buy.accounts[buy.def.destination];
  const signer = list(message.accountKeys).some((key) => fields(key).pubkey === wallet && fields(key).signer === true);
  if (startIndex >= buy.index || !signer || !mintAddress(wallet) || !mintAddress(source)
    || !mintAddress(destination) || source === destination || source !== create.vault
    || (tokenProgram !== splToken && tokenProgram !== token2022)
    || tokenProgram !== create.tokenProgram) return null;
  const intervening = [
    ...list(message.instructions).slice(startIndex + 1, buy.index),
    ...list(meta.innerInstructions).flatMap((row) => {
      const trace = fields(row);
      return typeof trace.index === 'number' && trace.index < buy.index ? list(trace.instructions) : [];
    }),
  ];
  if (intervening.some((row) => {
    const ix = fields(row);
    const accounts = list(ix.accounts);
    return ix.programId === pumpProgram && accounts.includes(mint) && accounts.includes(curve);
  })) return null;
  const trace = list(meta.innerInstructions).filter((row) => fields(row).index === buy.index);
  if (trace.length !== 1) return null;
  for (const row of list(fields(trace[0]).instructions)) {
    const ix = fields(row);
    const parsed = fields(ix.parsed);
    const info = fields(parsed.info);
    if (ix.programId !== tokenProgram || (ix.stackHeight != null && ix.stackHeight !== 2)
      || info.authority !== curve || info.source !== source || info.destination !== destination) continue;
    const checked = parsed.type === 'transferChecked' && info.mint === mint;
    const legacy = parsed.type === 'transfer' && tokenProgram === splToken && [source, destination].every((account) =>
      list(meta.postTokenBalances).some((row) => {
        const balance = fields(row);
        const index = balance.accountIndex;
        return typeof index === 'number' && balance.mint === mint
          && fields(list(message.accountKeys)[index]).pubkey === account;
      }));
    const amount = checked ? fields(info.tokenAmount).amount : legacy ? info.amount : null;
    if (typeof amount !== 'string' || !/^[1-9]\d{0,19}$/.test(amount)) continue;
    return {
      curve, trading_start: blockTime, launch_slot: slot, launch_signature: signature, launch_wallet: wallet,
      provenance: { provider: 'helius', commitment: 'finalized', discovery, create: create.name,
        buy: buy.def.name, createIndex: create.index, buyIndex: buy.index, tokenProgram, transferAmount: amount,
        ...(external && { createSignature: external.signature, createSlot: external.slot }) },
    };
  }
  return null;
}

export function blockLaunchProof(body: unknown, mint: string, curve: string, slot: number): AutomaticProof | null {
  const block = fields(body);
  const transactions = list(block.transactions);
  if (!mintAddress(block.blockhash) || transactions.length > 4096) return null;
  for (const row of transactions) {
    const tx = fields(row);
    const signature = list(fields(tx.transaction).signatures)[0];
    if (!signatureAddress(signature)) continue;
    const proof = transactionProof({ ...tx, slot, blockTime: block.blockTime }, mint, curve, signature, 'indexed_launch_block');
    if (proof) return { ...proof, provenance: { ...proof.provenance, launchBlockhash: block.blockhash } };
  }
  return null;
}

/**
 * The top-level program that created this mint's Pump curve through CPI, when no top-level Pump create exists.
 * Such launches are real Pump curves, but the canonical create-and-buy proof cannot establish their order.
 */
export function cpiCreator(body: unknown, mint: string, curve: string) {
  const tx = fields(body);
  const top = list(fields(fields(tx.transaction).message).instructions);
  const creates = (row: unknown) => {
    const ix = fields(row);
    const accounts = list(ix.accounts);
    if (ix.programId !== pumpProgram || typeof ix.data !== 'string' || ix.data.length > 2048) return false;
    const discriminator = Array.from(decode(ix.data).subarray(0, 8), (byte) => byte.toString(16).padStart(2, '0')).join('');
    const def = definitions.find((entry) => entry.discriminator === discriminator && !('wallet' in entry));
    return !!def && accounts[def.mint] === mint && accounts[def.curve] === curve;
  };
  if (fields(tx.meta).err !== null || top.some(creates)) return null;
  const outer = list(fields(tx.meta).innerInstructions).find((row) => list(fields(row).instructions).some(creates));
  const index = fields(outer).index;
  const program = typeof index === 'number' ? fields(top[index]).programId : null;
  return mintAddress(program) && program !== pumpProgram ? program : null;
}
