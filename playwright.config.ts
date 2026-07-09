import { defineConfig, devices } from '@playwright/test';
import { config } from './config/config';

/**
 * Playwright Configuration
 * 
 * - fullyParallel: true (Enables parallel mode globally for all tests without adding it in every script)
 * - workers: undefined (Utilizes all CPU cores for parallel runs) or 1 (Runs tests one-by-one sequentially)
 */
export default defineConfig({
  testDir: './tests',
  
  /* Default timeout for each assertion */
  expect: {
    timeout: 15000,
  },

  /* Default timeout for each test */
  timeout: 60000,

  /* Run tests in files in parallel */
  fullyParallel: true,

  /* Fail the build on CI if you accidentally left test.only in the source code. */
  forbidOnly: !!process.env.CI,

  /* Retry on CI only */
  retries: process.env.CI ? 2 : 0,

  /* 
   * Configure workers:
   * - To run tests in parallel: leave undefined (or set to your preference)
   * - To run tests one-by-one sequentially: set to 1 (or run via CLI: npx playwright test --workers=1)
   */
  workers: 1,

  /* Reporter to use. See https://playwright.dev/docs/test-reporters */
  reporter: [['html'], ['list']],

  /* Shared settings for all the projects below. See https://playwright.dev/docs/api/class-testoptions. */
  use: {
    /* Base URL to use in actions like `await page.goto('/')`. */
    baseURL: config.baseURL,

    /* Collect trace when retrying a failed test. See https://playwright.dev/docs/trace-viewer */
    trace: 'on-first-retry',

    /* Run tests headed */
    headless: false,
  },

  /* Configure projects for major browsers */
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    }
  ],
});
