import { defineConfig } from '@rstest/core';

export default defineConfig({
  output: { module: false },
  projects: [
    {
      name: 'commonjs',
      include: [
        './fixtures/builtin.test.cjs',
        './fixtures/externalsType.test.cjs',
      ],
      tools: { rspack: { externalsType: 'commonjs' } },
    },
    {
      name: 'global',
      include: ['./fixtures/globalBuiltin.test.cjs'],
      tools: { rspack: { externalsType: 'global' } },
    },
  ],
});
