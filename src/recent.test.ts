import { expect, it, vi } from 'vitest';
import { drainedAfterEvent, feedHandler } from '../supabase/functions/feed/service.ts';
import { scannerDatabase } from '../supabase/functions/_shared/scanner-db.ts';

const mint = 'So11111111111111111111111111111111111111112';
const stamp = '2026-12-10T12:04:00.000Z';

it('validates and limits the public Recent read and only serializes bounded public fields', async () => {
  const request = vi.fn<typeof fetch>(async (input, init) => {
    expect(String(input)).toBe('https://db.test/rest/v1/rpc/m8_recent');
    expect(JSON.parse(String(init?.body))).toEqual({ p_limit: 2, p_before_at: null, p_before_mint: null });
    return Response.json([{ mint, window: '15M', analyzed_at: stamp, name: 'Wrapped SOL', symbol: 'SOL',
      correction: 'private', valuation_kind: 'fdv', valuation_usd: 30, change_percent: 2.5, image_url: 'data:text/html,no',
      observed_volume_usd: 1234.5, summary: { version: 1, state: 'complete' }, snapshot_id: '6f1c2a90-4b7e-4d61-9a1f-2f4c8e9b0d11' },
    { mint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', window: '5M', analyzed_at: stamp, summary: null }]);
  });
  const run = feedHandler(scannerDatabase({ url: 'https://db.test', secret: 'internal' }, request));
  for (const suffix of ['?limit=21', '?limit=0', '?cursor=bad', '?cursor=' + stamp + '_0OIl', '?limit=01', '?limit=5&limit=2', '?mint=' + mint]) {
    expect((await run(new Request('https://edge.test/feed/recent' + suffix))).status).toBe(400);
  }
  expect((await run(new Request('https://edge.test/feed/recent', { method: 'POST' }))).status).toBe(405);
  expect(request).not.toHaveBeenCalled();
  const response = await run(new Request('https://edge.test/functions/v1/feed/recent?limit=1'));
  expect(response.headers.get('cache-control')).toMatch(/max-age/);
  expect(await response.json()).toEqual({ analyses: [{
    token: { mint, name: 'Wrapped SOL', symbol: 'SOL', imageUrl: null, valuation: { kind: 'fdv', usd: 30 } },
    window: '15M', changePercent: 2.5, analyzedAt: stamp, observedVolumeUsd: 1234.5, summary: { version: 1, state: 'complete' },
    snapshotId: '6f1c2a90-4b7e-4d61-9a1f-2f4c8e9b0d11',
  }], nextCursor: stamp + '_' + mint });
  expect(request).toHaveBeenCalledTimes(1);
});

it('hydrates ranked events from one bounded metadata-cache read while preserving event valuation and timestamps', async () => {
  const image = 'https://coin-images.coingecko.com/coins/images/1/small/real.jpg';
  const current = 'https://assets.coingecko.com/images/old.png';
  const request = vi.fn<typeof fetch>(async (input, init) => {
    const pathname = new URL(String(input)).pathname;
    if (pathname.endsWith('/token_metadata_cache')) {
      expect(new URL(String(input)).searchParams.get('mint')).toBe('in.(' + mint + ')');
      expect(init?.body).toBeUndefined();
      return Response.json([{ mint, image_url: image, pool: null, liquidity: null, fetched_at: stamp }]);
    }
    expect(pathname).toContain('/m7_feed');
    return Response.json({ high: 2, rows: [current, 'http://broken.test/logo.png'].map((imageUrl, index) => ({
      hour: 1, score: 2 - index, id: 2 - index,
      event: { token: { mint, imageUrl, valuation: { kind: 'market_cap', usd: 42 } }, timestamp: stamp },
    })) });
  });
  const run = feedHandler(scannerDatabase({ url: 'https://db.test', secret: 'internal' }, request));
  const data = await (await run(new Request('https://edge.test/feed?limit=2'))).json();
  expect(data).toMatchObject({ events: [
    { id: 2, timestamp: stamp, token: { imageUrl: current, imageFallbackUrl: image, valuation: { kind: 'market_cap', usd: 42 } } },
    { id: 1, timestamp: stamp, token: { imageUrl: image, valuation: { kind: 'market_cap', usd: 42 } } },
  ] });
  expect(request).toHaveBeenCalledTimes(2);
});

it('only serves a cached GeckoTerminal asset with a bounded raster content type and no redirects', async () => {
  const allowed = 'https://assets.geckoterminal.com/nu5we2qsxub00bd94itvc4umqsid';
  let source = allowed;
  let type = 'image/png';
  let body = new Uint8Array([137, 80, 78, 71]);
  const fromDb = vi.fn<typeof fetch>(async (input, init) => {
    expect(new URL(String(input)).pathname).toBe('/rest/v1/rpc/m6_cached_images');
    expect(JSON.parse(String(init?.body))).toEqual({ p_mints: [mint] });
    return Response.json([{ mint, image_url: source }]);
  });
  const image = vi.fn<typeof fetch>(async (input, init) => {
    expect(String(input)).toBe(allowed);
    expect(init).toMatchObject({ redirect: 'error', credentials: 'omit' });
    return new Response(body, { headers: { 'content-type': type } });
  });
  const run = feedHandler(scannerDatabase({ url: 'https://db.test', secret: 'internal' }, fromDb), image);
  const url = 'https://edge.test/feed/image?mint=' + mint;
  expect((await run(new Request(url + '&url=https://example.com/image'))).status).toBe(400);
  expect(fromDb).not.toHaveBeenCalled();
  const response = await run(new Request(url));
  expect(response.status).toBe(200);
  expect(response.headers.get('access-control-allow-origin')).toBe('*');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  expect(await response.arrayBuffer()).toEqual(body.buffer);

  source = 'https://example.com/logo.png';
  expect((await run(new Request(url))).status).toBe(404);
  expect(image).toHaveBeenCalledTimes(1);
  source = allowed;
  type = 'text/html';
  expect((await run(new Request(url))).status).toBe(404);
  type = 'image/png';
  body = new Uint8Array(384 * 1024 + 1);
  expect((await run(new Request(url))).status).toBe(404);
});

const pain = '9W3UPop1zGVHenD9nxgaGBHYbAnY896dJjhe8ugohvPE';
const painPool = 'HYTnEF6H1wB1VRK1zdsudG5KG6mC4XTkJiesTqM32NQu';
// Retained production event 719 (TASK-041): genuine at 11:04 UTC, pool drained by 13:59 UTC.
const painEvent = { token: { mint: pain, symbol: 'PAIN', imageUrl: null }, window: '5M', timestamp: '2026-12-11T11:04:00.000Z',
  pool: { address: painPool }, liquidityUsd: 14962.6628, price: { changePercent: 77.89948061 } };
const painCache = { mint: pain, image_url: null, pool: painPool, liquidity: 0.0057, fetched_at: '2026-12-11T13:59:06.743Z' };

it('drops a Trending event whose pool drained after the event, using only stored metadata', () => {
  expect(drainedAfterEvent(painEvent, painCache)).toBe(true);
  expect(drainedAfterEvent(painEvent, { ...painCache, liquidity: 14000 })).toBe(false);
  expect(drainedAfterEvent(painEvent, { ...painCache, pool: 'Other' })).toBe(false);
  expect(drainedAfterEvent(painEvent, { ...painCache, fetched_at: '2026-12-11T11:00:00Z' })).toBe(false);
  expect(drainedAfterEvent(painEvent, undefined)).toBe(false);
});

it('serves a retained event snapshot read-only, flags a drained pool, and 404s expired snapshots', async () => {
  const paths: string[] = [];
  const request = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    paths.push(url.pathname);
    expect(init?.method ?? 'GET').toBe('GET');
    if (url.pathname.endsWith('/token_metadata_cache')) return Response.json([painCache]);
    if (url.pathname.endsWith('/discovery_events')) {
      return Response.json(url.searchParams.get('id') === 'eq.719' ? [{ id: 719, event: painEvent, published_at: stamp }] : []);
    }
    if (url.pathname.endsWith('/recent_analyses')) {
      return Response.json([{ mint, window: '15M', analyzed_at: stamp, name: 'Wrapped SOL', symbol: 'SOL', image_url: null,
        valuation_kind: 'market_cap', valuation_usd: 9, change_percent: 1, observed_volume_usd: 5, summary: null }]);
    }
    throw new Error('unexpected ' + url.pathname);
  });
  const run = feedHandler(scannerDatabase({ url: 'https://db.test', secret: 'internal' }, request));
  const event = await (await run(new Request('https://edge.test/feed/snapshot?event=719'))).json();
  expect(event).toMatchObject({ kind: 'event', drained: true, event: { id: 719, timestamp: painEvent.timestamp, window: '5M',
    liquidityUsd: 14962.6628, price: { changePercent: 77.89948061 } } });
  expect((await run(new Request('https://edge.test/feed/snapshot?event=720'))).status).toBe(404);
  const scan = await (await run(new Request('https://edge.test/feed/snapshot?mint=' + mint + '&at=' + stamp))).json();
  expect(scan).toMatchObject({ kind: 'scan', analysis: { window: '15M', analyzedAt: stamp } });
  expect((await run(new Request('https://edge.test/feed/snapshot?mint=' + mint + '&at=2026-12-10T00:00:00Z'))).status).toBe(404);
  for (const query of ['', '?event=0', '?event=1&event=2', '?event=1&mint=' + mint, '?mint=bad&at=' + stamp, '?mint=' + mint]) {
    expect((await run(new Request('https://edge.test/feed/snapshot' + query))).status).toBe(400);
  }
  expect(paths.every((path) => path.startsWith('/rest/v1/'))).toBe(true);
});
