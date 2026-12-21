import { existsSync } from 'node:fs';
import { defineConfig, devices } from '@playwright/test';

const systemChrome = process.env['CHROME_PATH'] || (existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : undefined);

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 30_000,
  retries: 0,
  use: {
    headless: true,
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        launchOptions: systemChrome ? { executablePath: systemChrome } : {},
      },
    },
    {
      name: 'firefox',
      testIgnore: ['**/cdp-fuzz.e2e.spec.ts'],
      grepInvert: /@cdp/,
      use: {
        ...devices['Desktop Firefox'],
      },
    },
    {
      name: 'webkit',
      testIgnore: ['**/cdp-fuzz.e2e.spec.ts'],
      grepInvert: /@cdp/,
      use: {
        ...devices['Desktop Safari'],
      },
    },
  ],
});
