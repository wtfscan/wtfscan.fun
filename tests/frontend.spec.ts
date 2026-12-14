import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { sampleMint, sampleTime, events, fixtureJob, metadata, mint, reviewTime, timelineFixtureJob, timelineMint, truncatedMint } from './fixtures.ts';

const timelineToken = (window: string, address = timelineMint) => '/token/' + address + '?window=' + window;
const bucketGroup = (page: Page) => page.getByRole('group', { name: 'Inspect wallet flow buckets' });
const token = (window?: string) => '/token/' + mint + (window ? '?window=' + window : '');
const panel = (page: Page, name: string) => page.getByRole('region', { name });
const observed = (page: Page) => page.locator('.summary-metrics');
const method = (page: Page) => page.locator('#method');
// TASK-043: per-analysis methodology is a popover opened from the header's Methodology link.
const flowEvidence = (page: Page) => page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Methodology' });
const charts = (page: Page) => panel(page, 'Price & flow');
const windowGroup = (page: Page) => page.getByRole('group', { name: 'Analysis window' });

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date(reviewTime));
});

test('validates a real mint, selects a smart window once, and explicit deep links skip preflight', async ({ page }) => {
  const contexts: string[] = [];
  const starts: string[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'POST') return;
    if (request.url().includes('/context')) contexts.push(request.url());
    else if (request.url().includes('/analysis?')) starts.push(request.url());
  });
  await page.goto('/');
  const input = page.getByRole('textbox', { name: 'Solana token address' });
  await input.fill('A'.repeat(32));
  await input.press('Enter');
  await expect(page.getByText('Enter a valid Solana token address.')).toBeVisible();
  expect(starts).toHaveLength(0);
  await input.fill(mint);
  await input.press('Enter');
  await expect(page).toHaveURL(token('1H'));
  await expect(charts(page).getByRole('img', { name: 'Selected-pool price' })).toBeVisible();
  expect(contexts).toHaveLength(1);
  expect(starts).toHaveLength(1);
  await page.goto(token('15M'));
  await expect(windowGroup(page).getByRole('button', { name: '15M' })).toHaveAttribute('aria-pressed', 'true');
  await expect(charts(page).getByRole('img', { name: 'Selected-pool price' })).toBeVisible();
  expect(contexts).toHaveLength(1);
  expect(starts).toHaveLength(2);
});

test('changes Explore filters and keeps the event timeframe and history', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('a.scan-row')).toHaveCount(7);
  await expect(page.locator('.home-footnote')).toHaveCount(0);
  await page.getByRole('button', { name: 'Dumping' }).click();
  await expect(page.locator('a.scan-row')).toHaveCount(4);
  const first = page.locator('a.scan-row').first();
  const href = await first.getAttribute('href');
  await first.click();
  await expect(page).toHaveURL(href!);
  expect(href).toMatch(/\?window=(5M|15M)&event=\d+$/);
  await expect(page.locator('.saved-label')).toContainText('Saved snapshot');
  await expect(page.getByRole('region', { name: 'Wallet flow' })).toContainText('Wallet flow was not retained for this snapshot.');
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Trending' })).toBeVisible();
});

test('polls the loaded feed depth without overlaps and pauses while hidden', async ({ page }) => {
  await page.clock.install({ time: new Date(reviewTime) });
  let hidden = false;
  await page.addInitScript(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => document.documentElement.dataset.hidden === 'true' });
  });
  let requests: string[] = [];
  let phase = 'initial';
  let release = () => {};
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/fixtures/feed?*', async (route) => {
    const query = new URL(route.request().url()).searchParams;
    const cursor = query.get('cursor');
    requests.push(query.get('filter') + ':' + (cursor ?? 'head'));
    if (query.get('filter') !== 'pumping') return route.continue();
    if (phase === 'failure') return route.fulfill({ status: 503, json: {} });
    if (phase === 'refresh' && !cursor) await blocked;
    const first = { ...events[0], id: phase === 'refresh' ? 50 : 40 };
    return route.fulfill({ json: cursor
      ? { events: [first, { ...events[1], id: 41 }], nextCursor: null }
      : { events: [first], nextCursor: phase === 'refresh' ? 'new' : 'old' } });
  });
  const unrelated: string[] = [];
  page.on('request', (request) => { if (request.url().includes('/analysis')) unrelated.push(request.url()); });
  try {
    await page.goto('/');
    await page.getByRole('button', { name: 'Pumping' }).click();
    await expect(page.locator('a.scan-row')).toHaveCount(2);
    phase = 'failure';
    requests = [];
    await page.clock.runFor(60_000);
    await expect.poll(() => requests).toEqual(['pumping:head']);
    await expect(page.locator('a.scan-row')).toHaveCount(2);
    hidden = true;
    await page.evaluate((value) => { document.documentElement.dataset.hidden = String(value); }, hidden);
    await page.clock.runFor(60_000);
    expect(requests).toEqual(['pumping:head']);
    phase = 'refresh';
    hidden = false;
    await page.evaluate((value) => {
      document.documentElement.dataset.hidden = String(value);
      document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
    await expect.poll(() => requests.length).toBe(2);
    await expect(page.locator('a.scan-row')).toHaveCount(2);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(requests).toEqual(['pumping:head', 'pumping:head']);
    release();
    await expect.poll(() => requests.at(-1)).toBe('pumping:new');
    await expect(page.locator('a.scan-row')).toHaveCount(2);
    await expect(page.getByRole('button', { name: 'Pumping' })).toHaveAttribute('aria-pressed', 'true');
    expect(unrelated).toEqual([]);
  } finally {
    release();
  }
});

test('shows compatible price context and identity while wallet pagination is running', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 900 });
  const complete = fixtureJob(mint, '15M');
  const chart = { ...complete.chart!, coverage: 'partial' as const, changePercent: null,
    candles: complete.chart!.candles.slice(-5) };
  await page.route('**/fixtures/analysis?*', (route) => route.fulfill({
    status: 202, headers: { 'Retry-After': '5' },
    json: { ...complete, state: 'running', result: null, enrichment: null, chart, price: chart,
      metadata: metadata(mint), reportedMovement: { changePercent: -12.5, observedAt: reviewTime, pool: chart.pool } },
  }));
  await page.goto(token('15M'));
  await expect(page.locator('.spot .valuation')).toHaveText('$735K');
  await expect(page.locator('.moveblock').getByRole('button', { name: /CoinGecko rolling 15M change/ })).toBeAttached();
  await expect(page.getByText('CoinGecko rolling 15M')).toHaveCount(0);
  await expect(page.locator('.moveblock')).toContainText('−12.5%');
  await expect(charts(page).getByRole('img', { name: 'Selected-pool price' })).toBeVisible();
  await expect(page.locator('.insight-copy')).toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('.insight-copy .skeleton-headline')).toBeVisible();
  await expect(observed(page).locator('.skeleton')).toHaveCount(3);
});

