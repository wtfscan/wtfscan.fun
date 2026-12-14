import { expect, test, type Page, type Route } from '@playwright/test';
import { deflateSync } from 'node:zlib';
import { fixtureJob, metadata, mint, reviewTime } from './fixtures.ts';
import type { Job } from '../frontend/api.ts';

const token = (window: string) => '/token/' + mint + '?window=' + window;
const progress = (page: Page) => page.locator('.analysis-progress');
const detail = (page: Page) => page.locator('.analysis-progress-detail');
const panel = (page: Page, name: string) => page.getByRole('region', { name });
const imageHost = 'https://coin-images.coingecko.com/coins/images/1/large/token.';

function png(alpha: number) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes: Buffer) => {
    let c = 0xffffffff;
    for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc(body), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(4, 0); header.writeUInt32BE(4, 4); header[8] = 8; header[9] = 6;
  const rows = Buffer.concat(Array.from({ length: 4 }, () => Buffer.from([0, ...Array(4).fill([40, 140, 90, alpha]).flat()])));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

async function serveImage(route: Route, alpha = 255, cors = true) {
  await route.fulfill({ status: 200, contentType: 'image/png', body: png(alpha),
    headers: cors ? { 'access-control-allow-origin': '*' } : {} });
}

async function withImage(page: Page, imageUrl: string | null, job = fixtureJob(mint, '15M')) {
  const meta = { ...metadata(mint), imageUrl };
  await page.route('**/fixtures/analysis?*', (route) => route.fulfill({ json: { ...job, metadata: meta } }));
  await page.route('**/fixtures/analysis/tokens/**', (route) => route.fulfill({
    json: { mint, window: '15M', metadata: meta, chart: null } }));
}

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date(reviewTime));
});

test('shows lifecycle progress while classification runs, without layout shift', async ({ page }) => {
  const initial = fixtureJob(mint, '15M', 'initial-ready');
  const final = fixtureJob(mint, '15M', 'complete');
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/fixtures/analysis?*', (route) => route.fulfill({ json: initial, status: 202, headers: { 'retry-after': '0' } }));
  await page.route('**/fixtures/analysis/jobs/*', async (route) => { await gate; await route.fulfill({ json: final }); });
  await page.goto(token('15M'));
  try {
    await expect(progress(page)).toHaveText("Finding out who's behind the trades…");
    await expect(progress(page)).toHaveAttribute('data-tone', 'running');
    await expect(detail(page)).toHaveText('Initial results are ready. Wallet classification is still in progress.');
    // TASK-043: one main lifecycle status; panels show compact per-group Scanning marks instead of repeated banners.
    await expect(panel(page, 'Wallet flow').locator('.flow-row-waiting[data-state=pending]')).toHaveCount(6);
    await expect(panel(page, 'Price & flow').locator('.status-mark[data-state=pending]')).toHaveCount(6);
    await expect(page.locator('.summary-metrics strong')).toHaveCount(2);
    await expect(page.getByRole('button', { name: 'Share analysis' })).toBeDisabled();
  } finally {
    var before = await page.locator('.analysis-grid').boundingBox();
    release();
  }
  await expect(progress(page)).toHaveText('Scan complete');
  await expect(progress(page).locator('svg')).toBeVisible();
  await expect(page.locator('.status-mark[data-state=pending]')).toHaveCount(0);
  await expect(detail(page)).toHaveText('');
  expect((await page.locator('.analysis-grid').boundingBox())!.y).toBe(before!.y);
  await expect(page.getByRole('button', { name: 'Share analysis' })).toBeEnabled();
});

test('labels partial, failed, cached, refresh and timeframe-change states', async ({ page }) => {
  let mode: 'partial' | 'fail' | 'cached' | 'refresh' = 'partial';
  let release = () => {};
  await page.route('**/fixtures/analysis?*', async (route) => {
    const final = fixtureJob(mint, new URL(route.request().url()).searchParams.get('window') as Job['window'], 'complete');
    if (mode === 'fail') return route.fulfill({ status: 500, json: { error: 'analysis_unavailable' } });
    if (mode === 'partial') return route.fulfill({ json: { ...final, state: 'partial', issue: 'partial_trade_coverage' } });
    if (mode === 'cached') return route.fulfill({ json: { ...final, result: { ...final.result!,
      coverage: { ...final.result!.coverage, cached: true } } } });
    await new Promise<void>((resolve) => { release = resolve; });
    return route.fulfill({ json: final });
  });
  await page.goto(token('15M'));
  await expect(progress(page)).toHaveText('Scan complete · Partial coverage');
  await expect(progress(page)).toHaveAttribute('data-tone', 'partial');

  mode = 'cached';
  await page.goto(token('5M'));
  await expect(progress(page)).toHaveText('Scan complete');
  await expect(page.locator('.period-actions').getByText('Cached snapshot')).toBeVisible();

  mode = 'refresh';
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(progress(page)).toHaveText('Refreshing analysis…');
  await expect(detail(page)).toHaveText(/^Showing the previous snapshot from \d\d:\d\d:\d\d UTC\.$/);
  await expect(page.locator('.summary-metrics strong')).toHaveCount(2);
  release();
  await expect(progress(page)).toHaveText('Scan complete');

  await page.getByRole('group', { name: 'Analysis window' }).getByRole('button', { name: '1H' }).click();
  await expect(progress(page)).toHaveText('Digging through the wallets…');
  release();
  await expect(progress(page)).toHaveText('Scan complete');

  mode = 'fail';
  await page.goto(token('4H'));
  await expect(progress(page)).toHaveText('Analysis failed');
  await expect(progress(page)).toHaveAttribute('data-tone', 'failed');
  await expect(page.getByRole('button', { name: 'Retry scan' })).toBeEnabled();
});

