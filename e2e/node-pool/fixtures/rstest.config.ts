import { defineConfig } from '@rstest/core';

export default defineConfig({
  include: ['./test/**/*.test.ts'],
  setupFiles: process.env.RSTEST_VM_MODULE_GC ? ['./vmModuleCleanup.ts'] : [],
  pool: {
    type: 'threads',
    maxWorkers: 1,
  },
  testEnvironment: 'jsdom',
});
