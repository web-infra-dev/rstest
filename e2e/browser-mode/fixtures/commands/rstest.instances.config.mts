import { defineConfig } from '@rstest/core';
import base from './rstest.config.mts';
import { ciChromeEntry } from '../ports';

export default defineConfig({
  ...base,
  browser: {
    ...base.browser,
    provider: 'playwright',
    instances: [
      { browserName: 'chromium', ...ciChromeEntry() },
      { browserName: 'webkit' },
    ],
  },
});
