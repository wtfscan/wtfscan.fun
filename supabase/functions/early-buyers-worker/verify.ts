import { attrs, fields, list, pageSize, paginate, type Get, type PageResult } from '../_shared/coingecko.ts';
import { network } from '../_shared/discovery.ts';
import { parseTrade } from '../_shared/trades.ts';
import { pool as parsePool } from '../_shared/discovery.ts';
import { verifyIndexedBuyers } from '../analysis/early-buyers.ts';
import { VerificationError, type SolanaRead } from './helius.ts';
import { blockLaunchProof, cpiCreator, deriveCurve, historyLaunchProof, signatureAddress, transactionProof, type AutomaticProof } from './pump.ts';
import { launchLabPool, structuredLaunchProof } from './launch.ts';
import { earlyWindow } from '../_shared/cohorts.ts';
import { historicalHorizon, methodology } from '../_shared/early-buyers-candidates.ts';

const window = earlyWindow[methodology].seconds;

export type Candidate = { mint: string; hint: number | null; curve_hint: string | null; proof: AutomaticProof | null };
export type Outcome = { status: 'verified' | 'pending' | 'incomplete' | 'provider_failure' | 'budget_failure'
    | 'unsupported_launch' | 'outside_horizon';
  reason: string; proof?: AutomaticProof; wallets?: string[]; retry?: boolean; rows?: number; pages?: number; indexedThrough?: number };
const finalized = { commitment: 'finalized' };
const finalizedTransaction = { ...finalized, maxSupportedTransactionVersion: 1 };

