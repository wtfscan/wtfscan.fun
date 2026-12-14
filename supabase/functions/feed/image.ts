import { mintAddress } from '../_shared/mint.ts';
import { geckoTerminalImage } from '../_shared/token-image.ts';
import type { scannerDatabase } from '../_shared/scanner-db.ts';

const maxBytes = 384 * 1024;
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif']);

export async function cachedImage(db: ReturnType<typeof scannerDatabase>, params: URLSearchParams, request: typeof fetch, headers: Record<string, string>) {
  const error = (code: number, message: string) => Response.json({ error: message }, { status: code, headers: { ...headers, 'cache-control': 'no-store' } });
  const mint = params.get('mint');
  if ([...params.keys()].length !== 1 || !mintAddress(mint)) return error(400, 'invalid_input');
  try {
    const [record] = await db.rpc<{ image_url: string }[]>('m6_cached_images', { p_mints: [mint] });
    const source = geckoTerminalImage(record?.image_url);
    if (!source) return error(404, 'image_unavailable');

    const response = await request(source, { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(4000) });
    const type = response.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase() ?? '';
    if (!response.ok || !response.body || !imageTypes.has(type) || Number(response.headers.get('Content-Length')) > maxBytes) {
      await response.body?.cancel();
      return error(404, 'image_unavailable');
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maxBytes) {
          await reader.cancel();
          return error(404, 'image_unavailable');
        }
        chunks.push(Uint8Array.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    if (!bytes) return error(404, 'image_unavailable');
    return new Response(new Blob(chunks, { type }), { headers: {
      ...headers, 'content-type': type, 'cache-control': 'public, max-age=3600', 'x-content-type-options': 'nosniff',
    } });
  } catch {
    return error(404, 'image_unavailable');
  }
}
