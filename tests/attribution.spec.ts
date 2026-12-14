import { expect, test, type Locator } from '@playwright/test';
import { timelineMint } from './fixtures.ts';
import type { HolderResponse } from '../supabase/functions/holder-intelligence/metrics.ts';

const holder: HolderResponse = {
  status: 'ready', mint: timelineMint, capturedAt: '2026-12-13T09:20:00Z',
  count: 1, candidates: 1, excluded: 0, unresolved: 0, authorities: 1, rankThrough: 1,
  behavior: { organic: 0, organicShare: 0, volumeMakers: 0, others: 0, insufficient: 1 },
  concentration: { share: 0.05, denominator: 'total' },
  entry: null, conviction: null, portfolioMethodology: 2, portfolio: null, pnl: null,
  allocation: { evaluated: 1, complete: 1, priced: 1, usd: 1500, oldestAt: '2026-12-13T09:00:00Z',
    assets: [{ mint: 'native:sol', symbol: 'SOL', image: null, usd: 1500, holders: 1, share: 1 }] },
};

async function checkCredit(section: Locator) {
  const credit = section.getByRole('link', { name: 'Powered by CoinGecko API', exact: true });
  await expect(credit).toBeVisible();
  await expect(credit).toHaveAttribute('href', 'https://www.coingecko.com/en/api/');
  await credit.click({ trial: true });
}

for (const colorScheme of ['light', 'dark'] as const) {
  for (const width of [320, 1440]) {
    test.describe(colorScheme + ' ' + width + 'px attribution', () => {
      test.use({ colorScheme, viewport: { width, height: 900 }, isMobile: width === 320, reducedMotion: 'reduce' });

      test('places clickable credits by Discovery, token data, chart and both share previews', async ({ page }) => {
        await page.route('**/fixtures/holder-intelligence?*', (route) => route.fulfill({ json: holder }));
        await page.goto('/');
        await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
        await checkCredit(page.getByRole('region', { name: 'Latest Scans' }));
        await checkCredit(page.getByRole('region', { name: 'Trending' }));
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);

        await page.goto('/token/' + timelineMint + '?window=15M');
        await checkCredit(page.locator('#flow-intelligence .flow-credit'));
        await checkCredit(page.getByRole('region', { name: 'Price & flow' }));
        const holderSection = page.getByRole('region', { name: /^Holder Intelligence/ });
        await checkCredit(holderSection);
        await expect(holderSection.getByText(/Solana evidence via Helius/)).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);

        await holderSection.getByRole('button', { name: 'Share Holder Intelligence' }).click();
        const dialog = page.getByRole('dialog', { name: 'Share analysis' });
        await expect(dialog.getByRole('img', { name: 'WTFscan Holder Intelligence share card preview' })).toBeVisible();
        await checkCredit(dialog);
        await expect(dialog.getByText(/Solana evidence via Helius/)).toBeVisible();
        await dialog.getByRole('button', { name: 'Flow Intelligence' }).click();
        await expect(dialog.getByRole('img', { name: 'WTFscan Flow Intelligence share card preview' })).toBeVisible();
        await checkCredit(dialog);
        expect(await dialog.evaluate((element) => element.scrollWidth)).toBe(await dialog.evaluate((element) => element.clientWidth));
      });
    });
  }
}
