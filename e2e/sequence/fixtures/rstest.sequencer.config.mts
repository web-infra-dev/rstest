import { defineConfig } from '@rstest/core';
import sequencer from './test-sequencer.mts';

export default defineConfig({
  sequence: { sequencer },
});
