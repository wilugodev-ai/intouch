import {defineConfig} from '@playwright/test';

// Only the network-intercepted channel and translation suites, no live customer data.
export default defineConfig({
  testDir: './e2e',
  testMatch: /(?:facebook(?:-content)?|instagram|social-photo|language)\.spec\.ts$/,
  workers: 1,
  outputDir: '../.data/social/test-results',
  use: {baseURL: 'http://127.0.0.1:3212', browserName: 'chromium', screenshot: 'only-on-failure'},
  webServer: {
    command: 'pnpm --filter @intouch/web exec next start --hostname 127.0.0.1 --port 3212',
    url: 'http://127.0.0.1:3212', reuseExistingServer: false, timeout: 60000,
  },
});
