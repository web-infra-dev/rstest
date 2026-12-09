import { defineConfig } from '@rstest/core';

export default defineConfig({
  reporters: [['default', { summary: false }]],
});
