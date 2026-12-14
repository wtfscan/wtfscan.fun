import { expect, test, type Page } from '@playwright/test';
import { timelineMint } from './fixtures.ts';

const token = (mint: string, window: string) => '/token/' + mint + '?window=' + window;
const chart = (page: Page) => page.getByRole('region', { name: 'Price & flow' });
const buckets = (page: Page) => chart(page).getByRole('group', { name: 'Inspect wallet flow buckets' }).getByRole('button');

for (const [width, height] of [[1280, 720], [1440, 800]]) {
  test(`keeps search centered and aligns both chart panes at ${width}×${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto(token(timelineMint, '15M'));
    await expect(buckets(page)).toHaveCount(15);
    for (const theme of ['light', 'dark']) {
      if (theme === 'dark') await page.getByRole('button', { name: 'Switch to dark theme' }).click();
      const search = (await page.getByRole('search').boundingBox())!;
      expect(search).toMatchObject({ width: 480, height: 42 });
      expect(search.x + search.width / 2).toBe(width / 2);
      const header = (await page.locator('.header .shell').boundingBox())!;
      const main = (await page.locator('main.shell').boundingBox())!;
      expect(header.width).toBe(1200);
      expect(main.width).toBe(header.width);
      expect(main.x).toBe(header.x);
      await expect(page.locator('body')).toHaveCSS('background-color', theme === 'light' ? 'rgb(250, 250, 250)' : 'rgb(20, 20, 21)');
      await expect(page.locator('body')).toHaveCSS('background-image', 'none');
      await expect(page.locator('.header')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(page.locator('.header')).toHaveCSS('backdrop-filter', 'none');
      await expect(page.locator('.footer')).toHaveCSS('font-size', '13px');
      expect((await chart(page).locator('.price-plotline').boundingBox())!.height).toBeGreaterThanOrEqual(180);
      expect((await chart(page).locator('.price-plotline').boundingBox())!.height).toBeLessThanOrEqual(200);
      expect((await chart(page).locator('.flow-plotline').boundingBox())!.height).toBeGreaterThanOrEqual(120);

      const [price, flow] = await chart(page).locator('.timeline-price, .timeline-flow').evaluateAll((nodes) =>
        nodes.map((node) => {
          const box = node.getBoundingClientRect();
          return { x: box.x, width: box.width };
        }));
      expect(price).toEqual(flow);
      expect((await chart(page).boundingBox())!.y).toBeLessThan(height);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
  });
}