export async function verifyCandidate(candidate: Candidate, get: Get, rpc: SolanaRead, now: number, pagesAvailable: () => number,
  saveProof: (proof: AutomaticProof) => Promise<void>, discoveryPages = () => Math.min(2, pagesAvailable()), rowLimit?: number): Promise<Outcome> {
  const { mint, hint, curve_hint } = candidate;
  // The launch account is re-derived for the venue a stored proof names: the Pump curve, or the LaunchLab pool.
  const storedVenue = candidate.proof?.provenance.venue;
  const curve = storedVenue === 'raydium-launchlab'
    ? await launchLabPool(mint, candidate.proof!.provenance.quoteMint) : await deriveCurve(mint);
  if (!curve || (curve_hint && curve_hint !== curve)) return { status: 'incomplete', reason: 'curve_mismatch' };
  const path = network + '/tokens/' + mint + '/trades/range';
  let proof = candidate.proof;
  let discoveryRows = 0;
  if (!proof) {
    const tried = new Set<string>();
    async function check(signature: string, source: AutomaticProof['provenance']['discovery'], slot: number) {
      tried.add(signature);
      const result = await rpc('getTransaction', [signature, { ...finalizedTransaction, encoding: 'jsonParsed' }]);
      if (result === null) return null;
      const verified = transactionProof(result, mint, curve!, signature, source);
      return verified?.launch_slot === slot && verified.trading_start <= now ? verified : null;
    }
    let anchor: string | undefined;
    if (hint && hint <= now && discoveryPages() > 0) {
      const discovery = await paginate(get, 'early_buyers_discover', path,
        { from: Math.max(1, hint - 30), to: Math.min(now, hint + 90), include_anomalous: true }, discoveryPages(), { rowLimit });
      discoveryRows = discovery.rows.length;
      const buys = discovery.rows.flatMap((row) => {
        const trade = parseTrade(row, mint);
        const slot = attrs(row).block_number;
        return trade.pool === curve && trade.dex === 'pump-fun' && trade.direction === 'buy' && trade.timestamp !== null
          && trade.timestamp >= hint - 30 && trade.timestamp <= hint + 90
          && (trade.toAmount ?? 0) > 0 && (trade.fromAmount ?? 0) > 0
          && typeof slot === 'number' && Number.isSafeInteger(slot) && slot > 0 && signatureAddress(trade.signature)
          ? [{ signature: trade.signature, slot }] : [];
      }).sort((a, b) => a.slot - b.slot);
      const earliestSlot = buys[0]?.slot;
      anchor = buys[0]?.signature;
      if (earliestSlot !== undefined) {
        const signatures = [...new Set(buys.filter((buy) => buy.slot === earliestSlot).map((buy) => buy.signature))];
        if (discovery.termination === 'last_page' && signatures.length === 1) {
          proof = await check(signatures[0], 'indexed_curve_trade', earliestSlot);
        }
        // The indexed slot only identifies where to look. Inspect the entire
        // finalized block so an omitted or reordered trade cannot pick the launch.
        if (!proof) {
          const block = await rpc('getBlock', [earliestSlot, {
            ...finalizedTransaction, transactionDetails: 'full', encoding: 'jsonParsed', rewards: false,
          }]).catch((error: unknown) => {
            if (error instanceof VerificationError && error.status === 'provider_failure') return null;
            throw error;
          });
          proof = blockLaunchProof(block, mint, curve, earliestSlot);
          if (proof && proof.trading_start > now) proof = null;
          if (block === null && discovery.termination === 'last_page' && signatures.length > 1) {
            // Retain one bounded lookup when the provider cannot return a full block.
            proof = await check(signatures.at(-1)!, 'indexed_curve_trade', earliestSlot);
          }
        }
      }
    }
    // A mint-only search has no hint: the oldest finalized history of the derived Pump curve is the
    // discovery. A current pool or a mint suffix is never taken as the launch venue.
    if (!proof && (hint === null || (hint <= now && now - hint <= historicalHorizon))) {
      // The address index locates a transaction. The finalized create-and-buy
      // evidence within that transaction still has to prove canonical trading.
      const response = await rpc('getTransactionsForAddress', [curve, {
        ...finalizedTransaction, transactionDetails: 'full', encoding: 'jsonParsed',
        sortOrder: 'asc', limit: 8, filters: { status: 'succeeded' },
      }]).catch((error: unknown) => {
        if (error instanceof VerificationError && error.status === 'provider_failure') return null;
        throw error;
      });
      const transactions = list(fields(response).data);
      if (hint === null && !Array.isArray(fields(response).data)) {
        return { status: 'provider_failure', reason: 'launch_history_unavailable', retry: true };
      }
      if (hint === null && transactions.length === 0) {
        // No Pump curve history: the mint's own oldest history locates a Raydium LaunchLab launch, if there is one.
        const born = await rpc('getTransactionsForAddress', [mint, {
          ...finalizedTransaction, transactionDetails: 'full', encoding: 'jsonParsed',
          sortOrder: 'asc', limit: 8, filters: { status: 'succeeded' },
        }]).catch((error: unknown) => {
          if (error instanceof VerificationError && error.status === 'provider_failure') return null;
          throw error;
        });
        if (!Array.isArray(fields(born).data)) return { status: 'provider_failure', reason: 'launch_history_unavailable', retry: true };
        proof = await structuredLaunchProof(list(fields(born).data), mint, 'raydium-launchlab', null, 'oldest_mint_history');
        if (proof && proof.trading_start > now) proof = null;
        if (!proof) return { status: 'unsupported_launch', reason: await venue(get, mint) };
      }
      if (!proof && transactions.length <= 8) {
        // Direct top-level create-and-buy first (unchanged), then the structural proof, which also covers a create
        // reached through a launcher's CPI and buys at any call depth.
        proof = historyLaunchProof(transactions, mint, curve)
          ?? await structuredLaunchProof(transactions, mint, 'pump', curve, 'oldest_curve_history');
        if (proof && proof.trading_start > now) proof = null;
      }
      // A CPI-created Pump curve whose structure does not prove the first buy stays unverified, with the launcher named.
      const launcher = hint === null && !proof ? cpiCreator(transactions[0], mint, curve) : null;
      if (launcher) return { status: 'incomplete', reason: `cpi_launch_unconfirmed:${launcher}`.slice(0, 80) };
    }
    // Newest-first signatures only reach the launch for a young curve or below an indexed anchor.
    if (!proof && (anchor || (hint !== null && now - hint < 86_400))) {
      const result = await rpc('getSignaturesForAddress', [curve, { ...finalized, limit: 1000, ...(anchor ? { before: anchor } : {}) }]);
      if (!Array.isArray(result) || result.length > 1000) return { status: 'provider_failure', reason: 'invalid_signature_history', retry: true };
      const oldest = result.map(fields).reverse().find(({ err, signature, slot }) =>
        err === null && signatureAddress(signature) && typeof slot === 'number' && Number.isSafeInteger(slot) && slot > 0);
      if (oldest && !tried.has(oldest.signature as string)) {
        proof = await check(oldest.signature as string, 'curve_signatures', oldest.slot as number);
      }
    }
    if (!proof) return { status: 'incomplete', reason: 'canonical_launch_unconfirmed', retry: hint !== null && now - hint < 1800 };
    if (now - proof.trading_start > historicalHorizon) {
      return { status: 'outside_horizon', reason: `launch_outside_horizon:${proof.trading_start}` };
    }
    if (discoveryRows >= pageSize) proof = { ...proof, provenance: { ...proof.provenance, discoveryRows } };
    await saveProof(proof);
  }

  const expected = proof.provenance.venue === 'raydium-launchlab' ? await launchLabPool(mint, proof.provenance.quoteMint) : await deriveCurve(mint);
  if (!expected || proof.curve !== expected || proof.trading_start > now || now - proof.trading_start > historicalHorizon) {
    return { status: 'incomplete', reason: 'launch_outside_eligibility' };
  }
  const end = proof.trading_start + window;
  if (now < end + 120) return { status: 'pending', reason: 'awaiting_index', proof, retry: true };
  // V2 has no member cap, so only the complete ten-minute range can establish membership.
  const page = await paginate(get, 'early_buyers_launch', path,
    { from: proof.trading_start, to: end, include_anomalous: true }, pagesAvailable(),
    { rowLimit: rowLimit === undefined ? undefined : rowLimit - discoveryRows });
  return verifyMembership(mint, proof, page, rpc, now);
}

