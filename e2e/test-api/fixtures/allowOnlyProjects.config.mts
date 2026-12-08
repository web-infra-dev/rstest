import { defineConfig } from '@rstest/core';

export default defineConfig({
  projects: [
    {
      name: 'strict',
      include: ['fixtures/only.test.ts'],
      allowOnly: false,
    },
    {
      name: 'relaxed',
      include: ['fixtures/only.test.ts'],
      allowOnly: true,
    },
  ],
});
