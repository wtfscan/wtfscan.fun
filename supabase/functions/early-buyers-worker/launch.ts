// TASK-045: launch proofs from instruction structure, for Pump.fun creates at any call depth (direct or through a
// launcher's CPI) and for Raydium LaunchLab. Every account the proof relies on is derived independently from the mint;
// nothing is taken from a pool's creation time, a provider label or the mint suffix.
import { fields, list } from '../_shared/coingecko.ts';
import { mintAddress } from '../_shared/mint.ts';
import { decode, definitions, findAddress, pumpProgram, signatureAddress, type AutomaticProof } from './pump.ts';

export const launchLabProgram = 'LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj';
const associatedToken = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const tokenPrograms = new Set(['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb']);
const splToken = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

// Anchor discriminators: sha256('global:<name>')[0..8].
const launchLab = {
  creates: { afaf6d1f0d989bed: 'initialize', '4399af27da102620': 'initialize_v2', '25be7ede2c9aab11': 'initialize_with_token_2022' },
  buys: { faea0d7bd59c13ec: 'buy_exact_in', '18d3742869039938': 'buy_exact_out' },
  sells: { '9527de9bd37c981a': 'sell_exact_in', '5fc8472208090ba6': 'sell_exact_out' },
} as const;
const pumpSells = { '33e685a4017f83ad': 'sell' } as const;

export type Venue = 'pump' | 'raydium-launchlab';
type Row = { program: string; accounts: string[]; data: string | null; parsed: Record<string, unknown>; depth: number; top: number };

