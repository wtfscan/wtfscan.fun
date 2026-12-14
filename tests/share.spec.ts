import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { timelineFixtureJob, timelineMint, truncatedMint } from './fixtures.ts';

const token = (mint: string, window: string) => '/token/' + mint + '?window=' + window;
const origin = 'http://127.0.0.1:' + (process.env.WTFSCAN_REVIEW_PORT ?? 4182);

test('the local footer stays at the viewport bottom on a short page', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.route('**/fixtures/feed?*', (route) => route.fulfill({ json: { events: [], nextCursor: null } }));
  await page.goto('/');
  const footer = page.locator('.footer');
  await expect(footer).toContainText('Local test fixtures');
  const bounds = (await footer.boundingBox())!;
  expect(bounds.y + bounds.height).toBeCloseTo(900, 0);
});

test('shares an accessible, frozen 2400 × 1350 PNG with coverage and copy actions', async ({ page }) => {
  const requests: string[] = [];
  await page.addInitScript(() => {
    const texts: string[] = [];
    (window as Window & { exportText?: string[] }).exportText = texts;
    const fill = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, max) {
      texts.push(text);
      return max === undefined ? fill.call(this, text, x, y) : fill.call(this, text, x, y, max);
    };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async (text: string) => sessionStorage.setItem('copied-link', text),
      write: async ([image]: ClipboardItem[]) => {
        const png = await image.getType('image/png');
        sessionStorage.setItem('copied-type', png.type);
      },
    } });
  });
  page.on('request', (request) => { if (request.url().includes('/fixtures/analysis')) requests.push(request.url()); });
  await page.goto(token(truncatedMint, '24H'));
  const button = page.getByRole('button', { name: 'Share analysis' });
  await expect(button).toBeEnabled();
  const seen = [...requests];
  await button.click();
  const dialog = page.getByRole('dialog', { name: 'Share analysis' });
  await expect(dialog.getByRole('button', { name: 'Close' })).toBeFocused();
  const preview = dialog.getByRole('img');
  await expect.poll(() => preview.evaluate((img: HTMLImageElement) => [img.naturalWidth, img.naturalHeight])).toEqual([2400, 1350]);
  await expect(dialog.getByRole('textbox', { name: 'Live analysis link' })).toHaveValue(origin + token(truncatedMint, '24H'));
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(result.violations.map(({ id }) => id)).toEqual([]);
  for (let i = 0; i < 9; i++) {
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => document.activeElement === document.body ||
      !!document.activeElement?.closest('dialog[open]'))).toBe(true);
  }
  await dialog.getByRole('button', { name: 'Copy link' }).click();
  await expect(dialog.getByText('Link copied.')).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('copied-link'))).toBe(origin + token(truncatedMint, '24H'));
  await dialog.getByRole('button', { name: 'Copy image' }).click();
  await expect(dialog.getByText('Image copied.')).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('copied-type'))).toBe('image/png');
  const downloadPromise = page.waitForEvent('download');
  await dialog.getByRole('link', { name: 'Download PNG' }).click();
  const png = await downloadPromise;
  expect(png.suggestedFilename()).toMatch(/^wtfscan-.+-24H-\d{4}-\d{2}-\d{2}\.png$/);
  const original = await preview.getAttribute('src');
  const labels = await page.evaluate(() => (window as Window & { exportText?: string[] }).exportText);
  expect(labels).toContain('All wallets  ·  Net USD');
  expect(labels?.some((entry) => /Sample only.*Partial price coverage/.test(entry))).toBe(true);
  expect(requests).toEqual(seen);
  await page.evaluate((url) => {
    history.replaceState(null, '', url);
    dispatchEvent(new PopStateEvent('popstate'));
  }, token(truncatedMint, '15M'));
  await expect(dialog.getByRole('textbox', { name: 'Live analysis link' })).toHaveValue(origin + token(truncatedMint, '24H'));
  await expect(preview).toHaveAttribute('src', original!);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(button).toBeFocused();
});

