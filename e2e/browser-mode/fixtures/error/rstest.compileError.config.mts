import { defineConfig, type Rspack } from '@rstest/core';
import { BROWSER_PORTS, BROWSER_TEST_TIMEOUT } from '../ports';

export default defineConfig({
  browser: {
    enabled: true,
    provider: 'playwright',
    headless: true,
    port: BROWSER_PORTS.error,
  },
  include: ['tests/runtimeError.test.ts'],
  testTimeout: BROWSER_TEST_TIMEOUT,
  tools: {
    rspack: {
      plugins: [
        {
          apply(compiler: Rspack.Compiler) {
            compiler.hooks.afterCompile.tap('browser-compile-error', () => {
              throw new Error('Browser compile failed intentionally');
            });
          },
        },
      ],
    },
  },
});