function discriminator(data: string | null) {
  if (!data || data.length > 2048) return null;
  return Array.from(decode(data).subarray(0, 8), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Every instruction in execution order: each top-level instruction, then its inner instructions in recorded order, with
 * the call depth. Malformed traces (an unplaceable inner instruction or a skipped stack level) return null.
 */
export function flatten(body: unknown): Row[] | null {
  const tx = fields(body);
  const top = list(fields(fields(tx.transaction).message).instructions);
  const inner = list(fields(tx.meta).innerInstructions);
  if (inner.some((trace) => { const index = fields(trace).index; return typeof index !== 'number' || index < 0 || index >= top.length; })) return null;
  const rows: Row[] = [];
  const make = (raw: unknown, depth: number, index: number): Row => {
    const ix = fields(raw);
    return { program: typeof ix.programId === 'string' ? ix.programId : '', depth, top: index,
      accounts: list(ix.accounts).filter((account): account is string => typeof account === 'string'),
      data: typeof ix.data === 'string' ? ix.data : null, parsed: fields(ix.parsed) };
  };
  for (const [index, raw] of top.entries()) {
    rows.push(make(raw, 1, index));
    const traces = inner.filter((trace) => fields(trace).index === index);
    if (traces.length > 1) return null;
    let depth = 1;
    for (const child of list(fields(traces[0]).instructions)) {
      const height = fields(child).stackHeight;
      if (typeof height !== 'number' || !Number.isInteger(height) || height < 2 || height > depth + 1) return null;
      depth = height;
      rows.push(make(child, height, index));
    }
  }
  return rows;
}

/** Indexes of the instructions called, directly or not, by `rows[at]`. */
function subtree(rows: Row[], at: number) {
  const out: number[] = [];
  for (let index = at + 1; index < rows.length && rows[index].top === rows[at].top && rows[index].depth > rows[at].depth; index++) out.push(index);
  return out;
}

const transfer = (row: Row) => tokenPrograms.has(row.program) && (row.parsed.type === 'transfer' || row.parsed.type === 'transferChecked');
const info = (row: Row) => fields(row.parsed.info);

type Launch = {
  venue: Venue; pool: string; vault: string; authority: string; tokenProgram: string; create: string;
  quoteMint?: string; tx: number; at: number; createIndex: number; route: 'top_level' | 'cpi'; launcher: string; signature: string; slot: number;
};

/** The single create of this mint's launch venue in one transaction, with the mint initialized inside it. */
async function findCreate(rows: Row[], mint: string, venue: Venue, curve: string | null) {
  const found: Omit<Launch, 'tx' | 'signature' | 'slot' | 'route' | 'launcher' | 'at' | 'createIndex'>[] = [];
  const at: number[] = [];
  for (const [index, row] of rows.entries()) {
    const code = discriminator(row.data);
    if (!code || !row.accounts.includes(mint)) continue;
    if (venue === 'pump' && row.program === pumpProgram && curve) {
      const def = definitions.find((entry) => entry.discriminator === code && !('wallet' in entry));
      if (!def || row.accounts[def.mint] !== mint || row.accounts[def.curve] !== curve) continue;
      found.push({ venue, pool: curve, vault: row.accounts[def.vault], authority: curve, tokenProgram: row.accounts[def.tokenProgram], create: def.name });
      at.push(index);
    } else if (venue === 'raydium-launchlab' && row.program === launchLabProgram && code in launchLab.creates) {
      // The pool is the program-derived address of (mint, quote); the quote must be one of the create's own accounts.
      for (const quote of new Set(row.accounts)) {
        if (quote === mint || !mintAddress(quote)) continue;
        const pool = await findAddress(['pool', { address: mint }, { address: quote }], launchLabProgram);
        if (!pool || !row.accounts.includes(pool)) continue;
        const vault = await findAddress(['pool_vault', { address: pool }, { address: mint }], launchLabProgram);
        const authority = await findAddress(['vault_auth_seed'], launchLabProgram);
        if (!vault || !authority || !row.accounts.includes(vault)) continue;
        found.push({ venue, pool, vault, authority, tokenProgram: '', create: launchLab.creates[code as keyof typeof launchLab.creates], quoteMint: quote });
        at.push(index);
      }
    }
  }
  if (found.length !== 1) return null;
  const create = found[0];
  // Token identity: the mint itself is initialized inside this create, so no earlier venue can have traded it.
  const init = subtree(rows, at[0]).map((index) => rows[index]).filter((row) => tokenPrograms.has(row.program)
    && (row.parsed.type === 'initializeMint' || row.parsed.type === 'initializeMint2') && info(row).mint === mint);
  if (init.length !== 1) return null;
  const tokenProgram = init[0].program;
  if (create.venue === 'pump') {
    // The curve's token vault is its associated token account for this mint and token program.
    const vault = await findAddress([{ address: create.pool }, { address: tokenProgram }, { address: mint }], associatedToken);
    if (create.tokenProgram !== tokenProgram || vault !== create.vault) return null;
  }
  return { ...create, tokenProgram, at: at[0] };
}

function buyOf(row: Row, launch: Launch, mint: string) {
  const code = discriminator(row.data);
  if (!code || !row.accounts.includes(launch.pool) || !row.accounts.includes(mint)) return null;
  if (launch.venue === 'pump' && row.program === pumpProgram) {
    const def = definitions.find((entry) => entry.discriminator === code);
    if (!def || row.accounts[def.mint] !== mint || row.accounts[def.curve] !== launch.pool) return code in pumpSells ? 'sell' : null;
    if (!('wallet' in def)) return 'sell'; // A second create is never a buy.
    return { name: def.name, wallet: row.accounts[def.wallet], destination: row.accounts[def.destination], vault: row.accounts[def.vault] };
  }
  if (launch.venue === 'pump' && row.program === pumpProgram && code in pumpSells) return 'sell';
  if (launch.venue === 'raydium-launchlab' && row.program === launchLabProgram) {
    if (code in launchLab.sells) return 'sell';
    if (!(code in launchLab.buys) || !row.accounts.includes(launch.vault)) return null;
    return { name: launchLab.buys[code as keyof typeof launchLab.buys], wallet: row.accounts[0], destination: null, vault: launch.vault };
  }
  return null;
}

/**
 * Oldest-first, successful-only history of the venue account (Pump curve) or the mint (LaunchLab). The first entry must
 * create the launch. The first later instruction, at any depth, that trades the pool or moves tokens in or out of its
 * vault must be a buy whose own vault transfer pays the transaction's signer: that buy is the launch.
 */
export async function structuredLaunchProof(history: unknown[], mint: string, venue: Venue, curve: string | null,
  discovery: AutomaticProof['provenance']['discovery']): Promise<AutomaticProof | null> {
  if (!mintAddress(mint) || history.length > 8) return null;
  let launch: Launch | null = null;
  let lastSlot = 0;
  for (const [tx, raw] of history.entries()) {
    const body = fields(raw);
    const meta = fields(body.meta);
    const message = fields(fields(body.transaction).message);
    const signature = list(fields(body.transaction).signatures)[0];
    const { slot, blockTime } = body;
    if (!signatureAddress(signature) || meta.err !== null || typeof slot !== 'number' || !Number.isSafeInteger(slot)
      || slot <= 0 || slot < lastSlot || typeof blockTime !== 'number' || !Number.isSafeInteger(blockTime) || blockTime <= 0) return null;
    lastSlot = slot;
    const rows = flatten(raw);
    if (!rows) return null;
    let start = 0;
    if (!launch) {
      const create = await findCreate(rows, mint, venue, curve);
      if (!create) return null;
      const top = rows.find((row) => row.top === rows[create.at].top && row.depth === 1)!;
      launch = { ...create, tx, route: rows[create.at].depth === 1 ? 'top_level' : 'cpi', launcher: top.program,
        signature, slot, at: create.at, createIndex: rows[create.at].top };
      start = create.at + 1;
      // The create's own subtree is part of the create (its mint-to fills the vault).
      while (start < rows.length && subtree(rows, create.at).includes(start)) start++;
    }
    for (let index = start; index < rows.length; index++) {
      const row = rows[index];
      const buy = buyOf(row, launch, mint);
      if (buy === 'sell') return null;
      if (!buy) {
        // Anything else that moves this token into or out of the vault before the first buy fails closed.
        if (transfer(row) && [info(row).source, info(row).destination].includes(launch.vault)) return null;
        continue;
      }
      const keys = list(message.accountKeys).map(fields);
      const signer = keys.some((key) => key.pubkey === buy.wallet && key.signer === true);
      if (!signer || !mintAddress(buy.wallet) || buy.vault !== launch.vault) return null;
      // The buy's own vault transfer, one call level below it, pays a token account owned by the buyer.
      const paid = subtree(rows, index).map((at) => rows[at]).filter((child) => child.depth === row.depth + 1 && transfer(child)
        && info(child).source === launch!.vault && info(child).authority === launch!.authority)[0];
      if (!paid || paid.program !== launch.tokenProgram) return null;
      const destination = info(paid).destination;
      const owned = list(meta.postTokenBalances).some((entry) => {
        const balance = fields(entry);
        return balance.mint === mint && balance.owner === buy.wallet && typeof balance.accountIndex === 'number'
          && keys[balance.accountIndex]?.pubkey === destination;
      });
      const checked = paid.parsed.type === 'transferChecked' && info(paid).mint === mint;
      const legacy = paid.parsed.type === 'transfer' && paid.program === splToken;
      const amount = checked ? fields(info(paid).tokenAmount).amount : legacy ? info(paid).amount : null;
      if (!owned || !mintAddress(destination) || destination === launch.vault || (buy.destination && buy.destination !== destination)
        || (!checked && !legacy) || typeof amount !== 'string' || !/^[1-9]\d{0,19}$/.test(amount)) return null;
      const separate = launch.tx !== tx;
      return {
        curve: launch.pool, trading_start: blockTime, launch_slot: slot, launch_signature: signature, launch_wallet: buy.wallet,
        provenance: { provider: 'helius', commitment: 'finalized', discovery, create: launch.create, buy: buy.name,
          createIndex: launch.createIndex, buyIndex: row.top, tokenProgram: launch.tokenProgram, transferAmount: amount,
          venue, route: launch.route, launcher: launch.launcher, proofVersion: 2,
          ...(launch.quoteMint && { quoteMint: launch.quoteMint }),
          ...(separate && { createSignature: launch.signature, createSlot: launch.slot }) },
      };
    }
  }
  return null;
}

/** The LaunchLab pool a stored proof names, re-derived from the mint and the proof's quote mint. */
export async function launchLabPool(mint: string, quote: unknown) {
  return mintAddress(quote) ? await findAddress(['pool', { address: mint }, { address: quote }], launchLabProgram) : null;
}
