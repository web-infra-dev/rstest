import { defineConfig } from '@rstest/core';
import { BROWSER_PORTS, BROWSER_TEST_TIMEOUT, ciChromeEntry } from '../ports';
import { testCommands } from './commands';

export default defineConfig({
  browser: {
    enabled: true,
    provider: 'playwright',
    headless: true,
    port: BROWSER_PORTS.commands,
    instances: [{ browserName: 'chromium', ...ciChromeEntry() }],
    commands: testCommands,
  },
  include: ['tests/commands.test.ts'],
  testTimeout: BROWSER_TEST_TIMEOUT,
});
