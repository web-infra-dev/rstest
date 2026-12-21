import { expect } from '@rstest/core';
import { multiply } from '../src/multiply';
import { cleanupTest } from './cleanupFixture';

cleanupTest('runs the second file', ({ cleanupValue }) => {
  expect(cleanupValue).toBe(true);
  expect(multiply(2, 3)).toBe(6);
});
