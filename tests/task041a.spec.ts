import { expect, test, type Page } from '@playwright/test';
import { events, fixtureJob, metadata, mint } from './fixtures.ts';

// TASK-041A: saved snapshots open in the standard analysis layout, read-only and stable across reloads.
const snapshotId = '6f1c2a90-4b7e-4d61-9a1f-2f4c8e9b0d11';
const discoveryId = '0d8e3b52-7c4a-4f19-b6e2-91a3c5d7e8f0';
const pain = '9W3UPop1zGVHenD9nxgaGBHYbAnY896dJjhe8ugohvPE';
const saved = { ...fixtureJob(mint, '15M'), id: snapshotId, metadata: metadata(mint),
  snapshot: { id: snapshotId, version: 1, source: 'analysis', savedAt: '2026-12-11T13:09:00.000Z', expiresAt: '2026-12-18T13:09:00.000Z', eventId: null } };
const recentRow = { token: { mint, name: 'Fixture', symbol: 'FIX', imageUrl: null, valuation: null }, window: '15M',
  analyzedAt: '2026-12-11T13:08:43.512345+00:00', changePercent: 4.2, observedVolumeUsd: 1000, summary: null, snapshotId };
const painEvent = { ...events[0], id: 719, direction: 'pumping', window: '5M', timestamp: '2026-12-11T11:04:00.000Z',
  token: { mint: pain, name: 'apeinpain', symbol: 'PAIN', imageUrl: null, valuation: { usd: 130632.0917, kind: 'fdv' } },
  price: { changePercent: 77.89948061 }, observedVolumeUsd: 86552.08, liquidityUsd: 14962.6628,
  analysis: { status: 'partial', coverage: 'partial', insight: 'Observed buying is spread across 237 wallets. Trade coverage is partial.',
    freshUntil: null, observedTrades: 600 } };
const discovery = { ...fixtureJob(pain, '5M'), id: discoveryId, mint: pain, enrichment: null, issue: 'wallet_groups_not_classified',
  state: 'partial', metadata: { ...metadata(pain), name: 'apeinpain', symbol: 'PAIN' },
  snapshot: { id: discoveryId, version: 1, source: 'discovery', savedAt: '2026-12-11T11:05:08.000Z', expiresAt: '2026-12-18T11:05:08.000Z', eventId: 719 } };

const holderResult = (token: string, stale = false) => ({
  status: 'ready', mint: token, capturedAt: '2026-12-13T09:20:00.000Z', stale,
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

async function scenario(page: Page, options: { eventSnapshot?: string | null; savedStatus?: number } = {}) {
  const traffic: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname.includes('/fixtures/')) traffic.push(request.method() + ' ' + url.pathname + url.search);
  });
  await page.route('**/fixtures/feed/recent?*', (route) => route.fulfill({ json: { analyses: [recentRow], nextCursor: null } }));
  await page.route('**/fixtures/feed?*', (route) => route.fulfill({ json: { events: [painEvent], nextCursor: null } }));
  await page.route('**/fixtures/holder-intelligence?*', (route) => {
    const token = new URL(route.request().url()).searchParams.get('mint');
    return route.fulfill({ json: token === mint ? holderResult(token) : { status: 'unavailable' } });
  });
  const eventSnapshot = options.eventSnapshot === undefined ? discoveryId : options.eventSnapshot;
  await page.route('**/fixtures/feed/snapshot?*', (route) => route.fulfill({ json: { kind: 'event', publishedAt: '2026-12-11T11:05:08.000Z',
    drained: false, snapshotId: eventSnapshot, event: { ...painEvent, snapshotId: eventSnapshot } } }));
  await page.route('**/fixtures/analysis/snapshots/*', (route) => {
    const id = new URL(route.request().url()).pathname.split('/').at(-1);
    const body = id === snapshotId ? saved : id === discoveryId ? discovery : null;
    return options.savedStatus || !body ? route.fulfill({ status: options.savedStatus ?? 404, json: { error: 'snapshot_unavailable' } })
      : route.fulfill({ json: body });
  });
  return traffic;
}
const flowRequests = (traffic: string[]) => traffic.filter((line) => line.startsWith('POST /fixtures/analysis')
  || line.includes('/tokens/') || line.includes('/context'));
