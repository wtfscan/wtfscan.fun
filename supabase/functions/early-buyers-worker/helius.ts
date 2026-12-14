import { fields } from '../_shared/coingecko.ts';

export type HeliusMethod = 'getTransaction' | 'getBlock' | 'getSignaturesForAddress' | 'getTransactionsForAddress';
export type SolanaRead = (method: HeliusMethod, params: unknown[]) => Promise<unknown>;

export class VerificationError extends Error {
  readonly status: 'provider_failure' | 'budget_failure';

  constructor(status: VerificationError['status'], reason: string = status) {
    super(reason);
    this.status = status;
  }
}

// The budget conservatively reserves 10 credits each in SQL. Requests contain
// exactly one allowlisted read and use a fixed host with redirects disabled.
export function helius(key: string, reserve: (method: HeliusMethod) => Promise<string>,
  release: () => Promise<unknown>, deadline: number, request: typeof fetch = fetch, onRateLimit?: () => Promise<unknown>): SolanaRead {
  const url = new URL('https://mainnet.helius-rpc.com/');
  url.searchParams.set('api-key', key);
  return async (method, params) => {
    const remaining = () => deadline - Date.now();
    let permit = 'rate_limited';
    while (permit === 'rate_limited' && remaining() > 1000) {
      permit = await reserve(method);
      if (permit === 'rate_limited') await new Promise((resolve) => setTimeout(resolve, 550));
    }
    if (permit !== 'ok') throw new VerificationError('budget_failure',
      permit === 'rate_limited' && remaining() <= 1000 ? 'worker_time_limit' : permit);
    try {
      if (remaining() <= 0) throw new VerificationError('provider_failure', 'worker_time_limit');
      const response = await request(url, {
        method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(Math.min(method === 'getBlock' ? 8500 : 5000, remaining())),
      });
      if (response.status === 429 || response.status === 402) await onRateLimit?.();
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new VerificationError('provider_failure');
      }
      const body = fields(await response.json());
      if (fields(body.error).code === -32429 || fields(body.error).code === 429) await onRateLimit?.();
      if (body.jsonrpc !== '2.0' || body.id !== 1 || body.error || !Object.hasOwn(body, 'result')) {
        throw new VerificationError('provider_failure');
      }
      return body.result;
    } catch (error) {
      throw error instanceof VerificationError ? error : new VerificationError('provider_failure');
    } finally {
      await release().catch(() => {}); // A crashed worker leaves a short, fail-closed permit expiry.
    }
  };
}
