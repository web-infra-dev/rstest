import { defineConfig } from '@rstest/core';

export default defineConfig({
  projects: [
    { name: 'auto', testEnvironment: 'jsdom' },
    { name: 'native', testEnvironment: { name: 'jsdom', prebundle: false } },
  ],
});
