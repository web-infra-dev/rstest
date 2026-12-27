import { withRspackConfig } from '@rstest/adapter-rspack';
import { defineConfig } from '@rstest/core';

export default defineConfig({
  extends: withRspackConfig({ configPath: './rspack.node20.config.mjs' }),
  browser: { enabled: true, headless: true, port: 0 },
  include: ['browser.case.ts'],
});
