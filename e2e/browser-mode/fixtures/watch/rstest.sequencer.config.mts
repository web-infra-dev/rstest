import { once } from 'node:events';
import { basename } from 'node:path';
import { defineConfig } from '@rstest/core';
import config from './rstest.config.mts';

process.stdin.isTTY = true;
process.stdin.setRawMode = () => process.stdin;

let calls = 0;
export default defineConfig({
  ...config,
  sequence: {
    async sequencer(paths) {
      if (++calls === 2) {
        if (!process.env.PAUSE_SEQUENCER) throw new Error('Sequencing failed');
        console.log('Sequencer paused');
        await once(process.stdin, 'data');
      }
      return paths;
    },
  },
  reporters: [
    'default',
    {
      onTestFileStart({ testPath }) {
        console.log(`DISPATCH:${calls}:${basename(testPath)}`);
      },
      onTestRunEnd({ rerunTestPaths }) {
        console.log(`RERUN:${calls}:${rerunTestPaths?.length}`);
      },
    },
  ],
});