test('labels stale FDV cache separately from a recent quote observation', async ({ page }) => {
  const fetchedAt = new Date(Date.parse(reviewTime) - 600_000).toISOString();
  await page.route('**/fixtures/analysis/tokens/**', (route) => route.fulfill({ json: {
    mint, window: '15M', chart: null, metadata: { ...metadata(mint), fetchedAt,
      valuation: { kind: 'fdv', usd: 1_240_000 } },
  } }));
  await page.goto(token('15M'));
  const spot = page.locator('.spot');
  await expect(spot.locator('dt').first()).toHaveText('Market Cap*');
  await expect(spot.locator('dt').first().getByRole('button', { name: /Mcap\* is FDV, not verified circulating market cap\./ })).toBeVisible();
  await expect(spot.getByText('FDV, not verified mcap')).toHaveCount(0);
  await expect(spot.getByText('$1.24M', { exact: true })).toBeVisible();
  await expect(spot.locator('.valuation')).toHaveAttribute('title', /Stale cache · 10m ago.*Valuation observation time unavailable/);
  await expect(spot.getByText(/Stale cache/)).toHaveCount(0);
  await expect(spot.locator('.quote')).toHaveAttribute('title', /Quote observed/);
});

test('shows retrieval age immediately when metadata arrives between clock ticks', async ({ page }) => {
  const fetchedAt = new Date(Date.parse(reviewTime) + 4_000).toISOString();
  await page.route('**/fixtures/analysis/tokens/**', async (route) => {
    await page.clock.setFixedTime(new Date(Date.parse(fetchedAt) + 1000));
    await route.fulfill({ json: { mint, window: '15M', chart: null, metadata: { ...metadata(mint), fetchedAt } } });
  });
  await page.goto(token('15M'));
  await expect(page.locator('.spot .valuation')).toHaveAttribute('title', /Metadata just now/, { timeout: 3000 });
});

test('shows sampled coverage at a fixed cutoff', async ({ page }) => {
  await page.clock.setFixedTime(new Date(sampleTime));
  await page.goto('/token/' + sampleMint + '?window=24H');
  // A 21-minute 24H sample is materially sampled, so its headline is scoped (TASK-042 closeout).
  await expect(page.getByRole('heading', { name: "It's a yard sale." })).toBeVisible();
  // The sample scope sits on the net-flow metric as a compact chip (TASK-043).
  await expect(page.getByRole('button', { name: /^Sample: 2,400 observed swaps over 21m 0s\. Observed activity only/ })).toBeVisible();
  await expect(page.locator('.insight-status')).not.toContainText('observed swaps');
  await flowEvidence(page).click();
  await expect(page.getByRole('button', { name: /^Partial price coverage · 62\/288 candles/ })).toBeAttached();
  await expect(page.getByText('Cached wallet evidence only.', { exact: false })).toBeVisible();
  await expect(page.locator('.launchpad')).toHaveCount(0);
  await expect(page.locator('.moveblock + div .scope-chip, .summary-metrics .scope-chip')).toHaveText('Sample');
  await expect(page.getByRole('button', { name: 'View 15M' })).toBeVisible();
  await expect(page).toHaveURL(/window=24H/);
});