const holderStarts = (traffic: string[]) => traffic.filter((line) => line.startsWith('POST /fixtures/holder-intelligence'));

test('Latest Scans opens the full saved analysis: identical after reload, in a new tab and in Share', async ({ page, browser, baseURL }) => {
  const traffic = await scenario(page);
  await page.goto('/');
  const row = page.getByRole('region', { name: 'Latest Scans' }).locator('a.scan-row');
  await expect(row).toHaveAttribute('href', '/token/' + mint + '?window=15M&snapshot=' + snapshotId);
  await row.click();
  await expect(page.locator('.saved-label')).toContainText('Saved snapshot · ' + saved.cutoff.slice(0, 10));
  await expect(page.locator('.insight')).toContainText('What happened?');
  for (const name of ['Price & flow', 'Wallet flow', 'Top wallets']) {
    await expect(page.getByRole('region', { name, exact: true })).toBeVisible();
  }
  await expect(page.getByRole('button', { name: 'Scan live' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Refresh' })).toHaveCount(0);
  const holder = page.getByRole('region', { name: 'Holder Intelligence (Top 30)' });
  await expect(holder.locator('.holder-metric')).toHaveCount(6);
  await expect(holder.getByRole('table')).toBeVisible();
  await expect(holder).toContainText('Holder snapshot');
  await expect(holder.locator('time')).toHaveAttribute('datetime', holderResult(mint).capturedAt);
  expect(traffic.filter((line) => line.includes('/holder-intelligence'))).toEqual(['GET /fixtures/holder-intelligence?mint=' + mint]);
  const grid = page.locator('.analysis-grid');
  await expect(grid.locator('.flow-row').first()).toBeVisible();
  const first = await grid.innerText();
  const insight = await page.locator('.insight').innerText();
  expect(flowRequests(traffic)).toEqual([]);

  await page.reload();
  await expect(grid.locator('.flow-row').first()).toBeVisible();
  expect(await grid.innerText()).toBe(first);
  expect(await page.locator('.insight').innerText()).toBe(insight);
  await expect(holder.getByRole('table')).toBeVisible();
  const fresh = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 }, colorScheme: 'dark' });
  const tab = await fresh.newPage();
  const freshTraffic = await scenario(tab);
  await tab.goto('/token/' + mint + '?window=15M&snapshot=' + snapshotId);
  await expect(tab.locator('.analysis-grid .flow-row').first()).toBeVisible();
  expect(await tab.locator('.analysis-grid').innerText()).toBe(first);
  await expect(tab.getByRole('region', { name: 'Holder Intelligence (Top 30)' }).getByRole('table')).toBeVisible();
  expect(freshTraffic.filter((line) => line.includes('/holder-intelligence'))).toEqual(['GET /fixtures/holder-intelligence?mint=' + mint]);
  await fresh.close();

  await page.getByRole('button', { name: 'Share analysis' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('img', { name: /share card preview/ })).toBeVisible();
  await expect(dialog.getByLabel('Saved snapshot link')).toHaveValue(new URL(page.url()).origin + '/token/' + mint + '?window=15M&snapshot=' + snapshotId);
  await expect(dialog).toContainText('without starting a scan');
  expect(flowRequests(traffic)).toEqual([]);
});

test('changing timeframe or Scan live is an explicit live transition', async ({ page }) => {
  const traffic = await scenario(page);
  await page.goto('/token/' + mint + '?window=15M&snapshot=' + snapshotId);
  await expect(page.locator('.saved-label')).toBeVisible();
  await page.getByRole('group', { name: /Analysis window/ }).getByRole('button', { name: '1H' }).click();
  await expect(page).toHaveURL('/token/' + mint + '?window=1H&from-snapshot=' + snapshotId);
  await expect(page.getByRole('note')).toContainText('Live scan from now.');
  await expect.poll(() => traffic.filter((line) => line.startsWith('POST /fixtures/analysis?'))).toHaveLength(1);
  await page.getByRole('button', { name: 'View snapshot' }).click();
  await expect(page.locator('.saved-label')).toBeVisible();
  await page.getByRole('button', { name: 'Scan live' }).click();
  await expect(page).toHaveURL('/token/' + mint + '?window=15M&from-snapshot=' + snapshotId);
});

test('Trending opens the standard layout with scanner evidence and honest wallet-group state', async ({ page }) => {
  const traffic = await scenario(page);
  await page.goto('/');
  await page.getByRole('region', { name: 'Trending', exact: true }).locator('a.scan-row').click();
  await expect(page).toHaveURL('/token/' + pain + '?window=5M&event=719');
  await expect(page.locator('.saved-label')).toContainText('Saved snapshot · ' + discovery.cutoff.slice(0, 10));
  await expect(page.getByRole('region', { name: 'Price & flow' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Wallet flow' })).toContainText('Wallet groups were not classified for this Trending event.');
  await expect(page.locator('.insight')).toContainText('Wallet groups were not classified');
  expect(flowRequests(traffic)).toEqual([]);
});

test('missing or expired evidence uses the standard layout with explicit unavailable states', async ({ page }) => {
  const traffic = await scenario(page, { eventSnapshot: null });
  await page.goto('/token/' + pain + '?window=5M&event=719');
  await expect(page.getByRole('heading', { name: 'The apes showed up.' })).toBeVisible();
  await expect(page.locator('.insight')).toContainText('were not retained');
  await expect(page.locator('.summary-metrics')).toContainText('+77.9%');
  await expect(page.getByRole('region', { name: 'Wallet flow' })).toContainText('Wallet flow was not retained for this snapshot.');
  await expect(page.locator('.analysis-grid canvas, .analysis-grid svg.price-line')).toHaveCount(0);
  await page.goto('/token/' + mint + '?window=15M&snapshot=11111111-2222-4333-8444-555555555555');
  await expect(page.getByRole('heading', { name: 'This snapshot is no longer retained.' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Scan live' })).toBeVisible();
  expect(flowRequests(traffic)).toEqual([]);
});

test('direct CA search remains a live analysis', async ({ page }) => {
  const traffic = await scenario(page);
  await page.goto('/');
  await page.getByRole('textbox', { name: 'Solana token address' }).fill(mint);
  await page.getByRole('button', { name: 'Scan' }).click();
  await expect.poll(() => traffic.some((line) => line.startsWith('POST /fixtures/analysis'))).toBe(true);
  await expect(page).not.toHaveURL(/snapshot=|event=|scan=/);
  await expect(page.locator('.saved-label')).toHaveCount(0);
});

test('Latest Scans starts Holder on a miss and stale results refresh only on request', async ({ page }) => {
  const traffic = await scenario(page);
  let found = false;
  let stale = false;
  await page.route('**/fixtures/holder-intelligence?*', (route) => {
    const token = new URL(route.request().url()).searchParams.get('mint')!;
    if (token !== mint) return route.fulfill({ json: { status: 'unavailable' } });
    if (route.request().method() === 'POST') {
      found = true;
      stale = false;
    }
    return route.fulfill({ json: found ? holderResult(token, stale) : { status: 'unavailable' } });
  });
  await page.goto('/');
  await page.getByRole('region', { name: 'Latest Scans' }).locator('.scan-row').first().click();
  const holder = page.getByRole('region', { name: /^Holder Intelligence/ });
  await expect(holder.getByRole('table')).toBeVisible();
  const flow = await page.locator('.analysis-grid').innerText();
  expect(holderStarts(traffic)).toHaveLength(1);
  await page.getByRole('link', { name: /Holder Intelligence/ }).click();
  expect(holderStarts(traffic)).toHaveLength(1);

  stale = true;
  await page.reload();
  await expect(holder).toContainText('Stale');
  await expect(holder.getByRole('table')).toBeVisible();
  expect(holderStarts(traffic)).toHaveLength(1);
  await holder.getByRole('button', { name: 'Refresh Holder Intelligence' }).click();
  await expect(holder).not.toContainText('Stale');
  expect(holderStarts(traffic)).toHaveLength(2);
  expect(await page.locator('.analysis-grid').innerText()).toBe(flow);
  expect(flowRequests(traffic)).toEqual([]);

  await page.goto('/token/' + pain + '?window=5M&snapshot=' + discoveryId);
  await expect(holder.getByRole('button', { name: 'Load Holder Intelligence' })).toBeVisible();
  await expect(holder.getByRole('table')).toHaveCount(0);
  expect(holderStarts(traffic)).toHaveLength(3);
});

test('Trending joins a concurrent Holder job and a hard reload polls to completion', async ({ page, browser, baseURL }) => {
  const firstTraffic = await scenario(page);
  const other = await browser.newContext({ baseURL });
  try {
    const tab = await other.newPage();
    const secondTraffic = await scenario(tab);
    let state = 'missing';
    let jobs = 0;
    let misses = 0;
    let releaseMisses!: () => void;
    const missGate = new Promise<void>((resolve) => { releaseMisses = resolve; });
    for (const client of [page, tab]) {
      await client.route('**/fixtures/holder-intelligence?*', async (route) => {
        if (route.request().method() === 'POST') {
          if (state === 'missing') {
            jobs++;
            state = 'running';
          }
          return route.fulfill({ status: 202, json: { status: 'loading' } });
        }
        if (state === 'missing') {
          if (++misses === 2) releaseMisses();
          await missGate;
          return route.fulfill({ json: { status: 'unavailable' } });
        }
        return route.fulfill({ json: state === 'running' ? { status: 'loading' } : holderResult(pain) });
      });
    }
    await page.goto('/');
    const eventPath = '/token/' + pain + '?window=5M&event=719';
    await Promise.all([page.getByRole('region', { name: 'Trending', exact: true }).locator('.scan-row').click(), tab.goto(eventPath)]);
    await expect.poll(() => holderStarts([...firstTraffic, ...secondTraffic]).length).toBe(2);
    expect(jobs).toBe(1);
    await tab.reload();
    await expect(tab.getByText('Collecting holder data…')).toBeVisible();
    const flow = await tab.locator('.analysis-grid').innerText();
    state = 'ready';
    for (const client of [page, tab]) {
      await expect(client.getByRole('region', { name: 'Holder Intelligence (Top 30)' }).getByRole('table')).toBeVisible();
    }
    expect(await tab.locator('.analysis-grid').innerText()).toBe(flow);
    expect(holderStarts([...firstTraffic, ...secondTraffic])).toHaveLength(2);
    expect(flowRequests([...firstTraffic, ...secondTraffic])).toEqual([]);
  } finally {
    await other.close();
  }
});

test('a Trending cache miss with exhausted Holder budget stops after one start attempt', async ({ page }) => {
  const traffic = await scenario(page);
  await page.goto('/token/' + pain + '?window=5M&event=719');
  const holder = page.getByRole('region', { name: 'Holder Intelligence', exact: true });
  await expect(holder.getByRole('button', { name: 'Load Holder Intelligence' })).toBeVisible();
  await page.getByRole('link', { name: /Holder Intelligence/ }).click();
  await expect(holder.getByText('Unavailable', { exact: true })).toHaveCount(6);
  expect(holderStarts(traffic)).toHaveLength(1);
  expect(flowRequests(traffic)).toEqual([]);
});
