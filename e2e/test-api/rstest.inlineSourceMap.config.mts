import { defineConfig } from '@rstest/core';

export default defineConfig({
  tools: {
    rspack: {
      devtool: 'inline-source-map',
    },
  },
});
