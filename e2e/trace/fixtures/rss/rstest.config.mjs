import { fileURLToPath } from 'node:url';

// Let the watch fixture receive keyboard shortcuts over the test's stdin pipe.
if (process.argv.includes('watch')) {
  process.stdin.isTTY = true;
  process.stdin.setRawMode = () => process.stdin;
}

export default {
  projects: process.env.TRACE_RSS_PROJECTS
    ? [
        { name: '@scope/first', include: ['basic.test.ts', 'reuse.test.ts'] },
        { name: 'second', include: ['basic.test.ts'] },
      ]
    : undefined,
  pool: { type: 'threads', maxWorkers: 1 },
  reporters: [
    'dot',
    ...(process.env.TRACE_RSS_STAGE === 'coverage'
      ? [
          {
            onTestRunEnd({ coverage }) {
              if (!coverage) throw new Error('Expected collected coverage');
            },
          },
        ]
      : []),
  ],
  coverage: {
    enabled: process.env.TRACE_RSS_STAGE === 'coverage',
    provider: 'v8',
    include: ['src/**'],
    reporters:
      process.env.TRACE_RSS_STAGE === 'coverage'
        ? [fileURLToPath(new URL('./coverage-block.cjs', import.meta.url))]
        : ['text'],
  },
  tools: {
    rspack(config) {
      config.module.rules.push({
        test: /value\.ts$/,
        use: [fileURLToPath(new URL('./compile-block.cjs', import.meta.url))],
      });
    },
  },
};
