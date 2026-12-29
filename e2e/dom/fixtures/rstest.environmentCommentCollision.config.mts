import { defineConfig } from '@rstest/core';

export default defineConfig({
  projects: [
    {
      name: 'web',
      testEnvironment: 'node',
      include: [
        'test/environmentComment.test.ts',
        'test/environmentCommentNode.test.ts',
      ],
    },
    {
      name: 'web-environment-1',
      testEnvironment: 'node',
      include: ['test/node.test.ts'],
    },
    {
      name: 'a.b',
      testEnvironment: 'node',
      include: ['test/alternateEnvironmentComment.test.ts'],
    },
    {
      name: 'a_b-environment-1',
      testEnvironment: 'node',
      include: ['test/node.test.ts'],
    },
  ],
});
