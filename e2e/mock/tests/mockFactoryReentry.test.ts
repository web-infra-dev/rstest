import { expect, it, rs } from '@rstest/core';
import { increment } from '../src/increment';
import { getName } from '../src/mockCircularTarget';
import { greet } from '../src/mockCircularDependency';
import {
  callIncrement,
  initialIncrement,
  result,
} from '../src/mockFactoryConsumer';

const state = rs.hoisted(() => ({ calls: 0 }));
const commonJs = rs.hoisted(() => ({ calls: 0, exported: () => 42 }));

rs.mock('../src/mockCircularTarget', () => {
  state.calls++;
  rs.requireActual('../src/mockCircularDependency');
  return { getName: () => 'mock' };
});

rs.mock('../src/increment', () => {
  rs.requireActual('../src/mockFactoryConsumer');
  return { increment: rs.fn((n: number) => n + 10) };
});

rs.mockRequire('../src/cjsModule.cts', () => {
  commonJs.calls++;
  rs.requireActual('../src/mockRequireConsumer.cjs');
  return commonJs.exported;
});

it('provides the mock to a dependency evaluated inside its factory', () => {
  expect(result).toBe(11);
  expect(initialIncrement).toBe(increment);
  expect(increment).toHaveBeenCalledExactlyOnceWith(1);
  rs.mocked(increment).mockReturnValue(42);
  expect(callIncrement(1)).toBe(42);
});

it('runs the factory once when the dependency only reads its export later', () => {
  expect(getName()).toBe('mock');
  expect(greet()).toBe('hello mock');
  expect(state.calls).toBe(1);
});

it('runs a CommonJS factory once for a side-effect-only cyclic require', () => {
  const exported = require('../src/cjsModule.cts');
  const loadTarget = require('../src/mockRequireConsumer.cjs');
  expect(exported).toBe(commonJs.exported);
  expect(loadTarget()).toBe(commonJs.exported);
  expect(exported()).toBe(42);
  expect(commonJs.calls).toBe(1);
});
