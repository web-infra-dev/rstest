import { defineConfig } from '@rstest/core';

export default defineConfig({
  dev: {
    writeToDisk: true,
  },
  output: {
    cleanDistPath: true,
    bundleDependencies: [/^other-package$/, 'test-interop/index'],
    distPath: 'dist-deps/.rstest-temp',
  },
});
