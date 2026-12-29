import { Session } from 'node:inspector/promises';
import { expect, it, registerFileCleanup } from '@rstest/core';
import { classify } from '../src/classify';

// Pad bundle size so first.test.ts runs before second.test.ts without cached
// durations.
const pad =
  '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'.repeat(16);

it('disables the profiler in post-collect cleanup after precise collection', () => {
  expect(pad.length).toBeGreaterThan(0);
  expect([1, 2, 3].map(classify)).toEqual(['small', 'small', 'big']);
  registerFileCleanup(async () => {
    const session = new Session();
    session.connect();
    await session.post('Profiler.enable');
    await session.post('Profiler.start');
    let sum = 0;
    for (let i = 0; i < 1e4; i++) sum += i % 7;
    await session.post('Profiler.stop');
    await session.post('Profiler.disable');
    session.disconnect();
    if (sum <= 0) {
      throw new Error('Expected non-zero CPU profile work');
    }
  });
});
