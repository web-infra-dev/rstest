import { expect, it } from '@rstest/core';
import { classify } from '../src/classify';

it('only hits the small branch', () => {
  expect(classify(1)).toBe('small');
});
