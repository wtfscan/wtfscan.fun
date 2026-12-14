import type { Database } from './database.ts';
import { createHandler, settings } from './service.ts';

export function validationHandler(config: ReturnType<typeof settings>, db: Database,
  background: (task: Promise<void>) => void, request: typeof fetch = fetch) {
  const publicHandler = createHandler(config, db, background, request);
  return async (incoming: Request) => {
    const token = incoming.headers.get('x-wtfscan-validation-token');
    if (token === null) return publicHandler(incoming);
    const forbidden = () => Response.json({ error: 'validation_closed' }, { status: 403 });
    if (config.daily !== 0 || !/^[0-9a-f]{64}$/.test(token)) return forbidden();

    try {
      const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
      const digest = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
      if (!await db.validationOpen(digest)) return forbidden();
      const validate = createHandler({ ...config, daily: 150, validation: 0 }, {
        ...db,
        claim: (mint, window, id) => db.claim(mint, window, id),
        reserve: (job) => db.reserveValidation(digest, job, null),
        reserveContext: async (mint) => await db.reserveValidation(digest, null, mint) === 'ok',
        claimEarlyBuyers: (mint, cutoff, _allow, method) => db.claimEarlyBuyers(mint, cutoff, false, method),
      }, background, request);
      return await validate(incoming);
    } catch {
      return Response.json({ error: 'database_unavailable' }, { status: 503 });
    }
  };
}
