import { runInNewContext } from 'node:vm';
import { describe, expect, it, rs } from '@rstest/core';

it('creates the first VM mock while the test spies on Object.defineProperty', () => {
  if (!process.env.RSTEST_EXPECT_VM) return;

  const defineProperty = rs.spyOn(Object, 'defineProperty');
  try {
    rs.fn();
    expect(defineProperty).not.toHaveBeenCalled();
  } finally {
    defineProperty.mockRestore();
  }
});

it('creates standalone mocks with the same helper realm as other mocks', () => {
  const mock = rs.fn();
  expect(Object.getPrototypeOf(mock)).toBe(Function.prototype);
  const withImplementation = rs.fn(() => 1);
  expect(Object.getPrototypeOf(mock.mockClear)).toBe(
    Object.getPrototypeOf(withImplementation.mockClear),
  );
  expect(Object.getPrototypeOf(mock.mock)).toBe(
    Object.getPrototypeOf(withImplementation.mock),
  );
  expect(rs.fn(mock)).toBe(mock);
  expect(mock.mockReturnValueOnce(7)).toBe(mock);
  expect(mock()).toBe(7);
});

it('preserves VM constructors and cleanup dispatch for a standalone mock', () => {
  if (!process.env.RSTEST_EXPECT_VM) return;

  const mock = rs.fn(undefined);
  expect(mock.mockImplementation.length).toBe(0);
  expect(mock.mockImplementation.name).toBe('');
  expect(Object.hasOwn(mock.withImplementation, 'prototype')).toBe(false);
  expect(mock.prototype.constructor).toBe(mock);
  expect(new mock()).toBeInstanceOf(mock);

  let clears = 0;
  const clear = mock.mockClear;
  mock.mockClear = () => {
    clears++;
    return clear();
  };
  mock.mockReset();
  expect(clears).toBe(0);
  mock();
  rs.clearAllMocks();
  expect(clears).toBe(1);
  expect(mock.mock.calls).toHaveLength(0);

  mock.mockImplementation = mock.mockImplementationOnce = () => {
    throw new Error('unexpected public override');
  };
  expect(mock.mockReturnValue(1).mockReturnValueOnce(2)).toBe(mock);
  expect(mock()).toBe(2);
  expect(mock()).toBe(1);
});

it('resolves a foreign withImplementation promise to the public VM mock', async () => {
  if (!process.env.RSTEST_EXPECT_VM) return;

  const mock = rs.fn();
  const { promise } = runInNewContext('({ promise: Promise.resolve() })');
  expect(Object.getPrototypeOf(promise)).not.toBe(Promise.prototype);
  const result = mock.withImplementation(
    () => 42,
    () => promise as Promise<void>,
  );
  expect(Object.getPrototypeOf(result)).toBe(Promise.prototype);
  expect(await result).toBe(mock);
});

it('keeps the underlying tinyspy callable and its implementation together', () => {
  const mock = rs.fn();
  const key = Symbol.for('tinyspy:spy');
  const state = Reflect.get(mock, key);
  for (const method of ['getOriginal', 'restore', 'willCall']) {
    expect(Object.getOwnPropertyDescriptor(state, method)).toMatchObject({
      configurable: true,
      enumerable: false,
      writable: true,
    });
  }
  const { willCall, getOriginal, restore } = state;
  const underlying = willCall((value: number) => value + 1);
  expect(Reflect.get(underlying, key)).toBe(state);
  expect(underlying(16)).toBe(17);
  expect(state.calls).toEqual([[16]]);
  expect(getOriginal()).toBeUndefined();
  restore();
  expect(underlying(1)).toBe(2);
  expect(mock()).toBeUndefined();
  expect(Reflect.get(rs.fn(undefined), key).calls).toEqual([]);
});

describe.runIf(Boolean(process.env.RSTEST_EXPECT_VM))(
  'VM mock bookkeeping',
  () => {
    it('returns the configured value while the test spies on Function.prototype.apply', () => {
      const mock = rs.fn<() => number>().mockReturnValue(7);
      const apply = rs.spyOn(Function.prototype, 'apply');
      let result: number;
      try {
        result = mock();
      } finally {
        apply.mockRestore();
      }
      expect(result).toBe(7);
    });

    it('preserves recorded arguments when the test replaces the array iterator', () => {
      const mock = rs.fn<(value: string) => void>();
      mock('original');
      const iterate = Array.prototype[Symbol.iterator];
      let calls: [string][];
      let lastCall: [string] | undefined;
      try {
        Array.prototype[Symbol.iterator] = () => iterate.call(['replacement']);
        calls = mock.mock.calls;
        lastCall = mock.mock.lastCall;
      } finally {
        Array.prototype[Symbol.iterator] = iterate;
      }
      expect(calls).toEqual([['original']]);
      expect(lastCall).toEqual(['original']);
    });

    it('clears mocks when the test defines Object.prototype.ref', () => {
      const mock = rs.fn();
      Object.defineProperty(Object.prototype, 'ref', {
        configurable: true,
        value: 'user ref',
      });
      try {
        mock();
        rs.clearAllMocks();
      } finally {
        Reflect.deleteProperty(Object.prototype, 'ref');
      }
      expect(mock.mock.calls).toHaveLength(0);
    });
  },
);
