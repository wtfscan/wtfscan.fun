import { fields } from '../_shared/coingecko.ts';
import type { FreshCandidate, FreshSource } from '../_shared/capital-flow.ts';
import { classifyFresh, freshMethodology, lookupFresh, type FreshClass, type FreshEvidence, type FreshRpcMethod } from '../_shared/fresh-wallets.ts';

export const freshCandidateLimit = 6;
const concurrency = 2;

export type FreshStore = {
  read(wallets: string[]): Promise<FreshEvidence[]>;
  /** One in-flight lookup per address. Null when cached, already leased or over the per-analysis allowance. */
  lease(wallet: string): Promise<string | null>;
  /** 'ok', 'rate_limited' (retry shortly) or a terminal refusal. */
  reserve(wallet: string, lease: string, method: FreshRpcMethod): Promise<string>;
  finish(wallet: string, lease: string, evidence: FreshEvidence | null): Promise<unknown>;
  suspend(): Promise<unknown>;
};

/**
 * Search-first Fresh enrichment. Reuses every unexpired cache row, then inspects at most six uncached,
 * unclassified wallets by observed gross volume. Each inspected wallet uses at most two Helius reads,
 * each reserved in the shared ledger first. Refusals and failures leave the wallet unknown.
 */
export function freshSource(store: FreshStore, key: string, until: number, cacheOnly: boolean,
  request: typeof fetch = fetch, now = () => Date.now()): FreshSource {
  return async (candidates, older, cutoff) => {
    const classes = new Map<string, FreshClass>();
    const wallets = candidates.map(({ wallet }) => wallet);
    const cached = new Map<string, FreshEvidence>();
    for (let offset = 0; offset < wallets.length; offset += 500) {
      for (const row of await store.read(wallets.slice(offset, offset + 500))) {
        if (row?.method === freshMethodology && typeof row.wallet === 'string') cached.set(row.wallet, row);
      }
    }
    let cacheHits = 0;
    for (const { wallet } of candidates) {
      const row = cached.get(wallet);
      if (!row) continue;
      cacheHits++;
      classes.set(wallet, classifyFresh(row, cutoff));
    }
    const selected = cacheOnly || !key ? [] : candidates
      .filter(({ wallet, classified }) => !classified && !older.has(wallet) && !cached.has(wallet))
      .sort((a: FreshCandidate, b: FreshCandidate) => b.volumeUsd - a.volumeUsd || (a.wallet < b.wallet ? -1 : 1))
      .slice(0, freshCandidateLimit);
    const url = new URL('https://mainnet.helius-rpc.com/');
    url.searchParams.set('api-key', key);
    let lookups = 0;
    let suspended = false;
    let next = 0;
    async function inspect(wallet: string) {
      if (suspended || now() >= until) return;
      const lease = await store.lease(wallet).catch(() => null);
      if (!lease) return;
      let evidence: FreshEvidence | null = null;
      let refused = false;
      try {
        lookups++;
        evidence = await lookupFresh(async (method, params) => {
          let permit = 'rate_limited';
          while (permit === 'rate_limited' && !suspended && now() + 600 < until) {
            permit = await store.reserve(wallet, lease, method).catch(() => 'budget_unavailable');
            if (permit === 'rate_limited') await new Promise((resolve) => setTimeout(resolve, 550));
          }
          if (permit !== 'ok') {
            refused = true;
            throw new Error(permit);
          }
          const response = await request(url, {
            method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
            signal: AbortSignal.timeout(Math.max(1, Math.min(5_000, until - now()))),
          });
          const body = response.ok ? fields(await response.json().catch(() => null)) : null;
          if (!response.ok) await response.body?.cancel().catch(() => {});
          const code = fields(body?.error).code;
          if (response.status === 429 || response.status === 402 || code === 429 || code === -32429) {
            suspended = true;
            await store.suspend().catch(() => {});
          }
          if (!body || body.jsonrpc !== '2.0' || body.id !== 1 || body.error || !Object.hasOwn(body, 'result')) throw new Error('provider');
          return body.result;
        }, wallet, cutoff, now() / 1000);
        // A refused reservation is not provider evidence; cache nothing for it.
        if (refused && (evidence.reason === 'provider_failure' || evidence.reason === 'corroboration_unavailable')) evidence = null;
      } finally {
        await store.finish(wallet, lease, evidence).catch(() => {});
      }
      if (evidence) classes.set(wallet, classifyFresh(evidence, cutoff));
    }
    async function worker() {
      while (next < selected.length) await inspect(selected[next++].wallet).catch(() => {});
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, selected.length) }, worker));
    return { classes, cacheHits, lookups, selected: selected.length };
  };
}
