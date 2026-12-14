import { expect, test } from '@playwright/test';
import { timelineMint } from './fixtures.ts';
import { demoHolder, ready } from './demo-fixtures.ts';
import type { HolderResponse } from '../supabase/functions/holder-intelligence/metrics.ts';


test('Wallet Flow renders during holder collection and changing timeframe never starts another holder job', async ({ page }) => {
  const holderRequests: string[] = [];
  await page.route('**/fixtures/holder-intelligence?*', (route) => {
    const method = route.request().method();
    holderRequests.push(method);
    const result = holderRequests.length === 1 ? { status: 'unavailable' } : method === 'POST' ? { status: 'loading' } : ready;
    return route.fulfill({ json: result });
  });
  await page.goto('/token/' + timelineMint + '?window=15M');
  const holders = page.getByRole('region', { name: /^Holder Intelligence/ });
  await expect(holders).toContainText('Collecting holder data');
  await expect(page.getByRole('region', { name: 'Wallet flow' }).locator('.flow-row').first()).toBeVisible();
  await expect(holders.getByRole('heading', { name: 'Holder Intelligence (Top 26)' })).toBeVisible();
  await expect(holders.getByRole('button', { name: /Mean buy price/ })).toBeVisible();
  await expect(holders).not.toContainText('$0.0000519634');
  await expect(holders.getByRole('row', { name: /USDC/ })).toContainText('33.33%');
  const cards = holders.locator('.holder-metric');
  await expect(cards).toHaveCount(6);
  let boxes = await cards.evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().x));
  expect(new Set(boxes).size).toBe(6);
  await page.getByRole('group', { name: 'Analysis window' }).getByRole('button', { name: '1H' }).click();
  await expect(page).toHaveURL(/window=1H/);
  await expect(holders.getByRole('heading', { name: 'Holder Intelligence (Top 26)' })).toBeVisible();
  await page.setViewportSize({ width: 375, height: 812 });
  boxes = await cards.evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().x));
  expect(new Set(boxes).size).toBe(2);
  await expect(cards.filter({ hasText: 'Average Entry Mcap' })).toContainText('Unavailable');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
  expect(holderRequests).toEqual(['GET', 'POST', 'GET']);
});

test('unavailable holder evidence renders without showing fake amounts', async ({ page }) => {
  await page.route('**/fixtures/holder-intelligence?*', (route) => route.fulfill({ json: { status: 'unavailable' } }));
  await page.goto('/token/' + timelineMint + '?window=15M');
  const holders = page.getByRole('region', { name: /^Holder Intelligence/ });
  await expect(holders.getByRole('button', { name: 'Load Holder Intelligence' })).toBeVisible();
  await expect(holders.getByText('Unavailable', { exact: true })).toHaveCount(6);
  await expect(holders.getByRole('table')).toHaveCount(0);
});