test('distinguishes empty feeds from failures and retries only the selected feed filter', async ({ page }) => {
  await page.route('**/fixtures/feed?*', (route) => {
    if (route.request().url().includes('dumping')) return route.fulfill({ json: { events: [], nextCursor: null } });
    if (route.request().url().includes('pumping')) return route.fulfill({ status: 503, json: {} });
    return route.continue();
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Dumping' }).click();
  await expect(page.getByText('No activity observed in the last 24 hours for this filter.')).toBeVisible();
  await page.getByRole('button', { name: 'Pumping' }).click();
  await expect(page.getByText('The activity feed is temporarily unavailable.')).toBeVisible();
  const retry = page.waitForRequest('**/fixtures/feed?filter=pumping&limit=20');
  await page.getByRole('button', { name: 'Try again' }).click();
  await retry;
});

test('shows initial activity before enrichment and switches all sections to partial 24H', async ({ page }) => {
  await page.goto(token('4H'));
  const flow = panel(page, 'Wallet flow');
  const ranking = panel(page, 'Top wallets');
  await expect(page.getByRole('status').filter({ hasText: 'Swap activity is ready. Loading wallet classifications.' })).toBeAttached();
  await expect(observed(page).locator('strong')).toHaveCount(2);
  await expect(flow).toHaveAttribute('aria-busy', 'true');
  await expect(flow.getByRole('button', { name: /Others \/ Unknown/ })).toHaveCount(0);
  await expect(flow.getByText(/Classified coverage|\$[0-9]/)).toHaveCount(0);
  await expect(ranking.getByRole('link')).toHaveCount(5);
  await expect(ranking.locator('.skeleton-wallet-label')).toHaveCount(5);
  // The fixture supplies Retry-After: 5. The first poll occurs after the initial result is visible.
  await expect(flow).toHaveAttribute('aria-busy', 'false', { timeout: 9000 });
  await expect(flow.getByRole('group', { name: 'Organic' })).toBeVisible();
  await expect(ranking.locator('.skeleton-wallet-label')).toHaveCount(0);
  // A snapshot saved before wallet model 2: Organic (its Frequent group) and Others are measured rows.
  await expect(panel(page, 'Wallet flow').locator('.flow-row:not(.flow-row-waiting) .flow-track')).toHaveCount(2);
  const spot = await page.locator('.spot .valuation').textContent();
  await windowGroup(page).getByRole('button', { name: '24H' }).click();
  await expect(page).toHaveURL(token('24H'));
  await expect(page.locator('.moveblock + div .scope-chip, .summary-metrics .scope-chip')).toHaveText('Sample');
  await flowEvidence(page).click();
  await expect(page.getByText('Indexed trade coverage is partial.', { exact: false })).toContainText('Observed swaps');
  await expect(page.locator('.spot .valuation')).toHaveText(spot!);
  await expect(page.getByRole('group', { name: 'Analysis window' })).toHaveCount(1);
});

test('rejects superseded jobs and newer fallback chart cutoffs', async ({ page }) => {
  let releaseOld: () => void = () => {};
  const oldResponse = new Promise<void>((resolve) => { releaseOld = resolve; });
  await page.route('**/fixtures/analysis?*', async (route) => {
    if (route.request().url().includes('window=5M')) {
      await new Promise((done) => setTimeout(done, 1800));
      await route.fulfill({ json: fixtureJob(mint, '5M') }).catch(() => {}).finally(releaseOld);
    } else if (route.request().url().includes('window=15M')) {
      const { chart: _chart, ...oldJob } = fixtureJob(mint, '15M');
      await route.fulfill({ json: oldJob });
    } else await route.continue();
  });
  await page.route('**/fixtures/analysis/tokens/**', async (route) => {
    const chart = fixtureJob(mint, '15M').chart!;
    await route.fulfill({ json: { mint, window: '15M', metadata: null,
      chart: { ...chart, cutoff: new Date(Date.parse(chart.cutoff) + 1000).toISOString() } } });
  });
  const start = page.waitForRequest('**/fixtures/analysis?*window=5M');
  await page.goto(token('5M'));
  await start;
  await windowGroup(page).getByRole('button', { name: '15M' }).click();
  await expect(charts(page).getByText('Price candles unavailable.')).toBeVisible();
  await oldResponse;
  await expect(observed(page).locator('strong')).toHaveCount(2);
  await expect(windowGroup(page).locator('[aria-pressed=true]')).toHaveText('15M');
});

test('lists available groups with buy, sell and net and discloses unavailable groups', async ({ page }) => {
  await page.goto(token('5M'));
  const flow = panel(page, 'Wallet flow');
  // Organic and Others are measured; the other groups keep their lifecycle state (TASK-043, TASK-047).
  await expect(flow.locator('.flow-row:not(.flow-row-waiting)')).toHaveCount(2);
  await expect(flow.locator('.flow-row-waiting[data-state=unavailable]')).toHaveCount(4);
  await expect(flow.locator('.flow-row-waiting').filter({ hasText: 'Volume Makers' })).toContainText('Not evaluated for this snapshot');
  await expect(flow.locator('.flow-row-waiting').filter({ hasText: 'Whales' })).toContainText('Unavailable: Holder evidence unavailable');
  const group = flow.getByRole('group', { name: 'Organic' });
  await expect(flow.locator('.flow-group[aria-pressed]')).toHaveCount(0);
  await group.focus();
  await expect(flow.locator('.flow-row:focus-within .flow-gross')).toContainText(/Buy .*Sell /);
  await expect(flow.getByText(/Frequent/)).toHaveCount(0);
  await expect(flow.getByRole('group', { name: 'Others' })).toBeVisible();
  await flowEvidence(page).click();
  await expect(method(page).getByText('Fresh Wallets · Age evidence unavailable for this snapshot.')).toBeVisible();
  await expect(method(page).getByText('Whales · Holder evidence unavailable.')).toBeVisible();
  await expect(method(page).getByText('Early Buyers · Verified launch evidence unavailable.')).toBeVisible();
  // The methodology popover is modal and closes with Escape.
  await page.keyboard.press('Escape');
  await expect(method(page)).not.toBeVisible();
  const walletPanel = panel(page, 'Top wallets');
  const top = () => walletPanel.getByRole('link').first().getAttribute('href');
  await walletPanel.getByRole('button', { name: 'Buyers' }).click();
  const buyer = await top();
  await walletPanel.getByRole('button', { name: 'Sellers' }).click();
  expect(await top()).not.toBe(buyer);
  expect(buyer).toMatch(/^https:\/\/solscan.io\/account\//);
  await walletPanel.getByRole('button', { name: 'Net' }).click();
  await expect(walletPanel.getByRole('link')).toHaveCount(5);
});

test('distinguishes pending Early Buyers, verified zero, and observed dominance in the existing panels', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const initial = fixtureJob(mint, '15M', 'initial-ready');
  const final = fixtureJob(mint, '15M', 'complete');
  const totals = final.result!.totals;
  const wallet = final.result!.activity.byAbsoluteNet[0].wallet;
  const flows = { buyUsd: totals.buyUsd * .75, sellUsd: totals.sellUsd * .75, buyShare: .75, sellShare: .75 };
  final.enrichment = { ...final.enrichment!, experienced: null, experiencedWallets: [],
    classified: { buyShare: .75, sellShare: .75 },
    earlyBuyers: { status: 'verified', count: 30, flow: flows, wallets: [{ wallet, experienced: true }] } };
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/fixtures/analysis?*', (route) => route.fulfill({ json: initial, status: 202, headers: { 'retry-after': '0' } }));
  await page.route('**/fixtures/analysis/jobs/*', async (route) => {
    await gate;
    await route.fulfill({ json: final });
  });
  await page.goto(token('15M'));
  const row = panel(page, 'Wallet flow').locator('.flow-row').filter({ hasText: 'Early Buyers' });
  try {
    // Every group row is visible and pending while wallets are classified; none claims a value.
    await expect(panel(page, 'Wallet flow').locator('.flow-row-waiting[data-state=pending]')).toHaveCount(6);
    await expect(row).toContainText('Scanning');
    await expect(row.locator('.flow-gross')).toHaveCount(0);
  } finally { release(); }
  await flowEvidence(page).click();
  await expect(page.getByText('30 Early Buyers · First 30 identified buyers in the first 5 minutes · Verified launch. Indexed swaps may omit some buyers.')).toBeVisible();
  await expect(page.getByRole('heading', { name: /^The OGs are (back for seconds|dumping)\.$/ })).toBeVisible();
  await expect(panel(page, 'Top wallets').locator('.wallet-tag').first()).toHaveText('Early Buyers');

  final.enrichment.earlyBuyers = { status: 'verified', count: 112, wallets: [], methodology: 2, activity: 'zero',
    flow: { buyUsd: 0, sellUsd: 0, buyShare: 0, sellShare: 0 } };
  final.enrichment.classified = { buyShare: 0, sellShare: 0 };
  await page.reload();
  await expect(row.locator('.flow-net')).toHaveText('$0');
  await flowEvidence(page).click();
  await expect(page.getByText('112 Early Buyers · Identified buyers in the first 10 minutes of trading · Verified launch. Indexed swaps may omit some buyers.')).toBeVisible();
  await expect(page.getByRole('heading', { name: /Early Buyers lead/ })).toHaveCount(0);

  final.enrichment.earlyBuyers = { status: 'incomplete' };
  await page.reload();
  await flowEvidence(page).click();
  await expect(page.getByText('Early Buyers · Incomplete launch evidence.')).toBeVisible();
  await expect(row).toHaveAttribute('data-state', 'unavailable');
});

test('shows Fresh Wallets by indexed age with distinct identified, zero and incomplete states', async ({ page }) => {
  const final = timelineFixtureJob(timelineMint, '15M');
  const totals = final.result!.totals;
  const wallet = final.result!.activity.byAbsoluteNet[0].wallet;
  const flow = { buyUsd: totals.buyUsd * .2, sellUsd: totals.sellUsd * .1, buyShare: .2, sellShare: .1 };
  final.enrichment = { ...final.enrichment!, freshWallets: { status: 'identified', methodology: 'helius-indexed-age-v1', count: 2,
    activity: 'observed', flow, wallets: [wallet] } };
  final.timeline = { ...final.timeline!, groups: { ...final.timeline!.groups,
    fresh: final.timeline!.all.map(([buy, sell, swaps]) => [buy * .2, sell * .1, swaps]) } };
  await page.route('**/fixtures/analysis?*', (route) => route.fulfill({ json: final }));
  await page.goto(timelineToken('15M'));
  const flowPanel = panel(page, 'Wallet flow');
  const row = flowPanel.locator('.flow-row[data-cohort=fresh]');
  await expect(row).toContainText('Fresh');
  await row.getByRole('button').click();
  await expect(row.getByRole('button')).toHaveAttribute('aria-pressed', 'true');
  await expect(panel(page, 'Top wallets').getByText(/Fresh/).first()).toBeVisible();
  await flowEvidence(page).click();
  await expect(page.getByText('2 Fresh Wallets · Indexed age ≤ 7 days · Earliest Helius-indexed activity, corroborated by direct history. Not proof of wallet creation.')).toBeVisible();

  final.enrichment.freshWallets = { status: 'zero', methodology: 'helius-indexed-age-v1', count: 0, activity: 'zero',
    flow: { buyUsd: 0, sellUsd: 0, buyShare: 0, sellShare: 0 }, wallets: [] };
  await page.reload();
  await expect(row.locator('.flow-net')).toHaveText('$0');
  await flowEvidence(page).click();
  await expect(page.getByText('Fresh Wallets · Indexed age ≤ 7 days · None among the checked wallets in this window.')).toBeVisible();

  final.enrichment.freshWallets = { status: 'incomplete', methodology: 'helius-indexed-age-v1', count: 0, activity: 'incomplete' };
  await page.reload();
  await flowEvidence(page).click();
  await expect(page.getByText('Fresh Wallets · Indexed age ≤ 7 days · Age evidence incomplete for this snapshot.')).toBeVisible();
  await expect(row).toHaveAttribute('data-state', 'unavailable');
});

test('reports the launch hold and preserves the token identity', async ({ page }) => {
  await page.route('**/fixtures/analysis?*', (route) => route.fulfill({ json: fixtureJob(mint, '15M', 'failed') }));
  await page.goto(token('15M'));
  await expect(page.getByText('New scans are currently paused.', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: /Retry scan|Refresh/ })).toHaveCount(0);
  await expect(observed(page).locator('strong')).toHaveText(['—', '—', '—']);
  await expect(page.getByRole('link', { name: 'Solscan ↗' })).toHaveAttribute('href', 'https://solscan.io/token/' + mint);
});

test('copies the contract, persists theme, and remains usable by keyboard', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(token('15M'));
  await page.getByRole('button', { name: 'Copy CA' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText('Address copied', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(mint);
  await page.getByRole('button', { name: 'Switch to dark theme' }).click();
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.getByRole('textbox', { name: 'Solana token address' }).focus();
  await expect(page.getByRole('textbox', { name: 'Solana token address' })).toBeFocused();
});

for (const width of [1440, 1280, 768, 390, 320]) {
  test(`keeps the complete token price on one line at ${width}px in both themes`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.route('**/fixtures/analysis/tokens/**', (route) => route.fulfill({
      json: { mint, window: '15M', chart: fixtureJob(mint, '15M').chart, metadata: {
        ...metadata(mint), name: 'Quantum Grid Hub', symbol: 'Quantum', priceUsd: 0.00000116837,
      } },
    }));
    await page.goto(token('15M'));
    const price = page.locator('.spot .quote');
    await expect(price).toHaveText('$0.00000116837');
    await expect(price).toHaveAttribute('title', /^Token price \$0\.00000116837/);
    await page.evaluate(() => document.fonts.ready.then(() => undefined));

    for (const theme of ['light', 'dark']) {
      if (theme === 'dark') await page.getByRole('button', { name: 'Switch to dark theme' }).click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      const layout = await price.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const text = range.getBoundingClientRect();
        const bounds = element.closest('.token-head')!.getBoundingClientRect();
        const identity = element.closest('.token-head')!.querySelector('.identity')!.getBoundingClientRect();
        return {
          lines: range.getClientRects().length,
          insideHeader: text.left >= bounds.left - 1 && text.right <= bounds.right + 1,
          clearOfIdentity: text.left >= identity.right - 1 || text.top >= identity.bottom - 1,
          pageFits: document.documentElement.scrollWidth <= innerWidth,
        };
      });
      expect(layout).toEqual({ lines: 1, insideHeader: true, clearOfIdentity: true, pageFits: true });
    }
  });

  test(`checks overflow, layout and accessibility at ${width}px`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
    await page.setViewportSize({ width, height: 900 });
    const overflows = () => page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
    await page.goto('/');
    await expect(page.locator('a.scan-row')).toHaveCount(7);
    expect(await overflows()).toBe(false);
    await expect(page.locator('a.scan-row .scan-context').first()).toContainText('Mcap $735K');
    await expect(page.locator('a.scan-row .scan-context').nth(1)).toContainText('Mcap*');
    // Balanced rows: identity on the left, move and context aligned to the right edge.
    const [row] = await page.locator('a.scan-row').all();
    const [rowBox, sideBox, mainBox] = await Promise.all([row.boundingBox(), row.locator('.scan-side').boundingBox(), row.locator('.scan-main').boundingBox()]);
    expect(sideBox!.x).toBeGreaterThan(mainBox!.x);
    expect(rowBox!.x + rowBox!.width - (sideBox!.x + sideBox!.width)).toBeLessThan(48);
    const heights = await page.locator('a.scan-row').evaluateAll((rows) => rows.map((row) => Math.round(row.getBoundingClientRect().height)));
    expect(new Set(heights).size).toBe(1);
    // Two equal columns on desktop; Latest Scans stacks above Trending on narrow screens.
    const [latestBox, trendingBox] = await Promise.all([page.getByRole('region', { name: 'Latest Scans' }).boundingBox(),
      page.getByRole('region', { name: 'Trending' }).boundingBox()]);
    if (width >= 1280) {
      expect(Math.abs(latestBox!.width - trendingBox!.width)).toBeLessThan(1);
      expect(latestBox!.y).toBe(trendingBox!.y);
    } else if (width <= 768) expect(latestBox!.y + latestBox!.height).toBeLessThanOrEqual(trendingBox!.y);
    const a11y = async () => {
      const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
      return violations.map(({ id, nodes }) => ({ id, targets: nodes.map(({ target }) => target) }));
    };
    expect(await a11y()).toEqual([]);
    await page.goto(timelineToken('15M'));
    await expect(charts(page).getByRole('img', { name: 'Selected-pool price' })).toBeVisible();
    expect(await overflows()).toBe(false);
    expect(await a11y()).toEqual([]);
    const flow = await panel(page, 'Wallet flow').boundingBox();
    const price = await charts(page).boundingBox();
    if (width >= 768) {
      expect(price!.x).toBeLessThan(flow!.x);
      await bucketGroup(page).getByRole('button').nth(6).hover();
      await expect(page.locator('.chart-tooltip')).toContainText('Net');
    } else expect(price!.y).toBeLessThan(flow!.y);
    await page.getByRole('button', { name: 'Switch to dark theme' }).click();
    expect(await a11y()).toEqual([]);
    await page.goto('/');
    await expect(page.locator('a.scan-row')).toHaveCount(7);
    expect(await overflows()).toBe(false);
    expect(await a11y()).toEqual([]);
    expect(errors).toEqual([]);
  });
}

