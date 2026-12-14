import { defineConfig } from '@playwright/test';

const baseURL = 'http://127.0.0.1:' + (process.env.WTFSCAN_REVIEW_PORT ?? 4182);

export default defineConfig({
  testDir: './tests',
  testMatch: '**/*.spec.ts',
  fullyParallel: true,
  workers: 2,
  use: { baseURL, browserName: 'chromium', trace: 'retain-on-failure' },
  webServer: {
    command: 'npm run review',
    url: baseURL,
    reuseExistingServer: false,
    timeout: 20_000,
  },
});
