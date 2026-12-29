import { expect, it } from '@rstest/core';
import { classify } from '../src/classify';

it('counts both attempts of a retried test', { retry: 1 }, ({ task }) => {
  expect(classify(4 + task.retryCount)).toBe('big');
  expect(task.retryCount).toBe(1);
});
