import { defineConfig } from '@rstest/core';

export default defineConfig({
  include: ['./fixtures/builtin.test.cjs'],
  output: { module: false, externals: { path: 'commonjs path' } },
});
