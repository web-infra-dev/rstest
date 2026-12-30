import { defineConfig } from '@rstest/core';

export default defineConfig({
  passWithNoTests: true,
  extends: [
    { setupFiles: './rstest.setup.ts' },
    { setupFiles: './sequence-first.ts' },
  ],
  setupFiles: './sequence-second.ts',
  sequence: {
    setupFiles:
      process.env.SETUP_SEQUENCE === 'parallel'
        ? 'parallel'
        : process.env.SETUP_SEQUENCE === 'list'
          ? 'list'
          : undefined,
  },
  federation: process.env.SETUP_FEDERATION === 'true',
  exclude: ['**/node_modules/**', '**/dist/**'],
});
