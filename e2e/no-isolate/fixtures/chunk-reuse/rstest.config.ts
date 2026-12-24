import { defineConfig } from '@rstest/core';

export default defineConfig({
  isolate: false,
  setupFiles: ['./setup.ts', './a/setup.ts', './b/setup.ts'],
  sequence: { setupFiles: 'parallel' },
  pool: { maxWorkers: 1 },
  tools: {
    rspack: (config, { appendPlugins, rspack }) => {
      // Emit `shared.ts` as a shared chunk although it is small.
      config.optimization ??= {};
      config.optimization.splitChunks = {
        chunks: 'all',
        cacheGroups: {
          shared: { test: /shared\.ts$/, name: 'shared', enforce: true },
          helperA: {
            test: /a[\\/]helper\.ts$/,
            name: 'helper-a',
            enforce: true,
          },
          helperB: {
            test: /b[\\/]helper\.ts$/,
            name: 'helper-b',
            enforce: true,
          },
        },
      };
      appendPlugins(
        new rspack.BannerPlugin({
          raw: true,
          banner: ({ filename }) =>
            `(globalThis.__chunkEvaluations ??= []).push(${JSON.stringify(filename)});`,
        }),
      );
    },
  },
});
