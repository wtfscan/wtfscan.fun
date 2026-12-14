import { expect, test, type Page } from '@playwright/test';
import { fixtureJob, metadata, mint, timelineMint } from './fixtures.ts';

// TASK-049B: cohort status tooltips are never clipped, and token identity, market figures and section tabs stick together.
const holder = (token: string) => ({
  status: 'ready', mint: token, capturedAt: '2026-12-13T09:20:00.000Z', stale: false,
  count: 30, candidates: 30, excluded: 0, unresolved: 0, authorities: 30, rankThrough: 30,
  behavior: { organic: 20, organicShare: null, volumeMakers: 0, others: 0, insufficient: 10 },
  concentration: { share: 0.48, denominator: 'total' },
  entry: null, entryValuation: { basis: 'estimated_fdv', count: 20, mean: 7600, median: 7400 },
  conviction: { count: 8, mean: 3600, median: 3600, ageShare: null },
  portfolioMethodology: 3, portfolio: { count: 30, mean: 9000, median: 8000 },
  pnl: { count: 10, usd: 2000, profitable: 5, medianReturn: 10 },
  allocation: { evaluated: 30, priced: 7, complete: 30, usd: 9000, assets: [
    { mint: 'native:sol', symbol: 'SOL', image: null, share: 1, holders: 7, usd: 9000 },
  ] },
});
const viewports = [[1440, 900], [1280, 800], [768, 900], [390, 844], [320, 740]] as const;

async function track(page: Page) {
  const traffic: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname.includes('/fixtures/')) traffic.push(request.method() + ' ' + url.pathname);
  });
  await page.route('**/fixtures/holder-intelligence?*', (route) => route.fulfill({ json: holder(new URL(route.request().url()).searchParams.get('mint')!) }));
  return traffic;
}

/** The tooltip is a direct child of <body>, inside the viewport and painted above whatever sits at its centre. */
async function expectTipVisible(page: Page, text: RegExp) {
  const tip = page.locator('body > .tip-layer');
  await expect(tip).toBeVisible();
  await expect(tip).toHaveText(text);
  const fit = await tip.evaluate((node) => {
    const box = node.getBoundingClientRect();
    const width = document.documentElement.clientWidth;
    return { inside: box.left >= 0 && box.top >= 0 && box.right <= width && box.bottom <= innerHeight, height: box.height,
      full: node.scrollHeight <= node.clientHeight + 1 && node.scrollWidth <= node.clientWidth + 1,
      above: Number(getComputedStyle(node).zIndex) > Number(getComputedStyle(document.querySelector('.token-sticky')!).zIndex) };
  });
  expect(fit).toEqual({ inside: true, height: expect.any(Number), full: true, above: true });
  expect(fit.height).toBeGreaterThan(24);
}

