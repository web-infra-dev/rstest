import { defineConfig } from '@rstest/core';
import { BROWSER_PORTS, BROWSER_TEST_TIMEOUT, ciChromeEntry } from '../ports';

export default defineConfig({
  browser: {
    enabled: true,
    provider: 'playwright',
    headless: true,
    port: BROWSER_PORTS.commands,
    instances: [{ browserName: 'chromium', ...ciChromeEntry() }],
    commands: {
      constructor: () => 'invalid',
    },
  },
  include: ['tests/commands.test.ts'],
  testTimeout: BROWSER_TEST_TIMEOUT,
});
