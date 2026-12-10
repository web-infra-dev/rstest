import { defineConfig } from '@rstest/core';

export default defineConfig({
  include: ['./fixtures/builtin.test.cjs', './fixtures/externalsType.test.cjs'],
  output: { module: false },
  tools: { rspack: { externalsType: 'commonjs' } },
});