for (const [width, height] of viewports) {
  test(`cohort status tooltips are fully visible at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await track(page);
    await page.goto('/token/' + timelineMint + '?window=15M');
    const tabs = page.getByRole('group', { name: 'Wallet flow filter' });
    await expect(tabs.locator('.status-mark[data-state=pending]')).toHaveCount(0);
    const marks = tabs.locator('.status-mark[data-tip]');
    const count = await marks.count();
    expect(count).toBeGreaterThanOrEqual(6);
    for (let index = 0; index < count; index++) {
      const mark = marks.nth(index);
      await mark.scrollIntoViewIfNeeded();
      const note = await mark.getAttribute('data-tip');
      await mark.hover();
      await expectTipVisible(page, new RegExp(note!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    }
    // The tab strip still scrolls sideways on narrow screens, and the page itself never does.
    const strip = await tabs.evaluate((node) => ({ overflow: getComputedStyle(node).overflowX, scrolls: node.scrollWidth > node.clientWidth }));
    expect(strip.overflow).toBe('auto');
    if (width <= 390) expect(strip.scrolls).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  });
}

test('cohort tooltips follow keyboard focus and Escape dismisses them', async ({ page }) => {
  await track(page);
  await page.goto('/token/' + timelineMint + '?window=15M');
  const tabs = page.getByRole('group', { name: 'Wallet flow filter' });
  await expect(tabs.locator('.status-mark[data-state=pending]')).toHaveCount(0);
  const fresh = tabs.getByRole('button', { name: /Fresh/ });
  await fresh.focus();
  const note = await fresh.locator('.status-mark').getAttribute('data-tip');
  await expectTipVisible(page, new RegExp(note!.slice(0, 12)));
  await page.keyboard.press('Escape');
  await expect(page.locator('.tip-layer')).toHaveCount(0);
  const info = page.locator('.spot .info-tip, .summary-metrics .info-tip').first();
  await info.focus();
  await expectTipVisible(page, /./);
});

test('tooltip near the right viewport edge stays on screen', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await track(page);
  await page.goto('/token/' + timelineMint + '?window=15M');
  const tabs = page.getByRole('group', { name: 'Wallet flow filter' });
  await expect(tabs.locator('.status-mark[data-state=pending]')).toHaveCount(0);
  await tabs.evaluate((node) => { node.scrollLeft = node.scrollWidth; });
  const last = tabs.locator('.status-mark[data-tip]').last();
  await last.hover();
  await expectTipVisible(page, /./);
});

for (const [width, height] of viewports) {
  test(`unified sticky token header keeps identity, market figures and tabs together at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const traffic = await track(page);
    await page.goto('/token/' + timelineMint + '?window=15M');
    const sticky = page.locator('.token-sticky');
    const nav = page.getByRole('navigation', { name: 'Analysis sections' });
    const flowLink = nav.getByRole('link', { name: /Flow Intelligence/ });
    const holderLink = nav.getByRole('link', { name: /Holder Intelligence/ });
    const holders = page.getByRole('region', { name: /^Holder Intelligence/ });
    const flow = page.getByRole('region', { name: 'Flow Intelligence' });
    await expect(holders.locator('.holder-metric')).toHaveCount(6);
    await expect(sticky.locator('#token-title')).toBeVisible();
    await expect(sticky.locator('.spot dt')).toHaveCount(5);
    await expect(sticky.getByRole('button', { name: 'Copy CA' })).toBeVisible();
    await expect(sticky.getByRole('link', { name: /Solscan/ })).toBeVisible();
    await expect(sticky).toContainText(/Market Cap|FDV/);
    const before = traffic.length;

    const headerHeight = async () => (await sticky.boundingBox())!.height;
    const stickyHeight = await headerHeight();
    expect(stickyHeight).toBeLessThan(width >= 768 ? 200 : 230);
    const measured = await page.locator('.token-page').evaluate((node) => parseFloat(node.style.getPropertyValue('--sticky-height')));
    expect(Math.abs(measured - stickyHeight)).toBeLessThanOrEqual(1);

    await holderLink.click();
    await expect(holderLink).toHaveAttribute('aria-current', 'location');
    await expect.poll(async () => Math.round((await holders.boundingBox())!.y)).toBeGreaterThanOrEqual(Math.floor(stickyHeight) - 1);
    const holderTop = (await holders.boundingBox())!.y;
    expect(holderTop).toBeLessThanOrEqual(stickyHeight + 2);
    // Identity, figures and tabs are still on screen, in one block pinned to the top.
    expect(Math.round((await sticky.boundingBox())!.y)).toBe(0);
    for (const part of [sticky.locator('#token-title'), sticky.locator('.coin').first(), sticky.locator('.spot'), nav])
      await expect(part).toBeInViewport();
    await expect(holders.getByRole('heading', { name: /Holder Intelligence/ })).toBeInViewport();
    const heading = (await holders.getByRole('heading', { name: /Holder Intelligence/ }).boundingBox())!;
    expect(heading.y).toBeGreaterThanOrEqual(stickyHeight - 1);
    if (width >= 1280) expect((await holders.boundingBox())!.y + (await holders.boundingBox())!.height).toBeLessThanOrEqual(height);

    await flowLink.click();
    await expect(flowLink).toHaveAttribute('aria-current', 'location');
    await expect.poll(async () => Math.round((await flow.boundingBox())!.y)).toBeGreaterThanOrEqual(Math.floor(stickyHeight) - 1);
    expect((await flow.boundingBox())!.y).toBeLessThanOrEqual(stickyHeight + 2);
    await expect(sticky.locator('#token-title')).toBeInViewport();

    // Manual scrolling updates the active tab without flicker.
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await expect(holderLink).toHaveAttribute('aria-current', 'location');
    const states: string[] = [];
    for (let step = 0; step < 6; step++) {
      await page.waitForTimeout(50);
      states.push(await holderLink.getAttribute('aria-current') ?? '');
    }
    expect(new Set(states)).toEqual(new Set(['location']));
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(flowLink).toHaveAttribute('aria-current', 'location');

    // Resizing re-measures the header so jumps still land below it.
    await page.setViewportSize({ width: width >= 768 ? 760 : 1280, height });
    await expect.poll(async () => Math.abs(
      await page.locator('.token-page').evaluate((node) => parseFloat(node.style.getPropertyValue('--sticky-height'))) - await headerHeight())).toBeLessThanOrEqual(1);
    await holderLink.click();
    await expect.poll(async () => Math.abs((await holders.boundingBox())!.y - await headerHeight())).toBeLessThanOrEqual(2);
    await page.setViewportSize({ width, height });

    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    // Navigation, scrolling and tooltips start no research.
    expect(traffic.slice(before).filter((line) => line.startsWith('POST'))).toEqual([]);
  });
}

test('saved snapshots keep the sticky header and independently timestamped Holder Intelligence', async ({ page }) => {
  const snapshotId = '6f1c2a90-4b7e-4d61-9a1f-2f4c8e9b0d11';
  const saved = { ...fixtureJob(mint, '15M'), id: snapshotId, metadata: metadata(mint),
    snapshot: { id: snapshotId, version: 1, source: 'analysis', savedAt: '2026-12-11T13:09:00.000Z', expiresAt: '2026-12-18T13:09:00.000Z', eventId: null } };
  const traffic = await track(page);
  await page.route('**/fixtures/analysis/snapshots/*', (route) => route.fulfill({ json: saved }));
  await page.goto('/token/' + mint + '?window=15M&snapshot=' + snapshotId);
  const holders = page.getByRole('region', { name: /^Holder Intelligence/ });
  await expect(page.locator('.saved-label')).toBeVisible();
  await expect(holders.locator('.holder-metric')).toHaveCount(6);
  await expect(holders).toContainText('2026-12-13 09:20');
  await page.getByRole('navigation', { name: 'Analysis sections' }).getByRole('link', { name: /Holder Intelligence/ }).click();
  await expect(page.locator('.token-sticky #token-title')).toBeInViewport();
  await page.reload();
  await expect(holders.locator('.holder-metric')).toHaveCount(6);
  const research = traffic.filter((line) => line.startsWith('POST') || line.includes('/tokens/') || line.includes('/context'));
  expect(research).toEqual([]);
  // One snapshot read and one Holder read per load: the tooltip layer and sticky header add no requests.
  expect(traffic.filter((line) => line.includes('/analysis/snapshots/'))).toHaveLength(2);
  expect(traffic.filter((line) => line.includes('/holder-intelligence'))).toHaveLength(2);
});
