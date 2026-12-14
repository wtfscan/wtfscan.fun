import { expect, test, type Page } from '@playwright/test';
import { events, mint, reviewTime, timelineFixtureJob, truncatedMint } from './fixtures.ts';

const side = (trades: number, volumeUsd: number) => ({ trades, volumeUsd, uniqueWallets: 4, unattributedUsd: 0,
  concentration: [{ size: 1, wallets: 1, share: 0.3 }, { size: 3, wallets: 3, share: 0.6 }, { size: 5, wallets: 4, share: 1 }] });
// Facts as recorded by m7_recent_summary for a completed public analysis.
const summary = {
  version: 1, state: 'complete', cutoff: '2026-12-06T11:40:00+00:00',
  price: { changePercent: -8.2, coverage: 'complete' },
  totals: { buyUsd: 100, sellUsd: 300, measurableTrades: 12 },
  coverage: { trades: 'complete_indexed', observedTrades: 12, missingUsd: 0, missingDirection: 0, excludedIdentityOrTime: 0,
    unattributedBuyUsd: 0, unattributedSellUsd: 0 },
  activity: { buy: side(4, 100), sell: side(8, 300), imbalance: { buyToSell: 0.33, sellToBuy: 3 } },
  insight: { kind: 'imbalance', side: 'sell', text: 'Sell volume is 3.0x observed buy volume.' },
  enrichment: { status: 'available', eligible: 1, conclusive: 1, classified: { buyShare: 1, sellShare: 1 }, experienced: null,
    earlyBuyers: { status: 'verified', count: 9, activity: 'observed', methodology: 2,
      flow: { buyUsd: 0, sellUsd: 216, buyShare: 0, sellShare: 0.72 } } },
};
const scan = (index: number, facts: unknown) => ({
  token: { mint: '1'.repeat(31) + 'ABCDEFGHJKLM'[index], name: 'Scanned ' + index, symbol: 'SCN' + index, imageUrl: null,
    valuation: { kind: index ? 'market_cap' : 'fdv', usd: 2.5e6 } },
  window: '1H', analyzedAt: reviewTime, changePercent: -8.2, observedVolumeUsd: 400, summary: facts,
});

async function home(page: Page) {
  const providers: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname.includes('/analysis') || /coingecko|helius/.test(url.hostname)) providers.push(request.url());
  });
  await page.clock.setFixedTime(new Date(reviewTime));
  await page.route('**/fixtures/feed/recent?*', (route) => route.fulfill({ json: {
    analyses: [scan(0, summary), scan(1, null)], nextCursor: null } }));
  await page.goto('/');
  return providers;
}

test('Latest Scans renders stored insight facts in the shared row and the homepage makes no provider calls', async ({ page }) => {
  const providers = await home(page);
  const latest = page.getByRole('region', { name: 'Latest Scans' });
  const trending = page.getByRole('region', { name: 'Trending', exact: true });
  const [stored, older] = await latest.locator('a.scan-row').all();
  await expect(stored.locator('.scan-headline')).toHaveText('The OGs are dumping.');
  await expect(stored.locator('.scan-headline')).toHaveAttribute('title', 'Early Buyers accounted for 72% of observed sell volume.');
  await expect(stored).not.toContainText(/Vol|accounted for|swaps|Partial coverage/);
  await expect(stored.locator('.scan-context')).toHaveText(/^Mcap\* \(.*\) \$2\.5M · Just now$/);
  await expect(stored).toHaveAttribute('href', '/token/' + '1'.repeat(31) + 'A?window=1H&scan=' + encodeURIComponent(reviewTime));
  await expect(older.locator('.scan-headline')).toHaveText('Scan recorded.');
  await expect(trending.locator('a.scan-row')).toHaveCount(7);
  await expect(latest.getByRole('button', { name: 'Load more' })).toHaveCount(0);
  // Identical information hierarchy in both columns.
  const shape = (row: typeof stored) => row.evaluate((node) => [...node.children].map((child) => (child.getAttribute('class') ?? '').split(' ')[0]));
  const trendingShape = await shape(trending.locator('a.scan-row').first());
  expect(await shape(stored)).toEqual(trendingShape);
  expect(trendingShape.slice(1)).toEqual(['scan-main', 'scan-side', 'feed-arrow']);
  await expect(page.locator('.try')).toHaveCount(0);
  await expect(page.getByText(/^Try /)).toHaveCount(0);
  for (const copy of ['WTF happened to your coin?', "Know who's buying. Know who's dumping.", 'Built for Solana. Powered by CoinGecko API']) {
    await expect(page.getByText(copy, { exact: true })).toBeVisible();
  }
  expect(providers).toEqual([]);
});

