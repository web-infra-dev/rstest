import { defineConfig } from '@rstest/core';
import sequencer from './test-sequencer.mts';

export default defineConfig(async () => {
  const modulePath = process.env.SEQ_MODULE;
  const sort = modulePath ? (await import(modulePath)).default : sequencer;
  return { sequence: { sequencer: sort } };
});