test('offers PNG download on a narrow dark screen with broken token media and no image clipboard', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 760 });
  await page.addInitScript(() => {
    localStorage.setItem('wtfscan-theme', 'dark');
    Object.defineProperty(window, 'ClipboardItem', { value: undefined });
  });
  const job = timelineFixtureJob(timelineMint, '15M');
  const badMetadata = { ...job.metadata!, imageUrl: 'https://token-image.invalid/wif.png' };
  await page.route('https://token-image.invalid/**', (route) => route.abort());
  await page.route('**/fixtures/analysis?*', (route) => route.fulfill({ json: { ...job, metadata: badMetadata } }));
  await page.route('**/fixtures/analysis/tokens/**', (route) => route.fulfill({
    json: { mint: job.mint, window: job.window, metadata: badMetadata, chart: job.chart },
  }));
  await page.goto(token(timelineMint, '15M'));
  await expect(page.locator('.token-head .coin-fallback')).toBeVisible();
  await page.getByRole('region', { name: 'Price & flow' }).getByRole('button', { name: 'Organic' }).click();
  await page.getByRole('button', { name: 'Share analysis' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('button', { name: 'Copy image' })).toBeDisabled();
  await expect(dialog.getByText(/Image copying is unavailable/)).toBeVisible();
  await expect(dialog.getByRole('link', { name: 'Download PNG' })).toBeVisible();
  const bounds = (await dialog.boundingBox())!;
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(320);
});

test('keeps long names, large flows, tiny price axes and unavailable data inside the PNG', async ({ page }) => {
  const job = timelineFixtureJob(truncatedMint, '24H');
  const factor = 1e12;
  if (job.result) {
    const { totals } = job.result;
    job.result = { ...job.result, totals: { ...totals, buyUsd: totals.buyUsd * factor,
      sellUsd: totals.sellUsd * factor, netUsd: totals.netUsd * factor } };
  }
  for (const series of [job.timeline!.all, ...Object.values(job.timeline!.groups!)]) {
    for (const bucket of series) { bucket[0] *= factor; bucket[1] *= factor; }
  }
  for (const candle of job.chart!.candles) candle[4] *= 1e-7;
  await page.goto('/');
  const result = await page.evaluate(async (job) => {
    const bounds: { text: string; x: number; end: number; y: number }[] = [];
    const original = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y) {
      const span = this.measureText(text).width;
      const offset = this.textAlign === 'right' ? span : this.textAlign === 'center' ? span / 2 : 0;
      bounds.push({ text, x: x - offset, end: x - offset + span, y });
      original.call(this, text, x, y);
    };
    const module = await import(new URL('/share-card.ts', location.href).href);
    const output = [];
    for (const group of ['all', 'organic', 'whales', 'early_buyers', 'fresh', 'unavailable']) {
      bounds.length = 0;
      const unavailable = group === 'unavailable';
      const png = await module.renderShareCard({
        job: unavailable ? { ...job, timeline: undefined, price: null } : job,
        chart: unavailable ? null : job.chart,
        group: unavailable ? 'all' : group,
        groups: ['organic', 'whales', 'early_buyers'],
        name: 'A genuinely very long token name '.repeat(12), symbol: 'VERYLONGTICKER'.repeat(6),
        valuation: { kind: 'fdv', usd: 3.45e37 }, headline: 'Observed buying is spread across the wallet groups.',
        limitation: null, stale: false, token: null,
      });
      const image = await createImageBitmap(png);
      output.push({ size: [image.width, image.height], bounds: [...bounds] });
    }
    return output;
  }, job);
  for (const item of result) {
    expect(item.size).toEqual([2400, 1350]);
    expect(item.bounds.every(({ x, end, y }) => x >= 31 && end <= 1168.5 && y >= 32 && y <= 643)).toBe(true);
  }
  expect(result[1].bounds.some(({ text }) => text.startsWith('Organic  ·'))).toBe(true);
  expect(result.flatMap(({ bounds }) => bounds).some(({ text }) => /^Frequent\b/.test(text))).toBe(false);
  expect(result[2].bounds.some(({ text }) => text.startsWith('Whales  ·'))).toBe(true);
  expect(result[3].bounds.some(({ text }) => text.startsWith('Early Buyers  ·'))).toBe(true);
  expect(result[5].bounds.some(({ text }) => text === 'Wallet flow timeline unavailable')).toBe(true);
  expect(result[5].bounds.some(({ text }) => text === 'Completed price candles unavailable')).toBe(true);
});

