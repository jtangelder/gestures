import { existsSync } from 'node:fs';
import { defineConfig } from '@playwright/test';

const systemChrome = process.env['CHROME_PATH'] || (existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : undefined);

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 30_000,
  retries: 0,
  use: {
    headless: true,
    trace: 'retain-on-failure',
    launchOptions: systemChrome ? { executablePath: systemChrome } : {},
  },
});
