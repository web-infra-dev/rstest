import { expect, it, rs } from '@rstest/core';
import { getName, makeError } from '../src/mockCircularTarget';
import { greet, ServiceError } from '../src/mockCircularDependency';

rs.mock('../src/mockCircularTarget', () => ({
  ...rs.requireActual<typeof import('../src/mockCircularTarget')>(
    '../src/mockCircularTarget',
  ),
  getName: () => 'mock',
}));

it('uses the partial mock from a dependency loaded by requireActual', () => {
  expect(getName()).toBe('mock');
  expect(greet()).toBe('hello mock');
});

it('keeps the same instance for dependencies outside the cycle', async () => {
  const actual = rs.requireActual<typeof import('../src/mockCircularTarget')>(
    '../src/mockCircularTarget',
  );
  const { state } = await import('../src/mockOrderState');
  expect(actual.state).toBe(state);
});

it('preserves the class shared by the partial mock and its cyclic dependency', () => {
  expect(makeError()).toBeInstanceOf(ServiceError);
});