test('Trending rows use the approved voice and keep evidence and partial coverage', async ({ page }) => {
  await page.route('**/fixtures/feed?*', (route) => route.fulfill({ json: { nextCursor: null, events: [
    { ...events[0], analysis: { ...events[0].analysis, insight: 'Buy volume is 2.8x observed sell volume. Trade coverage is partial.' } },
    { ...events[1], token: { ...events[1].token, mint: '1'.repeat(31) + 'Z' }, analysis: null },
  ] } }));
  await home(page);
  const rows = page.getByRole('region', { name: 'Trending', exact: true }).locator('a.scan-row');
  await expect(rows.first().locator('.scan-headline')).toHaveText('Buying as fuck.');
  await expect(rows.first()).not.toContainText(/2\.8x|Partial coverage/);
  await expect(rows.nth(1).locator('.scan-headline')).toHaveText('Data went AFK.');
  await expect(page.locator('.home-footnote')).toHaveCount(0);
});

test('navbar and footer link to the official X account securely in both themes', async ({ page }) => {
  await page.goto('/');
  for (const theme of ['light', 'dark']) {
    if (theme === 'dark') await page.getByRole('button', { name: 'Switch to dark theme' }).click();
    const nav = page.getByRole('navigation').getByRole('link', { name: 'WTFscan on X (opens in a new tab)' });
    const footer = page.locator('.footer').getByRole('link', { name: '@wtfscan on X (opens in a new tab)' });
    for (const link of [nav, footer]) {
      await expect(link).toHaveAttribute('href', 'https://x.com/wtfscan');
      await expect(link).toHaveAttribute('target', '_blank');
      await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
      await expect(link.locator('svg')).toBeVisible();
    }
    await expect(footer).toHaveText('@wtfscan');
  }
});

test('token page shows voice headline with exact evidence, no Wallet Flow footer, and renamed labels', async ({ page }) => {
  await page.goto('/token/' + mint + '?window=15M');
  const flow = page.getByRole('region', { name: 'Wallet flow' });
  await expect(flow).toHaveAttribute('aria-busy', 'false', { timeout: 9000 });
  await expect(flow.locator('.flow-foot')).toHaveCount(0);
  await expect(flow.getByText(/Classified volume|buys \/ .* sells|Partial holder coverage|After swap cutoff/)).toHaveCount(0);
  await expect(flow.getByText('Others / Unknown')).toHaveCount(0);
  await expect(page.getByText('Experienced', { exact: false })).toHaveCount(0);
  await expect(page.locator('.analysis-progress')).toHaveText('Scan complete');
  await expect(page.locator('#insight-title')).not.toHaveText(/accounted for/);
});

test('Share PNG wraps a long headline with its evidence and keeps the wallet groups apart', async ({ page }) => {
  const job = timelineFixtureJob(truncatedMint, '24H');
  job.enrichment = { ...job.enrichment!, freshWallets: { status: 'identified', methodology: 'v1', count: 1,
    flow: { buyUsd: 10, sellUsd: 4, buyShare: 0.01, sellShare: 0.01 } } };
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
    const png = await module.renderShareCard({ job, chart: job.chart, group: 'all', groups: ['organic', 'whales', 'early_buyers', 'fresh'],
      name: 'Long', symbol: 'LONG', valuation: { kind: 'fdv', usd: 1e6 },
      headline: 'One wallet. Main character energy. Three wallets stole the show.',
      detail: 'Sampled Whale wallets accounted for 100% of observed sell volume during this window.',
      limitation: null, stale: false, token: null });
    const image = await createImageBitmap(png);
    return { size: [image.width, image.height], bounds };
  }, job);
  expect(result.size).toEqual([2400, 1350]);
  const copy = result.bounds.filter(({ y }) => y > 156 && y < 278 && result.bounds.indexOf(result.bounds.find(({ text }) => text === 'What happened?')!) >= 0);
  const left = copy.filter(({ x }) => x < 100);
  expect(left.map(({ text }) => text).join(' ')).toContain('Sampled Whale wallets accounted for 100% of observed sell volume');
  expect(left.every(({ end, y }) => end < 640 && y < 278)).toBe(true);
  // Up to six rows use the compact layout; every label stays on its own line.
  const names = ['Organic', 'Volume Makers', 'Whales', 'Early Buyers', 'Fresh Wallets', 'Others'];
  const rows = result.bounds.filter(({ text }) => names.includes(text)).sort((a, b) => a.y - b.y);
  expect(rows.map(({ text }) => text).sort()).toEqual([...names].sort());
  for (let i = 1; i < rows.length; i++) expect(rows[i].y - rows[i - 1].y).toBeGreaterThanOrEqual(30);
  expect(result.bounds.some(({ text }) => text.includes('Mcap* = FDV, not verified market cap'))).toBe(true);
  expect(result.bounds.some(({ text }) => text === 'Mcap*')).toBe(true);
});
