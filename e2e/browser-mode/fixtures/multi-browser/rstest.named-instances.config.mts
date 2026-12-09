import { defineConfig } from '@rstest/core';
import { BROWSER_PORTS, BROWSER_TEST_TIMEOUT, ciChromeEntry } from '../ports';

export default defineConfig({
  browser: {
    enabled: true,
    provider: 'playwright',
    headless: true,
    port: BROWSER_PORTS['multi-browser'],
    providerOptions: {
      context: { timezoneId: 'Pacific/Honolulu' },
    },
    instances: [
      {
        browserName: 'chromium',
        name: 'desktop',
        viewport: { width: 820, height: 600 },
        providerOptions: {
          ...ciChromeEntry().providerOptions,
          context: { locale: 'en-GB' },
        },
      },
      {
        browserName: 'chromium',
        name: 'mobile',
        viewport: { width: 390, height: 844 },
        providerOptions: {
          ...ciChromeEntry().providerOptions,
          context: { locale: 'fr-FR' },
        },
      },
    ],
  },
  include: ['tests/namedInstances.test.ts'],
  testTimeout: BROWSER_TEST_TIMEOUT,
});
