import { defineConfig } from '@rstest/core';
import baseConfig from './rstest.config.mts';

export default defineConfig({
  ...baseConfig,
  retry: {
    count: 2,
    delay: 10,
    condition: /transient/i,
  },
  include: ['../../../test-api/fixtures/retryObject.test.ts'],
});
