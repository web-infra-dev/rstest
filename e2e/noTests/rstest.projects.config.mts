import { defineConfig, defineInlineProject } from '@rstest/core';

export default defineConfig({
  passWithNoTests: true,
  projects: [
    defineInlineProject({
      name: 'empty-tests',
      include: ['fixtures/*.test.ts'],
    }),
  ],
});
