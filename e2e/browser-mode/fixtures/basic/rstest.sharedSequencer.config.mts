import { basename } from 'node:path';
import { defineConfig } from '@rstest/core';
import config from './rstest.config.mts';

process.stdin.isTTY = true;
process.stdin.setRawMode = () => process.stdin;

const { browser } = config;
const dom = 'tests/dom.test.ts';
const events = 'tests/events.test.ts';

export default defineConfig({
  projects: [
    { name: 'first', include: [events], browser },
    { name: 'both', include: [dom, events], browser },
  ],
  sequence: {
    sequencer(paths, { projectName }) {
      if (projectName === 'both') {
        console.log(`ORDER:${paths.map((file) => basename(file)).join(',')}`);
      }
      return paths;
    },
  },
});