test('reuses the cached image response for export without contacting the CDN during sharing', async ({ page }) => {
  const meta = { ...timelineFixtureJob(timelineMint, '15M').metadata!,
    imageUrl: 'https://assets.geckoterminal.com/nu5we2qsxub00bd94itvc4umqsid' };
  const job = { ...timelineFixtureJob(timelineMint, '15M'), metadata: meta };
  const requests: string[] = [];
  await page.route('**/fixtures/analysis?*', (route) => route.fulfill({ json: job }));
  await page.route('**/fixtures/analysis/tokens/**', (route) => route.fulfill({ json: {
    mint: job.mint, window: job.window, metadata: meta, chart: job.chart,
  } }));
  await page.route('**/fixtures/feed/image?*', (route) => route.fulfill({
    contentType: 'image/png', path: 'frontend/public/favicon-32x32.png',
  }));
  await page.route('https://assets.geckoterminal.com/**', (route) => route.abort());
  page.on('request', (request) => {
    if (/\/fixtures\/|assets\.geckoterminal\.com/.test(request.url())) requests.push(request.url());
  });
  await page.goto(token(timelineMint, '15M'));
  const coin = page.locator('.token-head img.coin');
  await expect.poll(() => coin.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(32);
  const before = [...requests];
  await page.getByRole('button', { name: 'Share analysis' }).click();
  const preview = page.getByRole('dialog').getByRole('img');
  const sampled = await preview.evaluate(async (img: HTMLImageElement) => {
    await img.decode();
    const copy = document.createElement('canvas');
    copy.width = img.naturalWidth;
    copy.height = img.naturalHeight;
    const context = copy.getContext('2d')!;
    context.drawImage(img, 0, 0);
    return [...context.getImageData(2 * 43, 2 * 95, 1, 1).data];
  });
  expect(sampled).toEqual([255, 255, 255, 255]);
  expect(requests).toEqual(before);
  expect(before.filter((url) => url.includes('/feed/image?'))).toHaveLength(1);
  expect(before.some((url) => url.startsWith('https://assets.geckoterminal.com'))).toBe(false);
});

const holderCutoff = '2026-12-13T09:20:00.000Z';
const snapshotId = '6f1c2a90-4b7e-4d61-9a1f-2f4c8e9b0d11';
const holderFixture = {
  status: 'ready', mint: timelineMint, capturedAt: holderCutoff, stale: true, count: 26,
  behavior: { organic: 4, organicShare: null, volumeMakers: 2, others: 5, insufficient: 15 },
  concentration: { share: .201, denominator: 'total' },
  entryValuation: { basis: 'estimated_fdv', count: 17, mean: 654_390, median: 355_730 },
  minimumConviction: { count: 11, mean: 1_036_800, median: 864_000, ageShare: null },
  portfolio: { count: 23, mean: 2610, median: 2280 },
  pnl: { count: 11, usd: -2400, profitable: 3, medianReturn: -53.2, returnCount: 10 },
  allocation: { evaluated: 24, complete: 23, priced: 22, usd: 30_000, partial: 1, omitted: 3,
    assets: [
      { mint: 'native:sol', symbol: 'SOL', image: null, usd: 20_000, holders: 11, share: 2 / 3 },
      { mint: 'stable', symbol: 'USDC', image: null, usd: 8000, holders: 4, share: 8 / 30 },
      { mint: 'others', symbol: 'Others', image: null, usd: 2000, holders: 4, share: 2 / 30 },
    ] },
};
const savedShareUrl = token(timelineMint, '24H') + '&snapshot=' + snapshotId;

test('switches both frozen PNGs on a saved page and shares the exact selected bytes and section link', async ({ page }) => {
  const calls: string[] = [];
  await page.addInitScript(() => {
    const canvasTexts: string[] = [];
    Object.assign(window, { canvasTexts });
    const fill = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, max) {
      canvasTexts.push(text);
      return max === undefined ? fill.call(this, text, x, y) : fill.call(this, text, x, y, max);
    };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async (value: string) => sessionStorage.setItem('shared-link', value),
      write: async ([item]: ClipboardItem[]) => {
        const png = await item.getType('image/png');
        const digest = await crypto.subtle.digest('SHA-256', await png.arrayBuffer());
        sessionStorage.setItem('shared-image', Array.from(new Uint8Array(digest)).map(v => v.toString(16).padStart(2, '0')).join(''));
      },
    } });
  });
  await page.route('**/fixtures/analysis/snapshots/*', (route) => route.fulfill({ json: {
    ...timelineFixtureJob(timelineMint, '24H'), id: snapshotId,
    snapshot: { id: snapshotId, source: 'analysis', savedAt: '2026-12-13T09:30:00Z' },
  } }));
  await page.route('**/fixtures/holder-intelligence?*', route => route.fulfill({ json: holderFixture }));
  page.on('request', (request) => {
    if (/\/fixtures\/|coingecko\.com|helius/.test(request.url())) calls.push(request.method() + ' ' + request.url());
  });

  await page.goto(savedShareUrl);
  await expect(page.getByRole('heading', { name: 'Holder Intelligence (Top 26)' })).toBeVisible();
  const baseline = [...calls];
  await page.getByRole('button', { name: 'Share analysis' }).click();
  const dialog = page.getByRole('dialog');
  const flow = dialog.getByRole('button', { name: 'Flow Intelligence', exact: true });
  const holder = dialog.getByRole('button', { name: 'Holder Intelligence', exact: true });
  await expect(flow).toHaveAttribute('aria-pressed', 'true');
  const image = dialog.getByRole('img');
  const digest = async () => {
    await expect.poll(() => image.evaluate((img: HTMLImageElement) => [img.naturalWidth, img.naturalHeight])).toEqual([2400, 1350]);
    return image.evaluate(async (img: HTMLImageElement) => {
      const data = await fetch(img.src).then(res => res.arrayBuffer());
      const hash = await crypto.subtle.digest('SHA-256', data);
      return Array.from(new Uint8Array(hash)).map(v => v.toString(16).padStart(2, '0')).join('');
    });
  };
  const assertActions = async (link: string, filename: RegExp) => {
    const expected = await digest();
    await dialog.getByRole('button', { name: 'Copy image' }).click();
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem('shared-image'))).toBe(expected);
    await dialog.getByRole('button', { name: 'Copy link' }).click();
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem('shared-link'))).toBe(link);
    const loading = page.waitForEvent('download');
    await dialog.getByRole('link', { name: 'Download PNG' }).click();
    const download = await loading;
    expect(download.suggestedFilename()).toMatch(filename);
    const bytes = await readFile((await download.path())!);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(expected);
    return expected;
  };
  const flowDigest = await assertActions(origin + savedShareUrl, /-24H-.*\.png$/);
  await holder.click();
  await expect(holder).toHaveAttribute('aria-pressed', 'true');
  await expect(image).toHaveAccessibleName(/Holder Intelligence/);
  const holderLink = origin + savedShareUrl + '#holder-intelligence';
  const holderDigest = await assertActions(holderLink, /-holders-2026-12-13\.png$/);
  expect(holderDigest).not.toBe(flowDigest);
  const labels = await page.evaluate(() => (window as Window & { canvasTexts?: string[] }).canvasTexts ?? []);
  for (const label of ['Holder Intelligence (Top 26)', 'Holder Concentration', 'Est. Entry FDV', 'Holder Conviction',
    'Average Portfolio Value', 'Est. Unrealized PnL', 'Portfolio Allocation', 'Others', '≥ 4 / 26', '≥ 12 days']) {
    expect(labels).toContain(label);
  }
  expect(labels.some(label => label.includes('Stale retained snapshot') && label.includes('Partial PnL'))).toBe(true);
  expect(labels.some(label => label.includes('Partial allocation') && label.includes('3 unpriced positions omitted'))).toBe(true);
  await flow.click();
  expect(await digest()).toBe(flowDigest);
  await holder.click();
  expect(await digest()).toBe(holderDigest);
  expect(calls).toEqual(baseline);

  // Simulate opening the copied production URL on the local fixture origin.
  await dialog.getByRole('button', { name: 'Close' }).click();
  await page.goto(savedShareUrl + '#holder-intelligence');
  await page.reload();
  const navigation = page.getByRole('navigation', { name: 'Analysis sections' });
  await expect(navigation.getByRole('link', { name: /Holder Intelligence/ })).toHaveAttribute('aria-current', 'location');
  await expect(page.locator('.saved-label')).toContainText('Saved snapshot');
  const section = page.getByRole('region', { name: 'Holder Intelligence (Top 26)' });
  await expect(section.locator('time')).toHaveAttribute('datetime', holderCutoff);
  await expect.poll(async () => {
    const box = await section.boundingBox();
    const header = await navigation.boundingBox();
    return !!box && !!header && box.y >= header.y + header.height - 2 && box.y < header.y + header.height + 40;
  }).toBe(true);
  await page.getByRole('button', { name: 'Share Holder Intelligence' }).click();
  await expect(holder).toHaveAttribute('aria-pressed', 'true');
  expect(calls.every(call => call.startsWith('GET '))).toBe(true);
});

