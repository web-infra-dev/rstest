import { defineConfig, type RstestConfig } from '@rstest/core';
import rsbuildConfig from './rsbuild.config';

export default defineConfig({
  ...(rsbuildConfig as RstestConfig),
  setupFiles: ['./test/setup.ts'],
  extends: {
    testEnvironment: {
      name: 'jsdom',
      options: {
        console: true,
        url: 'http://localhost:8081/test-options',
      },
    },
  },
  testEnvironment: 'jsdom',
});
