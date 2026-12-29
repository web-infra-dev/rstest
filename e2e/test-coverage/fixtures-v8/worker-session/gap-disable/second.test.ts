import { expect, it } from '@rstest/core';
import { classifySecond } from '../src/secondClassify';

it('retains precise branch and call counts after gap profiler disable', () => {
  expect([1, 2, 3, 4, 5].map(classifySecond)).toEqual([
    'small',
    'small',
    'big',
    'big',
    'big',
  ]);
});