test('keeps Holder image export disabled while unavailable and offers equal choices on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await page.route('**/fixtures/holder-intelligence?*', route => route.fulfill({
    json: { status: 'unavailable', reason: 'holders_not_indexed_yet', retryAfter: '2026-12-13T09:30:00Z' },
  }));
  await page.goto(token(timelineMint, '15M'));
  await page.getByRole('navigation', { name: 'Analysis sections' }).getByRole('link', { name: /Holder Intelligence/ }).click();
  await page.getByRole('button', { name: 'Share Holder Intelligence' }).click();
  const dialog = page.getByRole('dialog');
  const choices = dialog.getByRole('group', { name: 'Intelligence to share' }).getByRole('button');
  await expect(choices.nth(1)).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog.getByText('Holder Intelligence is unavailable for sharing.')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Copy image' })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: 'Download PNG' })).toBeDisabled();
  await expect(dialog.getByRole('img')).toHaveCount(0);
  const sizes = await choices.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().width));
  expect(sizes[0]).toBeCloseTo(sizes[1], 1);
  await choices.nth(0).click();
  await expect(dialog.getByRole('link', { name: 'Download PNG' })).toBeVisible();
});

test('promotes a loading Holder selection when the existing holder read completes', async ({ page }) => {
  let respond!: () => void;
  const pending = new Promise<void>(resolve => { respond = resolve; });
  await page.route('**/fixtures/holder-intelligence?*', async route => {
    await pending;
    await route.fulfill({ json: { ...holderFixture, allocation: { ...holderFixture.allocation, assets: [] } } });
  });
  await page.goto(token(timelineMint, '15M'));
  await page.getByRole('button', { name: 'Share analysis' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Holder Intelligence', exact: true }).click();
  await expect(dialog.getByText('Collecting holder data…')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Copy image' })).toBeDisabled();
  respond();
  await expect(dialog.getByRole('img', { name: /Holder Intelligence/ })).toBeVisible();
  await expect(dialog.getByRole('link', { name: 'Download PNG' })).toBeVisible();
});

test('fits long Holder names and large amounts with available asset icon fallbacks', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(async (holder) => {
    const { renderShareCard } = await import(new URL('/share-card.ts', location.href).href);
    const bounds: { text: string; x: number; end: number; y: number }[] = [];
    const fill = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y) {
      const width = this.measureText(text).width;
      const start = x - (this.textAlign === 'right' ? width : this.textAlign === 'center' ? width / 2 : 0);
      bounds.push({ text, x: start, end: start + width, y });
      return fill.call(this, text, x, y);
    };
    const image = await createImageBitmap(await renderShareCard({
      holder: { ...holder, portfolio: { count: 1, mean: 3e37, median: 2e37 },
        allocation: { ...holder.allocation, usd: 3e37, assets: holder.allocation.assets.map((asset, i) => ({
          ...asset, symbol: i === 0 ? 'VeryLongAsset'.repeat(20) : asset.symbol, usd: 1e37,
        })) } },
      name: 'Very long holder token name '.repeat(10), symbol: 'SYMBOL'.repeat(15),
      valuation: { kind: 'fdv', usd: 1e37 }, token: null, assetIcons: new Map(),
    }));
    return { bounds, size: [image.width, image.height] };
  }, holderFixture);
  expect(result.size).toEqual([2400, 1350]);
  expect(result.bounds.every(({ x, end, y }) => x >= 31 && end <= 1168.5 && y >= 32 && y <= 660)).toBe(true);
  expect(result.bounds.some(({ text }) => text === 'Holder Intelligence (Top 26)')).toBe(true);
  expect(result.bounds.some(({ text }) => text.startsWith('Very long holder') && text.endsWith('…'))).toBe(true);
});
