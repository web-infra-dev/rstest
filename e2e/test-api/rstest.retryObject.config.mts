import { defineConfig } from '@rstest/core';

export default defineConfig({
  retry: {
    count: 2,
    delay: 10,
    condition: /transient/i,
  },
  include: ['fixtures/retryObject.test.ts'],
});
