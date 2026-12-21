import { expect } from '@rstest/core';
import { workerTest } from '../sharedState';

workerTest('runs setup hooks in a later file', ({ setupWorkerValue }) => {
  const globals = globalThis as Record<string, unknown>;
  expect(setupWorkerValue).toBe('setup-worker');
  expect(globals.__SETUP_EXECUTED__).toBe(true);
  expect(globals.__SETUP_BEFORE_EACH_COUNT__).toBe(1);
});
