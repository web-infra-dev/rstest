import { expect, it, rs } from '@rstest/core';

rs.mockRequire('../src/mockCircularCjsSpy.cjs', { spy: true });

it('exposes initialized CommonJS exports to a cyclic dependency while creating spies', () => {
  const mocked = require('../src/mockCircularCjsSpy.cjs');
  expect(mocked.value).toBe(42);
  expect(rs.isMockFunction(mocked.fn)).toBe(true);
  expect(mocked.fn()).toBe(42);
  expect(mocked.fn).toHaveBeenCalledTimes(1);
});
