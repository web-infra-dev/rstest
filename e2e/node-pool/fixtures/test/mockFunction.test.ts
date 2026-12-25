import { runInNewContext } from 'node:vm';
import { describe, expect, it, rs } from '@rstest/core';

it('creates VM mocks while the test spies on Object.defineProperty', () => {
  if (!process.env.RSTEST_EXPECT_VM) return;

  const defineProperty = rs.spyOn(Object, 'defineProperty');
  try {
    rs.fn();
    rs.fn(() => 1);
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

it.each(['standalone', 'with implementation'])(
  'records the exact call receiver for a mock (%s)',
  (kind) => {
    const mock = kind === 'standalone' ? rs.fn() : rs.fn(() => 1);
    mock.mockReturnThis();

    expect(mock()).toBeUndefined();
    expect(mock.call(null)).toBeNull();
    expect(mock.apply('text', [])).toBe('text');
    expect(mock.call(globalThis)).toBe(globalThis);
    expect(mock.mock.contexts).toEqual([undefined, null, 'text', globalThis]);
  },
);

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

it('preserves the prototype and original implementation of a constructor mock', () => {
  function Original(this: { count: number }, count: number) {
    this.count = count;
  }
  const mock = rs.fn(Original);
  expect(mock.name).toBe('Original');
  expect(mock.length).toBe(1);
  expect(Object.getPrototypeOf(mock)).toBe(Function.prototype);
  expect(new mock(3)).toBeInstanceOf(Original);
  expect(rs.fn(mock)).toBe(mock);
  const state = Reflect.get(mock, Symbol.for('tinyspy:spy'));
  expect(state.getOriginal()).toBe(Original);
  expect(typeof state.willCall(Original).mockRestore).toBe('function');
  expect(
    mock.mockImplementationOnce(function (this: { count: number }) {
      this.count = 9;
    }),
  ).toBe(mock);
  expect(new mock(1)).toMatchObject({ count: 9 });
  rs.resetAllMocks();
  expect(mock.mock.calls).toHaveLength(0);
  expect(mock.getMockImplementation()).toBe(Original);
  expect(new mock(1)).toMatchObject({ count: 1 });
});

it('copies static properties added by an implementation name getter', () => {
  const impl = () => 1;
  const token = Symbol('static method');
  const method = () => 17;
  Object.defineProperty(impl, 'name', {
    get() {
      Object.defineProperty(impl, token, { value: method });
      return 'customName';
    },
  });
  const mock = rs.fn(impl);
  expect(mock.name).toBe('customName');
  expect(Object.getOwnPropertyDescriptor(mock, token)).toMatchObject({
    configurable: false,
    enumerable: false,
    writable: false,
  });
  expect(Reflect.get(mock, token)()).toBe(17);
});

it('exposes properties written by a helper setter on the finished VM mock', () => {
  const impl = () => 1;
  Object.defineProperty(impl, 'mockClear', {
    configurable: true,
    set(clear) {
      Object.defineProperty(this, 'writtenBySetter', { value: 42 });
      Object.defineProperty(this, 'mockClear', { value: clear });
    },
  });
  const mock = rs.fn(impl);
  expect(Reflect.get(mock, 'writtenBySetter')).toBe(42);
  expect(mock()).toBe(1);
  expect(mock.mockClear()).toBe(mock);
  expect(mock.mock.calls).toHaveLength(0);
});

it('passes the completed mock once to a custom VM Function factory', () => {
  if (!process.env.RSTEST_EXPECT_VM) return;
  const OriginalFunction = globalThis.Function;
  const inspected: string[] = [];
  const impl = () => 1;
  try {
    globalThis.Function = new Proxy(OriginalFunction, {
      apply(target, receiver, args) {
        const factory = Reflect.apply(target, receiver, args);
        return (hostMock: object) => {
          inspected.push(typeof Reflect.get(hostMock, 'mockReset'));
          return factory(hostMock);
        };
      },
    });
    rs.fn(impl);
  } finally {
    globalThis.Function = OriginalFunction;
  }
  expect(inspected).toEqual(['function']);
});

it('preserves VM prototype statics on the created mock after the prototype changes', () => {
  if (!process.env.RSTEST_EXPECT_VM) return;

  const method = Symbol('inherited method');
  const prop = Symbol('inherited accessor');
  const receivers: unknown[] = [];
  let reads = 0;
  const read = function (this: unknown) {
    reads++;
    return this;
  };
  let mock: ReturnType<typeof rs.fn>;
  try {
    Object.defineProperty(Function.prototype, method, {
      configurable: true,
      value: function (this: unknown) {
        receivers.push(this);
        return this;
      },
    });
    Object.defineProperty(Object.prototype, prop, {
      configurable: true,
      get: read,
    });
    mock = rs.fn(() => 1);
  } finally {
    Reflect.deleteProperty(Function.prototype, method);
    Reflect.deleteProperty(Object.prototype, prop);
  }
  expect(reads).toBe(0);
  expect(Object.getOwnPropertyDescriptor(mock, prop)?.get).toBe(read);
  expect(Reflect.get(mock, prop)).toBe(mock);
  expect(reads).toBe(1);
  const descriptor = Object.getOwnPropertyDescriptor(mock, method);
  expect(descriptor).toMatchObject({
    configurable: true,
    enumerable: false,
    writable: false,
  });
  const other = {};
  expect(descriptor!.value.call(other)).toBe(mock);
  expect(receivers).toHaveLength(1);
  expect(receivers[0]).not.toBe(other);
  expect(receivers[0]).not.toBe(mock);
  expect(
    Object.hasOwn(
      rs.fn(() => 2),
      method,
    ),
  ).toBe(false);
});

it('keeps VM argument snapshots and underlying spy helpers independent', () => {
  if (!process.env.RSTEST_EXPECT_VM) return;

  const mock = rs.fn((value: number) => value);
  mock(5);
  mock.mock.calls[0]![0] = 9;
  mock.mock.lastCall![0] = 11;
  expect(mock.mock.calls).toEqual([[5]]);
  const state = Reflect.get(mock, Symbol.for('tinyspy:spy'));
  const raw = state.willCall((value: number) => value);
  expect(raw.mockClear).not.toBe(mock.mockClear);
  expect(raw.mockClear()).not.toBe(mock);
  expect(mock.mock.calls).toEqual([]);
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
