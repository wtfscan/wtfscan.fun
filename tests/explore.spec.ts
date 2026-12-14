import { expect, test } from '@playwright/test';
import { events, mint, reviewTime } from './fixtures.ts';

const validMint = (index: number) => '1'.repeat(31) + '23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'[index];
const entry = (index: number, id = index) => ({
  ...events[0], id, token: { ...events[0].token, mint: validMint(index), name: 'Token ' + index, symbol: 'SAME' },
});

test('Trending shows 10 distinct mints in rank order and preserves cursor overflow for Load more', async ({ page }) => {
  const paths: string[] = [];
  await page.route('**/fixtures/feed?*', (route) => {
    const query = new URL(route.request().url()).searchParams;
    expect(query.get('limit')).toBe('20');
    const cursor = query.get('cursor');
    paths.push(cursor ?? 'head');
    if (!cursor) return route.fulfill({ json: { events: [
      ...Array.from({ length: 16 }, (_, i) => entry(i)), ...Array.from({ length: 4 }, (_, i) => entry(i, i + 90)),
    ], nextCursor: 'second' } });
    if (cursor === 'second') return route.fulfill({ json: { events: [
      ...Array.from({ length: 20 }, (_, i) => entry(i + 12, i + 200)),
    ], nextCursor: 'third' } });
    return route.fulfill({ json: { events: Array.from({ length: 12 }, (_, i) => entry(i + 30, i + 300)), nextCursor: null } });
  });
  await page.goto('/');
  const region = page.getByRole('region', { name: 'Trending', exact: true });
  const rows = region.locator('a.scan-row');
  await expect(rows).toHaveCount(10);
  expect(paths).toEqual(['head']);
  await expect(rows.first()).toHaveAttribute('href', '/token/' + validMint(0) + '?window=' + events[0].window + '&event=0');
  const more = region.getByRole('button', { name: 'Load more' });
  await more.click();
  await expect(rows).toHaveCount(20);
  await expect(rows.nth(19)).toContainText('Token 19');
  expect(paths).toEqual(['head', 'second']);
  await more.click();
  await expect(rows).toHaveCount(30);
  expect(paths).toEqual(['head', 'second']);
  await more.click();
  await expect(rows).toHaveCount(40);
  await expect(rows.nth(39)).toContainText('Token 39');
  expect(paths).toEqual(['head', 'second', 'third']);
  await more.click();
  await expect(rows).toHaveCount(42);
  expect(paths).toEqual(['head', 'second', 'third']);
  expect(new Set(await rows.evaluateAll((nodes) => nodes.map((node) => (node as HTMLAnchorElement).pathname))).size).toBe(42);
});

test('Latest is separate, preserves the actual timeframe and age, and makes no Analysis requests', async ({ page }) => {
  const requests: string[] = [];
  await page.clock.setFixedTime(new Date(reviewTime));
  await page.setViewportSize({ width: 390, height: 844 });
  page.on('request', (request) => { if (request.url().includes('/fixtures/analysis')) requests.push(request.url()); });
  await page.route('**/fixtures/feed?*', (route) => route.fulfill({ status: 503, json: {} }));
  await page.route('**/fixtures/feed/recent?limit=10', (route) => route.fulfill({ json: { analyses: [{
    token: { mint, name: 'An independently analyzed token', symbol: 'TOKEN', imageUrl: null,
      valuation: { kind: 'fdv', usd: 125e6 } },
    window: '1H', analyzedAt: '2026-12-06T11:40:00.000Z', changePercent: 12345678.125, observedVolumeUsd: 4321, summary: null,
  }], nextCursor: null } }));
  await page.goto('/');
  const latest = page.getByRole('region', { name: 'Latest Scans' });
  await expect(latest).toBeVisible();
  await expect(page.getByRole('region', { name: 'Trending' }).getByText('The activity feed is temporarily unavailable.')).toBeVisible();
  const row = latest.locator('a.scan-row');
  await expect(row).toHaveAttribute('href', '/token/' + mint + '?window=1H&scan=' + encodeURIComponent('2026-12-06T11:40:00.000Z'));
  await expect(row).toContainText('5m ago');
  await expect(row).toContainText('Mcap*');
  await expect(row).not.toContainText('$4.32K');
  await expect(row.locator('.scan-headline')).toHaveText('Scan recorded.');
  await expect(page.locator('.home-footnote')).toHaveCount(0);
  await expect(row.locator('[title="Mcap* is FDV, not verified circulating market cap."]')).toBeAttached();
  await expect(row.getByText('+12.3M%', { exact: true })).toBeVisible();
  await expect(row.locator('.move')).toHaveAttribute('title', '+12,345,678.125%');
  await expect(row.locator('.coin-fallback')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(requests).toEqual([]);
});

test('serves branded head metadata and a proportionate local wordmark on home and a deep link', async ({ page }) => {
  const sizes = [16, 32, 48];
  await page.goto('/');
  const brand = page.getByRole('link', { name: 'WTFscan home' }).locator('img');
  const light = await brand.getAttribute('src');
  await expect.poll(() => brand.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(480);
  const before = await brand.boundingBox();
  expect(before?.width).toBe(118);
  await page.getByRole('button', { name: 'Switch to dark theme' }).click();
  await expect(brand).not.toHaveAttribute('src', light!);
  await expect.poll(() => brand.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(480);
  expect(await brand.boundingBox()).toEqual(before);
  await page.goto('/token/' + mint + '?window=15M');
  const ico = page.locator('link[rel=icon][sizes="16x16 32x32 48x48"]');
  await expect(ico).toHaveAttribute('href', '/favicon.ico?v=034');
  const bytes = await (await page.request.get((await ico.getAttribute('href'))!)).body();
  expect(bytes.readUInt16LE(4)).toBe(3);
  sizes.forEach((size, index) => {
    expect(bytes[6 + index * 16]).toBe(size);
    expect(bytes[7 + index * 16]).toBe(size);
  });
  for (const [size, path] of [[32, '/favicon-32x32.png'], [180, '/apple-touch-icon.png'],
    [192, '/favicon-192x192.png'], [512, '/brand-icon-512x512.png']] as const) {
    const icon = await page.request.get(path + '?v=034');
    expect(icon.ok()).toBe(true);
    expect(icon.headers()['content-type']).toContain('image/png');
    const body = await icon.body();
    expect([body.readUInt32BE(16), body.readUInt32BE(20)]).toEqual([size, size]);
  }
});
