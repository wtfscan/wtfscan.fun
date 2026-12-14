import { client, fields } from '../_shared/coingecko.ts';
import { network } from '../_shared/discovery.ts';
import { readWhaleSnapshot, whaleLiveSeconds, whaleMethodology, type WhaleSnapshot } from '../_shared/whale-holders.ts';
import type { Database, Job } from './database.ts';

export async function loadWhales(db: Database, job: Job, config: { key: string; whaleKey: string },
  live: boolean, reserveCoin: () => Promise<boolean>, deadline: number, request: typeof fetch) {
  if (!config.whaleKey || Date.now() >= deadline) return null;
  const liveUntil = (job.cutoff + whaleLiveSeconds) * 1000;
  const liveJob = live && Date.now() < liveUntil ? job.id : null;
  const until = Math.min(liveUntil, deadline, Date.now() + 11_000);
  const claimCache = (capture: boolean) => db.claimWhales(job.mint, whaleMethodology, job.cutoff, capture, liveJob);
  let claim = await claimCache(liveJob !== null);
  while (claim && 'pending' in claim && Date.now() + 350 < until) {
    await new Promise<void>((resolve) => setTimeout(resolve, 350));
    claim = await claimCache(false);
  }
  if (!claim) return null;
  if ('snapshot' in claim) return claim.snapshot;
  if (!('lease' in claim)) return null;
  const { lease } = claim;
  const url = new URL('https://mainnet.helius-rpc.com/');
  url.searchParams.set('api-key', config.whaleKey);
  const boundedFetch: typeof fetch = (input, init) => {
    const remaining = until - Date.now();
    if (remaining <= 0) return Promise.reject(new Error('holder_acquisition_closed'));
    return request(input, { ...init, redirect: 'error',
      signal: AbortSignal.any([init?.signal ?? AbortSignal.timeout(3_000), AbortSignal.timeout(remaining)]),
    });
  };
  let snapshot: WhaleSnapshot | null = null;
  const api = client(config.key, 0, () => Date.now() < until ? reserveCoin() : Promise.resolve(false),
    boundedFetch, { maxAttempts: 1, maxRetryDelayMs: 0 });
  const holders = api.get('whale_holder_labels', network + '/tokens/' + job.mint + '/top_holders', { holders: 40 }).catch(() => undefined);
  let saved = false;
  try {
    snapshot = await readWhaleSnapshot(async (method, params) => {
      if (Date.now() >= until || !await db.reserveWhaleRpc(job.mint, whaleMethodology, lease)) return null;
      const response = await boundedFetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return null;
      }
      const result = fields(await response.json());
      return result.jsonrpc === '2.0' && result.id === 1 && !result.error ? result.result : null;
    }, job.mint, holders);
  } finally {
    await holders;
    saved = await db.finishWhales(job.mint, whaleMethodology, lease, snapshot).catch(() => false);
  }
  return saved && snapshot && snapshot.capturedAt <= job.cutoff + whaleLiveSeconds ? snapshot : null;
}