test('keeps progress readable on mobile in dark mode', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.emulateMedia({ colorScheme: 'dark' });
  const initial = fixtureJob(mint, '15M', 'initial-ready');
  await page.route('**/fixtures/analysis?*', (route) => route.fulfill({ json: initial, status: 202, headers: { 'retry-after': '60' } }));
  await page.goto(token('15M'));
  await expect(progress(page)).toHaveText("Finding out who's behind the trades…");
  const bar = (await page.locator('.periodbar').boundingBox())!;
  const status = (await progress(page).boundingBox())!;
  expect(status.x).toBeGreaterThanOrEqual(bar.x);
  expect(status.x + status.width).toBeLessThanOrEqual(bar.x + bar.width + 1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('shows a valid token image and an initials placeholder for missing, broken, transparent or stalled images', async ({ page }) => {
  const head = page.locator('.token-head .coin-frame');
  await page.route(imageHost + 'valid*', (route) => serveImage(route));
  await page.route(imageHost + 'clear*', (route) => serveImage(route, 0));
  await page.route(imageHost + 'broken*', (route) => route.fulfill({ status: 404 }));
  await page.route(imageHost + 'stalled*', () => {});

  await withImage(page, imageHost + 'valid?1');
  await page.goto(token('15M'));
  await expect(head.locator('img.coin[data-loaded]')).toBeVisible();
  await expect(head).not.toHaveClass(/coin-fallback/);
  await page.unrouteAll({ behavior: 'ignoreErrors' });

  for (const [url, label] of [[null, 'missing'], [imageHost + 'broken?1', 'broken'],
    [imageHost + 'clear?1', 'transparent'], [imageHost + 'stalled?1', 'stalled']] as const) {
    await page.route(imageHost + 'clear*', (route) => serveImage(route, 0));
    await page.route(imageHost + 'broken*', (route) => route.fulfill({ status: 404 }));
    await page.route(imageHost + 'stalled*', () => {});
    await withImage(page, url);
    await page.goto(token('15M'));
    await expect(head, label).toHaveClass(/coin-fallback/);
    await expect(head.locator('.coin-initial'), label).toHaveText(/^[A-Z0-9]$/);
    await expect(head.locator('.coin-initial'), label).toBeVisible();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
});

test('recovers the Pistacio case: a CoinGecko image whose CORS request fails still renders', async ({ page }) => {
  // Playwright grants CORS to fulfilled requests, so the failed CORS load is modelled as a failed first request.
  let requests = 0;
  await page.route(imageHost + 'pistacio*', async (route) => {
    if (++requests === 1) return route.abort('accessdenied');
    await serveImage(route);
  });
  await withImage(page, imageHost + 'pistacio.?1787720858');
  await page.goto(token('15M'));
  const head = page.locator('.token-head .coin-frame');
  await expect(head.locator('img.coin[data-loaded]')).toBeVisible();
  expect(requests).toBeGreaterThanOrEqual(2);
  await page.getByRole('button', { name: 'Share analysis' }).click();
  const preview = page.getByRole('dialog', { name: 'Share analysis' }).getByRole('img');
  await expect.poll(() => preview.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(2400);
});

test('Explore and Latest never render a blank avatar', async ({ page }) => {
  await page.route('**/fixtures/feed?*', async (route) => {
    const response = await route.fetch();
    const body = await response.json() as { events: Array<{ token: Record<string, unknown> }> };
    body.events = body.events.map((event, index) => index === 0
      ? { ...event, token: { ...event.token, symbol: '', imageUrl: imageHost + 'stalled?2' } } : event);
    await route.fulfill({ response, json: body });
  });
  await page.route(imageHost + 'stalled*', () => {});
  await page.goto('/');
  const avatars = page.locator('a.scan-row .coin-frame');
  await expect(avatars.first()).toBeVisible();
  for (const avatar of await avatars.all()) {
    const shown = await avatar.evaluate((element) => !element.classList.contains('coin-fallback')
      || /\S/.test(element.querySelector('.coin-initial')?.textContent ?? ''));
    expect(shown).toBe(true);
  }
});
