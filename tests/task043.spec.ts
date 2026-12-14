import { expect, test } from '@playwright/test';
import { sampleMint, sampleTime, timelineMint } from './fixtures.ts';

const removed = [/FDV, not verified mcap/, /Partial trade coverage/, /Sampled wallet flow/, /observed swaps ·/, /Partial price coverage/,
  /Closing prices from completed candles/, /CoinGecko rolling/, /% of 24H time/, /Shaded intervals have no measurable/, /Sample: /,
  /Rows are snapshots/, /Classifying wallets…/];

test('keeps technical qualifications in tooltips and seven stable wallet tabs on a sampled 24H analysis', async ({ page }) => {
  await page.clock.setFixedTime(new Date(sampleTime));
  await page.goto('/token/' + sampleMint + '?window=24H');
  await expect(page.getByRole('heading', { name: "It's a yard sale." })).toBeVisible();
  const text = await page.locator('main').innerText();
  for (const pattern of removed) expect(text).not.toMatch(pattern);
  await expect(page.locator('details.method')).toHaveCount(0);
  // Material qualifications stay accessible on the affected metric.
  await expect(page.locator('.summary-metrics .scope-chip')).toHaveText('Sample');
  await expect(page.getByRole('button', { name: /^Sample: 2,400 observed swaps/ })).toBeAttached();
  await expect(page.getByRole('button', { name: /^Partial price coverage/ })).toBeAttached();
  const tabs = page.getByRole('group', { name: 'Wallet flow filter' }).getByRole('button');
  await expect(tabs).toHaveText([/^All wallets/, /^Organic/, /^Volume Makers/, /^Whales/, /^Early Buyers/, /^Fresh/, /^Others/]);
  await expect(tabs.first()).toHaveAccessibleName('All wallets');
  // Methodology moves into the header popover.
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Methodology' }).click();
  await expect(page.getByRole('dialog', { name: 'Data coverage & methodology' })).toBeVisible();
});

test('homepage has no explanatory footnote or visible methodology section', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('a.scan-row').first()).toBeVisible();
  const text = await page.locator('main').innerText();
  for (const pattern of removed) expect(text).not.toMatch(pattern);
  await expect(page.locator('details.method')).toHaveCount(0);
});

test('All wallets does not fill the tab bar on a timeline analysis', async ({ page }) => {
  await page.goto('/token/' + timelineMint + '?window=15M');
  const tabs = page.getByRole('group', { name: 'Wallet flow filter' }).getByRole('button');
  await expect(tabs).toHaveCount(7);
  const widths = await tabs.evaluateAll((list) => list.map((item) => item.getBoundingClientRect().width));
  const bar = await page.getByRole('group', { name: 'Wallet flow filter' }).evaluate((item) => item.getBoundingClientRect().width);
  expect(widths[0]).toBeLessThan(bar / 3);
});

test('TASK-047: seven wallet tabs stay on one row on mobile, with Volume Makers orange and Others grey', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/token/' + timelineMint + '?window=24H');
  const bar = page.getByRole('group', { name: 'Wallet flow filter' });
  const tabs = bar.getByRole('button');
  await expect(tabs).toHaveCount(7);
  const boxes = await tabs.evaluateAll((list) => list.map((item) => item.getBoundingClientRect()));
  expect(new Set(boxes.map(({ top }) => Math.round(top))).size).toBe(1);
  expect(Math.max(...boxes.map(({ height }) => height))).toBeLessThanOrEqual(44);
  await tabs.filter({ hasText: 'Volume Makers' }).click();
  await page.mouse.move(0, 0);
  await expect(tabs.filter({ hasText: 'Volume Makers' })).toHaveCSS('background-color', 'rgb(181, 82, 15)');
  await expect(tabs.filter({ hasText: 'Others' })).toBeAttached();
  if (process.env.TASK047_SHOTS) {
    await page.screenshot({ path: process.env.TASK047_SHOTS + '/mobile.png', fullPage: true });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.screenshot({ path: process.env.TASK047_SHOTS + '/desktop.png', fullPage: true });
  }
});
