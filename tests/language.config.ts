import {defineConfig} from '@playwright/test';
const remote=process.env.TOUCHLUMO_LANGUAGE_TEST_URL;

// This suite intercepts every authentication/API request. It creates no remote data.
export default defineConfig({
  testDir:'./e2e', testMatch:'language.spec.ts', workers:1,
  outputDir:'../.data/i18n/test-results',
  use:{baseURL:remote||'http://127.0.0.1:3210', browserName:'chromium', screenshot:'only-on-failure'},
  webServer:remote?undefined:{command:'pnpm --filter @intouch/web exec next start --hostname 127.0.0.1 --port 3210',url:'http://127.0.0.1:3210',reuseExistingServer:false,timeout:60000},
});
