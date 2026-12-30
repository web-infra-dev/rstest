import { defineConfig } from '@rstest/core';
import config from './rstest.config.mts';

process.stdin.isTTY = true;
process.stdin.setRawMode = () => process.stdin;

let calls = 0;
export default defineConfig({
  ...config,
  sequence: {
    sequencer(paths) {
      if (++calls === 2) throw new Error('Sequencing failed');
      return paths;
    },
  },
});
