import { expect, it, registerFileCleanup } from '@rstest/core';
import { classify } from '../src/classify';

// Pad bundle size so first.test.ts runs before second.test.ts without cached
// durations.
const pad =
  '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'.repeat(16);

it('runs post-collect cleanup without leaking hits to the next file', () => {
  expect(pad.length).toBeGreaterThan(0);
  expect([1, 2].map(classify)).toEqual(['small', 'small']);
  registerFileCleanup(() => {
    classify(10);
  });
});
