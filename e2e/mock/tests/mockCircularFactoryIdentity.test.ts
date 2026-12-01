import { expect, it, rs } from '@rstest/core';
import { initialIncrement, result } from '../src/mockFactoryConsumer';
import { increment } from '../src/increment';

const state = rs.hoisted(() => ({ calls: 0 }));

rs.mock('../src/mockFactoryConsumer', () => ({
  ...rs.requireActual<typeof import('../src/mockFactoryConsumer')>(
    '../src/mockFactoryConsumer',
  ),
}));

rs.mock('../src/increment', () => {
  state.calls++;
  require('../src/mockFactoryConsumer');
  return { increment: rs.fn((n: number) => n + 10) };
});

it('preserves the spy created by a factory that requires the original in a cycle', () => {
  expect(result).toBe(11);
  expect(state.calls).toBe(1);
  expect(initialIncrement).toBe(increment);
  expect(increment).toHaveBeenCalledExactlyOnceWith(1);
});

it('reloads an unmocked dependency that captured the original module', async () => {
  rs.doMock('../src/mockCircularDependency', () => ({}));
  rs.doUnmock('../src/mockCircularDependency');
  rs.doMock('../src/mockCircularTarget', () => ({
    ...rs.requireActual<typeof import('../src/mockCircularTarget')>(
      '../src/mockCircularTarget',
    ),
    getName: () => 'mock',
  }));

  await import('../src/mockCircularTarget');
  const { greet } = await import('../src/mockCircularDependency');
  expect(greet()).toBe('hello mock');
});
