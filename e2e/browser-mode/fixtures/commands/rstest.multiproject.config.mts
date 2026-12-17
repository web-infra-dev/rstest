import { defineConfig } from '@rstest/core';
import { BROWSER_PORTS, BROWSER_TEST_TIMEOUT, ciChromeEntry } from '../ports';

export default defineConfig({
  projects: [
    {
      name: 'alpha',
      include: ['multiproject/alpha.test.ts'],
      testTimeout: BROWSER_TEST_TIMEOUT,
      browser: {
        enabled: true,
        provider: 'playwright',
        headless: true,
        port: BROWSER_PORTS.commands,
        instances: [{ browserName: 'chromium', ...ciChromeEntry() }],
        commands: {
          onlyAlpha: (ctx) => `alpha:${ctx.projectName}`,
        },
      },
    },
    {
      name: 'beta',
      include: ['multiproject/beta.test.ts'],
      testTimeout: BROWSER_TEST_TIMEOUT,
      browser: {
        enabled: true,
        provider: 'playwright',
        headless: true,
        instances: [{ browserName: 'chromium', ...ciChromeEntry() }],
        commands: {
          onlyBeta: (ctx) => `beta:${ctx.projectName}`,
        },
      },
    },
  ],
});
