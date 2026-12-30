import { defineConfig } from '@rstest/core';
import { basename } from 'pathe';
import config from './rstest.config.mts';

// The e2e process supplies stdin through a pipe.
process.stdin.isTTY = true;
process.stdin.setRawMode = () => process.stdin;

export default defineConfig({
  ...config,
  include: ['tests/dom.test.ts', 'tests/events.test.ts'],
  sequence: {
    sequencer(paths) {
      if (process.env.SEQUENCER_THROW) throw new Error('Sequencing failed');
      return paths.sort((a, b) => b.localeCompare(a));
    },
  },
  reporters: [
    'default',
    {
      onTestRunStart({ files }) {
        const names = files.map((file) => basename(file.testPath)).sort();
        console.log(`SELECTED:${names.join(',')}`);
      },
      onTestFileResult({ testPath }) {
        console.log(`SEQUENCER:${basename(testPath)}`);
      },
    },
  ],
});
