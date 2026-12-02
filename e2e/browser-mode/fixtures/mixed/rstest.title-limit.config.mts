import { defineConfig } from '@rstest/core';
import { BROWSER_PORTS } from '../ports';

const project = {
  taskTitleValueFormatTruncate: Number(process.env.TITLE_VALUE_LIMIT),
  include: ['title-limit/cases.test.ts'],
};

export default defineConfig({
  projects: [
    { ...project, name: 'node' },
    {
      ...project,
      name: 'browser',
      browser: {
        enabled: true,
        provider: 'playwright',
        port: BROWSER_PORTS.mixed,
      },
    },
  ],
});