for (const width of [1440, 390]) {
  test(`refreshes the selected window and preserves its snapshot at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    let starts = 0;
    let reads = 0;
    let release = () => {};
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    await page.route('**/fixtures/analysis?*', async (route) => {
      expect(new URL(route.request().url()).searchParams.get('window')).toBe('15M');
      if (++starts === 2) {
        await waiting;
        await route.fulfill({ json: { ...fixtureJob(mint, '15M', 'failed'), issue: 'provider_timeout' } });
      } else await route.continue();
    });
    await page.route('**/fixtures/analysis/tokens/**', async (route) => {
      const old = ++reads === 1;
      await route.fulfill({ json: { mint, window: '15M', chart: fixtureJob(mint, '15M').chart,
        metadata: { ...metadata(mint), priceUsd: old ? 1 : 2,
          priceObservedAt: new Date(Date.parse(reviewTime) - (old ? 360_000 : 5000)).toISOString() } } });
    });
    await page.goto(token('15M'));
    await expect(page.locator('.spot .quote')).toHaveText('$2');
    await expect(charts(page).getByRole('img', { name: 'Selected-pool price' })).toBeVisible();
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    try {
      await expect(page.getByRole('button', { name: 'Refreshing…' })).toBeDisabled();
      await expect(page.getByText('Refreshing · Previous snapshot')).toBeVisible();
      await expect(charts(page).getByRole('img', { name: 'Selected-pool price' })).toBeVisible();
    } finally {
      release();
    }
    await expect(page.getByText('The data provider timed out during this scan.')).toBeVisible();
    await expect(observed(page).locator('strong').nth(1)).not.toHaveText('—');
    await page.getByRole('button', { name: 'Retry scan' }).click();
    await expect(page.getByRole('button', { name: 'Refresh', exact: true })).toBeEnabled();
    expect(starts).toBe(3);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

test('shows sampled Whale flow, zero, and uncertainty in the existing row', async ({ page }) => {
  const final = fixtureJob(mint, '15M', 'complete');
  const wallet = final.result!.activity.byAbsoluteNet[0].wallet;
  const sampled = {
    status: 'partial' as const, activity: 'observed' as const, count: 8, capturedAt: final.cutoff, candidates: 20, excluded: 8, unresolved: 4,
    flow: { buyUsd: 500, sellUsd: 100, buyShare: .25, sellShare: .1 }, wallets: [{ wallet, experienced: true }],
  };
  final.enrichment = { ...final.enrichment!, whales: sampled };
  await page.route('**/fixtures/analysis?*', (route) => route.fulfill({ json: final }));
  const flow = panel(page, 'Wallet flow');
  const row = flow.locator('.flow-row').filter({ hasText: 'Whales' });
  await page.goto(token('15M'));
  await row.getByRole('group', { name: 'Whales' }).focus();
  await expect(row.locator('.flow-gross')).toContainText('Buy $500.00');
  await expect(row.locator('.flow-gross')).toContainText('Sell $100.00');
  await expect(flow.getByText('Partial holder coverage')).toHaveCount(0);
  await expect(flow.locator('.flow-foot')).toHaveCount(0);
  await flowEvidence(page).click();
  await expect(method(page).getByText(/Partial holder coverage .* At or before swap cutoff/)).toBeVisible();
  await expect(method(page).getByText(/^Classified volume · /)).toBeVisible();
  await expect(method(page).locator('li time')).toHaveAttribute('datetime', final.cutoff);
  await expect(panel(page, 'Top wallets').locator('.wallet-tag').first()).toHaveText('Whale');
  await expect(row.getByText('+$400')).toBeVisible();

  final.enrichment.whales = { ...sampled, activity: 'zero', flow: { buyUsd: 0, sellUsd: 0, buyShare: 0, sellShare: 0 } };
  await page.reload();
  await expect(row.locator('.flow-net')).toHaveText('$0');

  final.enrichment.whales.activity = 'incomplete';
  await page.reload();
  await flowEvidence(page).click();
  await expect(method(page).getByText('Whales · Flow unconfirmed in sampled swaps.')).toBeVisible();
  await expect(row).toHaveAttribute('data-state', 'unavailable');

  final.enrichment.whales = { status: 'unavailable' };
  await page.reload();
  await flowEvidence(page).click();
  await expect(method(page).getByText('Whales · Holder evidence unavailable.')).toBeVisible();
});

test('shows a first-visit sample after the cutoff without using it in a dominance headline', async ({ page }) => {
  const initial = fixtureJob(mint, '15M', 'initial-ready');
  const final = fixtureJob(mint, '15M', 'complete');
  const { buyUsd, sellUsd } = final.result!.totals;
  const capturedAt = new Date(Date.parse(final.cutoff) + 4000).toISOString();
  const whale = {
    status: 'partial' as const, activity: 'observed' as const, count: 12, capturedAt, timing: 'after_cutoff' as const,
    candidates: 20, excluded: 8, unresolved: 0, wallets: [],
    flow: { buyUsd: buyUsd * .8, sellUsd: sellUsd * .8, buyShare: .8, sellShare: .8 },
  };
  final.enrichment = { ...final.enrichment!, whales: whale, experienced: null, experiencedWallets: [],
    classified: { buyShare: .8, sellShare: .8 }, dominanceCoverage: { buyShare: 0, sellShare: 0 } };
  let released = false;
  await page.route('**/fixtures/analysis?*', (route) => route.fulfill(released ? { json: final }
    : { json: initial, status: 202, headers: { 'retry-after': '0' } }));
  await page.route('**/fixtures/analysis/jobs/*', (route) => route.fulfill({ json: final }));
  await page.goto(token('15M'));
  const flow = panel(page, 'Wallet flow');
  await expect(flow.getByText(/Partial holder coverage|After swap cutoff/)).toHaveCount(0);
  await flowEvidence(page).click();
  await expect(method(page).getByText(/After swap cutoff, so Whales cannot lead the headline/)).toBeVisible();
  await expect(method(page).locator('li time')).toHaveAttribute('datetime', capturedAt);
  await expect(page.getByRole('heading', { name: /^Whales (are feasting|hit the sell button)\.$/ })).toHaveCount(0);

  released = true;
  final.enrichment.whales = { ...whale, timing: 'at_or_before_cutoff', capturedAt: final.cutoff };
  await page.reload();
  await expect(page.getByRole('heading', { name: /^Whales (are feasting|hit the sell button)\.$/ })).toBeVisible();
  await expect(page.locator('.insight-detail')).toHaveText(/^Sampled Whale wallets accounted for \d+% of observed (buy|sell) volume\.$/);
});

test('explains closed empty windows and requires a click to look back further', async ({ page }) => {
  const scans: string[] = [];
  await page.route('**/fixtures/analysis?*', async (route) => {
    const window = new URL(route.request().url()).searchParams.get('window');
    scans.push(window!);
    if (window !== '5M') return route.continue();
    const job = fixtureJob(mint, '5M', 'partial');
    const result = structuredClone(job.result!);
    Object.assign(result.coverage, { observedTrades: 0, rawRows: 0, pages: 1, earliest: null, latest: null });
    result.totals = { buyUsd: 0, sellUsd: 0, netUsd: 0, buyTrades: 0, sellTrades: 0,
      uniqueBuyers: 0, uniqueSellers: 0, uniqueWallets: 0, measurableTrades: 0 };
    result.activity.byAbsoluteNet = [];
    result.insight = { kind: 'empty', text: 'No measurable swap volume was observed in this window.' };
    const quote = new Date(Date.parse(job.cutoff) - 3.5 * 3_600_000).toISOString();
    await route.fulfill({ json: { ...job, result, issue: 'chart_coverage_incomplete', enrichment: null,
      metadata: { ...metadata(mint), priceObservedAt: quote } } });
  });
  await page.route('**/fixtures/analysis/tokens/**', (route) => route.fulfill({ status: 404 }));
  await page.goto(token('5M'));
  await expect(page.getByRole('heading', { name: 'No indexed swaps in 5M.' })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: '0 indexed swaps' })).toBeAttached();
  await expect(page).toHaveURL(token('5M'));
  expect(scans).toEqual(['5M']);
  await page.getByRole('button', { name: 'Check 4H' }).click();
  await expect(page).toHaveURL(token('4H'));
  await expect(observed(page).locator('strong').nth(1)).not.toHaveText('—');
  await expect(page.getByRole('heading', { name: 'No indexed swaps in 5M.' })).toBeHidden();
  for (const window of ['15M', '1H', '24H']) {
    await windowGroup(page).getByRole('button', { name: window }).click();
    await expect(windowGroup(page).locator('[aria-pressed=true]')).toHaveText(window);
    await expect(page).toHaveURL(token(window));
  }
  expect(scans).toEqual(['5M', '4H', '15M', '1H', '24H']);
});

test('keeps a failed trade lookup distinct from a closed empty window', async ({ page }) => {
  await page.route('**/fixtures/analysis?*', (route) => route.fulfill({
    json: { ...fixtureJob(mint, '5M', 'failed'), issue: 'provider_timeout' },
  }));
  await page.goto(token('5M'));
  await expect(page.getByText('The data provider timed out during this scan.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry scan' })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Check / })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: /^No indexed swaps/ })).toHaveCount(0);
});

test('fits the BackPay-size reported move at tablet width in both themes', async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 900 });
  await page.route('**/fixtures/analysis?*', async (route) => {
    const job = fixtureJob(mint, '24H');
    await route.fulfill({ json: { ...job, price: null, chart: null,
      reportedMovement: { changePercent: 3230.03, observedAt: job.cutoff, pool: job.price!.pool } } });
  });
  await page.goto(token('24H'));
  await expect(page.locator('.moveblock strong')).toHaveText('+3230.0%');
  const horizontalOverflow = () => page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  expect(await horizontalOverflow()).toBe(false);
  await page.getByRole('button', { name: 'Switch to dark theme' }).click();
  expect(await horizontalOverflow()).toBe(false);
});


test('clears measured data immediately on timeframe change and labels an expired response', async ({ page }) => {
  const old = fixtureJob(mint, '15M');
  const next = { ...fixtureJob(mint, '5M'), freshUntil: reviewTime };
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/fixtures/analysis?*', async (route) => {
    const window = new URL(route.request().url()).searchParams.get('window');
    if (window === '15M') return route.fulfill({ json: old });
    await gate;
    return route.fulfill({ json: next });
  });
  await page.goto(token('15M'));
  await expect(observed(page).locator('strong')).toHaveCount(2);
  await windowGroup(page).getByRole('button', { name: '5M', exact: true }).click();
  try {
    await expect(page).toHaveURL(token('5M'));
    await expect(observed(page).locator('strong')).toHaveCount(0);
    await expect(charts(page).getByRole('img')).toHaveCount(0);
    await expect(panel(page, 'Top wallets').getByRole('link')).toHaveCount(0);
    await expect(page.getByText('Previous snapshot')).toHaveCount(0);
  } finally {
    release();
  }
  await expect(page.getByText('Stale snapshot', { exact: true })).toBeVisible();
  await expect(observed(page).locator('strong')).toHaveCount(2);
});

test('TASK-045: shows token-wide 24H volume in the header and labels the $10 wallet-flow floor', async ({ page }) => {
  await page.goto(token('15M'));
  const volume = page.locator('.token-head .volume');
  await expect(volume).toHaveText('$1.25M');
  await expect(volume).toHaveAttribute('title', /^All pools · CoinGecko token 24H volume/);
  await expect(page.locator('.token-head')).toContainText('24H Volume');
  await expect(page.getByText(/^Pool vol\./)).toHaveCount(0);
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Methodology' }).click();
  await expect(page.getByRole('dialog').getByText(/Wallet flow counts swaps of \$10 or more/)).toBeVisible();
});

test('initial loading uses stable regions and respects reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.route('**/fixtures/analysis?*', () => {});
  await page.route('**/fixtures/analysis/tokens/**', () => {});
  await page.goto(token('15M'));
  await expect(observed(page).locator('.skeleton')).toHaveCount(4);
  await expect(page.locator('.token-head .skeleton')).toHaveCount(7);
  await expect(charts(page).locator('.skeleton-chart')).toHaveCount(2);
  await expect(page.locator('.skeleton-headline')).toHaveCSS('animation-name', 'none');
  await expect(page.getByRole('status').filter({ hasText: 'Loading token analysis.' })).toBeAttached();
  await expect(page.locator('.flow-content .value, .wallet-list .value, .summary-metrics strong')).toHaveCount(0);
});

test('links both group controls and keeps candles and the snapshot USD scale fixed', async ({ page }) => {
  const analysisRequests: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/fixtures/analysis')) analysisRequests.push(request.url());
  });
  await page.goto(timelineToken('24H'));
  const flow = panel(page, 'Wallet flow');
  const chart = charts(page);
  const plot = chart.getByRole('img', { name: 'Selected-pool price' });
  await expect(bucketGroup(page).getByRole('button')).toHaveCount(24);
  const candles = () => plot.evaluate((element) => Array.from(element.querySelectorAll('.price-line, .price-point')).map((entry) => entry.outerHTML));
  const initialCandles = await candles();
  const axis = chart.locator('.flow-plotline .timeline-scale .scale-tick');
  const initialAxis = await axis.allTextContents();
  const firstRequests = [...analysisRequests];
  const signedAmounts = await flow.locator('.flow-row:not(.flow-row-waiting) .flow-net').evaluateAll((elements) =>
    elements.map((element) => Number(element.textContent.replace(/[^0-9.−-]/g, '').replace('−', '-'))
      * (element.textContent.endsWith('K') ? 1000 : 1)));
  expect(signedAmounts).toEqual([...signedAmounts].sort((a, b) => b - a));
  await expect(flow.locator('.flow-track .up').first()).toBeVisible();
  await expect(flow.locator('.flow-track .down').first()).toBeVisible();

  await flow.getByRole('button', { name: /^Whales/ }).click();
  await expect(chart.getByRole('button', { name: 'Whales', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(flow.locator('.flow-row:has([aria-pressed=true]) .flow-gross')).toBeVisible();
  await expect(chart.getByText('Whales flow · USD', { exact: true })).toBeVisible();
  expect(await candles()).toEqual(initialCandles);
  await expect(axis).toHaveText(initialAxis);
  await bucketGroup(page).getByRole('button').first().focus();
  await page.keyboard.press('ArrowRight');
  await expect(bucketGroup(page).getByRole('button').nth(1)).toBeFocused();
  await expect(chart.locator('.chart-tooltip')).toContainText(/UTC.*Buy.*Sell.*Net/);
  await expect(plot.locator('.linked-bin')).toHaveCount(1);
  const organic = chart.getByRole('button', { name: 'Organic', exact: true });
  await organic.focus();
  await page.keyboard.press('Space');
  await expect(flow.getByRole('button', { name: /^Organic/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(chart.getByText('Organic flow · USD', { exact: true })).toBeVisible();
  await expect(axis).toHaveText(initialAxis);
  expect(analysisRequests).toEqual(firstRequests);
  await chart.getByRole('button', { name: 'All wallets', exact: true }).click();
  await expect(flow.locator('.flow-group[aria-pressed=true]')).toHaveCount(0);
});

test('replays five compatible slices at one cutoff with one request per explicit timeframe', async ({ page }) => {
  const starts: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().includes('/fixtures/analysis?')) {
      starts.push(new URL(request.url()).searchParams.get('window')!);
    }
  });
  await page.goto(timelineToken('24H'));
  await expect(page.locator('.scan-cutoff')).toHaveAttribute('datetime', reviewTime);
  for (const [window, count] of [['24H', 24], ['5M', 10], ['15M', 15], ['1H', 12], ['4H', 16]] as const) {
    if (window !== '24H') await windowGroup(page).getByRole('button', { name: window, exact: true }).click();
    await expect(page).toHaveURL(timelineToken(window));
    await expect(bucketGroup(page).getByRole('button')).toHaveCount(count);
    await expect(page.locator('.scan-cutoff')).toHaveAttribute('datetime', reviewTime);
  }
  expect(starts).toEqual(['24H', '5M', '15M', '1H', '4H']);
});

test('shows overall timeline during enrichment and reveals cohort filters only at terminal', async ({ page }) => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/fixtures/analysis?*', (route) => route.fulfill({
    json: timelineFixtureJob(timelineMint, '15M', 'initial-ready'), status: 202, headers: { 'Retry-After': '0' },
  }));
  await page.route('**/fixtures/analysis/jobs/*', async (route) => {
    await gate;
    await route.fulfill({ json: timelineFixtureJob(timelineMint, '15M') });
  });
  const filters = page.getByRole('group', { name: 'Wallet flow filter' });
  const flow = panel(page, 'Wallet flow');
  await page.goto(timelineToken('15M'));
  try {
    await expect(bucketGroup(page).getByRole('button')).toHaveCount(15);
    // All five tabs stay visible; only All wallets is selectable while groups are scanned.
    await expect(filters.getByRole('button')).toHaveCount(7);
    await expect(filters.locator('button:not([aria-disabled])')).toHaveText([/^All wallets/]);
    await expect(filters.locator('.status-mark[data-state=pending]')).toHaveCount(6);
    await expect(flow.locator('.flow-row-waiting[data-state=pending]')).toHaveCount(6);
    var tabs = await filters.getByRole('button').evaluateAll((list) => list.map((item) => item.getBoundingClientRect().toJSON()));
  } finally { release(); }
  await expect(filters.locator('button:not([aria-disabled])')).toHaveText([/^All wallets/, /^Organic/, /^Volume Makers/, /^Whales/, /^Early Buyers/, /^Others/]);
  await expect(filters.locator('button[aria-disabled]')).toHaveText([/^Fresh/]);
  await expect(filters.locator('.status-mark[data-state=pending]')).toHaveCount(0);
  // No tab layout shift between the pending and terminal states.
  expect(await filters.getByRole('button').evaluateAll((list) => list.map((item) => item.getBoundingClientRect().toJSON()))).toEqual(tabs!);
});

test('marks truncated buckets as missing and keeps verified zero inspectable by touch', async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, viewport: { width: 390, height: 840 }, hasTouch: true, isMobile: true });
  try {
    const page = await context.newPage();
    await page.clock.setFixedTime(new Date(reviewTime));
    await page.goto(timelineToken('24H', truncatedMint));
    const chart = charts(page);
    await expect(chart.locator('.missing-bin')).toHaveCount(23);
    await expect(chart.getByRole('button', { name: /^Partial price coverage · 32\/288 candles/ })).toBeVisible();
    await bucketGroup(page).getByRole('button', { name: /coverage unavailable/ }).first().tap();
    await expect(chart.locator('.chart-tooltip')).toContainText('Coverage unavailable');
    await expect(chart.locator('.chart-tooltip')).not.toContainText('Buy $0');
    await page.goto(timelineToken('15M'));
    await chart.getByRole('button', { name: 'Whales', exact: true }).tap();
    await bucketGroup(page).getByRole('button', { name: /net \$0$/ }).first().tap();
    await expect(chart.locator('.chart-tooltip')).toContainText('Buy $0.00');
    await expect(chart.locator('.chart-tooltip')).toContainText('Sell $0.00');
    await expect(chart.locator('.chart-tooltip')).not.toContainText('Coverage unavailable');
    const before = await chart.locator('.chart-tooltip time').getAttribute('datetime');
    await chart.getByRole('button', { name: 'Next bucket' }).tap();
    await expect(chart.locator('.chart-tooltip time')).not.toHaveAttribute('datetime', before!);
  } finally { await context.close(); }
});

test('validates the nav search, makes no analysis calls while typing, and opens another token directly', async ({ page }) => {
  const contextRequests: string[] = [];
  const analysisRequests: string[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'POST') return;
    const path = new URL(request.url());
    if (path.pathname === '/fixtures/analysis/context') contextRequests.push(path.searchParams.get('mint')!);
    if (path.pathname === '/fixtures/analysis') analysisRequests.push(path.searchParams.get('mint')!);
  });
  await page.goto(token('4H'));
  await expect(page.locator('.wallet-row a')).toHaveCount(5);
  const search = page.getByRole('search');
  const address = search.getByRole('textbox', { name: 'Solana token address' });
  await expect(search).toHaveCount(1);
  await address.fill('bad address');
  await search.getByRole('button', { name: 'Scan' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Enter a valid Solana token address.' })).toBeVisible();
  await expect(page).toHaveURL(token('4H'));
  await address.fill(' ' + timelineMint + ' ');
  expect(contextRequests).toEqual([]);
  expect(analysisRequests).toEqual([mint]);
  await address.press('Enter');
  await expect(page).toHaveURL(timelineToken('24H'));
  await expect(page.getByRole('heading', { name: /Timeline fixture/ })).toBeVisible();
  await expect(bucketGroup(page).getByRole('button')).toHaveCount(24);
  expect(contextRequests).toEqual([timelineMint]);
  expect(analysisRequests).toEqual([mint, timelineMint]);
  await page.getByRole('link', { name: 'WTFscan home' }).click();
  await expect(page.getByRole('search')).toHaveCount(1);
  await expect(page.locator('.hero').getByRole('search')).toBeVisible();
});

test('draws a neutral closing-price line in separate segments across missing candles', async ({ page }) => {
  const job = fixtureJob(mint, '15M');
  const chart = { ...job.chart!, coverage: 'partial', changePercent: null,
    candles: job.chart!.candles.filter((_, index) => [0, 1, 4, 5, 9].includes(index)) };
  await page.route('**/fixtures/analysis?*', (route) => route.fulfill({ json: { ...job, chart, price: chart } }));
  await page.goto(token('15M'));
  await expect(charts(page).locator('.price-series.neutral .price-line')).toHaveCount(2);
  await expect(charts(page).locator('.price-series.neutral .price-point')).toHaveCount(1);
  await expect(charts(page).getByRole('button', { name: /^Partial price coverage · 5\/15 candles/ })).toBeVisible();
  await expect(charts(page).locator('.chart-tooltip')).toBeEmpty();
});

test('places the search on a second row on mobile and preserves one search on the homepage', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(token('15M'));
  const nav = page.locator('.header .shell');
  const brand = await nav.locator('.brand').boundingBox();
  const search = await nav.getByRole('search').boundingBox();
  expect(search!.y).toBeGreaterThanOrEqual(brand!.y + brand!.height);
  expect(search!.width).toBeCloseTo(358, 0);
  expect(search!.height).toBe(42);
  await page.getByRole('link', { name: 'WTFscan home' }).click();
  await expect(page.getByRole('search')).toHaveCount(1);
  await expect(page.locator('.hero').getByRole('search')).toBeVisible();
});


test('shares the crosshair between lanes and collapses unavailable charts', async ({ page }) => {
  await page.goto(timelineToken('15M'));
  const chart = charts(page);
  const price = chart.locator('.timeline-price');
  await expect(price.getByRole('img')).toBeVisible();
  const bounds = (await price.boundingBox())!;
  await price.hover({ position: { x: bounds.width * .4, y: bounds.height * .3 } });
  await expect(chart.locator('.linked-cursor')).toHaveCount(2);
  const cursors = await chart.locator('.linked-cursor').evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().left));
  expect(cursors[0]).toBeCloseTo(cursors[1], 2);
  await expect(chart.locator('.chart-tooltip')).toContainText(/UTC.*Buy.*Sell.*Net/);

  await page.route('**/fixtures/analysis?*', (route) => {
    const { timeline: _timeline, ...job } = timelineFixtureJob(timelineMint, '15M');
    return route.fulfill({ json: { ...job, chart: null, price: null } });
  });
  await page.reload();
  await expect(chart.getByText('Price candles unavailable.')).toBeVisible();
  await expect(chart.getByText('Wallet flow timeline unavailable.')).toBeVisible();
  expect((await chart.boundingBox())!.height).toBeLessThan(225);
});
