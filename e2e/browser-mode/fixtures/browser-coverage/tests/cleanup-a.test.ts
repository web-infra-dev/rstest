import { expect } from '@rstest/core';
import { sum } from '../src/sum';
import { cleanupTest } from './cleanupFixture';

cleanupTest('runs the first file', ({ cleanupValue }) => {
  expect(cleanupValue).toBe(true);
  expect(sum(1, 2)).toBe(3);
});