test('supports keyboard and scroll navigation without making provider requests', async ({ page }) => {
  let count = 0;
  await page.route('**/fixtures/holder-intelligence?*', (route) => {
    count++;
    return route.fulfill({ json: demoHolder });
  });
  await page.goto('/token/' + timelineMint + '?window=15M');
  const nav = page.getByRole('navigation', { name: 'Analysis sections' });
  const flow = nav.getByRole('link', { name: /Flow Intelligence/ });
  const holders = nav.getByRole('link', { name: /Holder Intelligence/ });
  const section = page.getByRole('region', { name: /^Holder Intelligence/ });
  await expect(flow).toHaveAttribute('aria-current', 'location');
  await flow.focus();
  await page.keyboard.press('Tab');
  await expect(holders).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(section).toBeFocused();
  await expect(holders).toHaveAttribute('aria-current', 'location');
  await expect(section.getByRole('heading', { name: 'Est. Entry Mcap' })).toBeInViewport();
  await expect(section).toContainText('≥ 4 / 26');
  await expect(section).toContainText('$8.3K');
  await expect(section).toContainText('≥ 12 days');
  await expect(section).toContainText('Median return +53.2%');
  await expect(section).not.toContainText(/assessed|unpriced positions omitted|Balance lookups since|Across qualifying positions/);
  const tip = section.getByRole('button', { name: /11\/26 conclusively assessed.*26\/26 investigated/ });
  await page.keyboard.press('Tab');
  await expect(section.getByRole('button', { name: 'Share Holder Intelligence' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(section.getByRole('link', { name: 'Powered by CoinGecko API' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(tip).toBeFocused();
  await expect(tip).toHaveCSS('cursor', 'help');
  // TASK-049B: the tooltip renders in <body> (TipLayer) instead of the trigger's ::after.
  await expect(page.locator('body > .tip-layer')).toBeVisible();
  await expect(page.locator('body > .tip-layer')).toContainText('15 unresolved');
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(flow).toHaveAttribute('aria-current', 'location');
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect(holders).toHaveAttribute('aria-current', 'location');
  await flow.click();
  await expect(page.getByRole('region', { name: 'Flow Intelligence' })).toBeFocused();
  await expect(flow).toHaveAttribute('aria-current', 'location');
  await expect(page).toHaveURL(/window=15M$/);
  expect(count).toBe(1);
});

for (const [width, height, columns] of [[1440, 900, 6], [1280, 800, 6], [768, 900, 3], [390, 844, 2], [320, 740, 2]]) {
  test('renders the analysis and holder layouts at ' + width + 'px', async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.route('**/fixtures/holder-intelligence?*', (route) => route.fulfill({ json: demoHolder }));
    await page.goto('/token/' + timelineMint + '?window=15M');
    const nav = page.getByRole('navigation', { name: 'Analysis sections' });
    const holdersLink = nav.getByRole('link', { name: /Holder Intelligence/ });
    const section = page.getByRole('region', { name: /^Holder Intelligence/ });
    const cards = section.locator('.holder-metric');
    await expect(section.getByRole('button', { name: /unpriced positions omitted/ })).toBeVisible();
    await expect(section).not.toContainText('unpriced positions omitted');
    if (width >= 1280) {
      const sizes = await nav.getByRole('link').evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect()));
      expect(sizes[0].height).toBeGreaterThanOrEqual(80);
      expect(sizes[0].height).toBeLessThanOrEqual(88);
      expect(sizes[0].width).toBeCloseTo(sizes[1].width, 0);
    }
    await expect(page.locator('.spot dt')).toHaveCount(5);
    const metricsY = await page.locator('.spot dt').evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().top));
    if (width >= 768) expect(new Set(metricsY).size).toBe(1);
    const screenshotDir = process.env.WTFSCAN_SCREENSHOT_DIR;
    for (const theme of ['light', 'dark']) {
      await page.evaluate(() => window.scrollTo(0, 0));
      if (theme === 'dark') await page.getByRole('button', { name: 'Switch to dark theme' }).click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      if (screenshotDir) {
        await page.locator('.brand img').evaluate((image: HTMLImageElement) => image.decode());
        await page.screenshot({ path: screenshotDir + '/flow-' + width + '-' + theme + '.png', animations: 'disabled' });
      }
      await holdersLink.click();
      await expect(holdersLink).toHaveAttribute('aria-current', 'location');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      const xs = await cards.evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().x));
      expect(new Set(xs).size).toBe(columns);
      expect(await cards.evaluateAll((nodes) => nodes.every((node) => node.clientWidth >= node.scrollWidth))).toBe(true);
      await expect(section.getByRole('row', { name: /Others/ })).toBeVisible();
      if (width >= 1280) {
        const box = (await section.boundingBox())!;
        const sticky = (await nav.boundingBox())!;
        expect(box.height).toBeLessThan(650);
        expect(Math.round(box.y)).toBeGreaterThanOrEqual(Math.round(sticky.y + sticky.height));
        expect(Math.round(box.y + box.height)).toBeLessThanOrEqual(height);
      }
      if (screenshotDir) await page.screenshot({ path: screenshotDir + '/holders-' + width + '-' + theme + '.png', animations: 'disabled' });
    }
  });
}

test('legacy Top 0 recovers once and cooldown remains actionable across reload', async ({ page }) => {
  const methods: string[] = [];
  let cooled = false;
  await page.route('**/fixtures/holder-intelligence?*', (route) => {
    const method = route.request().method();
    methods.push(method);
    const result = { status: 'unavailable', reason: 'holders_not_indexed_yet', retryAfter: '2026-12-13T09:30:00.000Z' };
    if (method === 'POST') {
      if (cooled) return route.fulfill({ json: demoHolder });
      cooled = true;
    }
    return route.fulfill({ json: cooled ? result : { ...demoHolder, count: 0 } });
  });
  await page.goto('/token/' + timelineMint + '?window=15M');
  const holder = page.getByRole('region', { name: /^Holder Intelligence/ });
  await expect(holder).toContainText('Holder data isn’t indexed yet.');
  await expect(holder.getByRole('heading', { name: 'Holder Intelligence', exact: true })).toBeVisible();
  expect(methods).toEqual(['GET', 'POST']);
  await page.reload();
  const retry = holder.getByRole('button', { name: 'Retry Holder Intelligence' });
  await expect(retry).toBeVisible();
  expect(methods).toEqual(['GET', 'POST', 'GET']);
  await retry.click();
  await expect(holder.getByRole('heading', { name: 'Holder Intelligence (Top 26)' })).toBeVisible();
});
