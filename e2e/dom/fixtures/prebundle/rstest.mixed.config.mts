import { defineConfig } from '@rstest/core';

export default defineConfig({
  projects: [
    {
      name: 'node',
      include: ['./node.test.ts'],
      testEnvironment: 'node',
    },
    {
      name: 'jsdom',
      include: ['./index.test.ts'],
      testEnvironment: {
        name: 'jsdom',
        prebundle: true,
      },
    },
  ],
});