export async function verifyMembership(mint: string, proof: AutomaticProof, page: PageResult,
  rpc: SolanaRead, now: number, indexedThrough?: number): Promise<Outcome> {
  const coverage = { rows: page.rows.length, pages: page.pages, indexedThrough: indexedThrough ?? proof.trading_start + window };
  if (page.termination !== 'last_page') return {
    status: page.termination === 'request_failed' ? 'provider_failure' : 'incomplete',
    reason: page.termination, proof, retry: page.termination === 'request_failed', ...coverage,
  };

  let tie: { slot: number; signatures: string[] } | undefined;
  let wallets = verifyIndexedBuyers(mint, proof, page, (slot, signatures) => { tie = { slot, signatures }; }, indexedThrough, methodology);
  if (tie) {
    const block = fields(await rpc('getBlock', [tie.slot, { ...finalizedTransaction, transactionDetails: 'signatures', rewards: false }]));
    const blockhash = block.blockhash;
    const wanted = new Set(tie.signatures);
    const order = Array.isArray(block.signatures) ? block.signatures.filter((signature) => wanted.has(signature)) : [];
    if (order.length !== wanted.size || new Set(order).size !== wanted.size || typeof blockhash !== 'string'
      || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(blockhash)) {
      return { status: 'incomplete', reason: 'cutoff_order_unconfirmed', proof, retry: true, ...coverage };
    }
    proof = { ...proof, order_slot: tie.slot, order_signatures: order, provenance: { ...proof.provenance, orderBlockhash: blockhash } };
    wallets = verifyIndexedBuyers(mint, proof, page, undefined, indexedThrough, methodology);
  }
  if (!wallets) return { status: 'incomplete', reason: 'launch_membership_unconfirmed', proof,
    retry: now - (proof.trading_start + window) < 1800, ...coverage };
  const ids = page.rows.map((row) => {
    const trade = parseTrade(row, mint);
    return JSON.stringify([trade.id, trade.signature, attrs(row).block_number, trade.timestamp, trade.wallet,
      trade.pool, trade.from, trade.to, trade.fromAmount, trade.toAmount]);
  }).sort();
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ids.join('\n')));
  const indexedDigest = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return {
    status: 'verified', reason: indexedThrough === undefined ? 'complete_indexed' : `complete_indexed_prefix_${indexedThrough - proof.trading_start}s`,
    proof: { ...proof, provenance: { ...proof.provenance, indexedDigest } }, wallets, ...coverage,
  };
}

/** Best-effort record of the observed earliest pool venue for an unsupported launch; one bounded request. */
async function venue(get: Get, mint: string) {
  try {
    const body = await get('early_buyers_venue', network + '/tokens/' + mint + '/pools', { page: 1 });
    const earliest = list(body?.data).map(parsePool)
      .filter((pool) => pool.dex && pool.createdAt !== null && (pool.base === mint || pool.quote === mint))
      .sort((a, b) => a.createdAt! - b.createdAt!)[0];
    const dex = earliest?.dex?.replace(/[^a-z0-9_-]/gi, '').slice(0, 40);
    return dex ? `unsupported_launch:${dex}:${earliest!.createdAt}` : 'unsupported_launch';
  } catch {
    return 'unsupported_launch';
  }
}
