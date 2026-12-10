import { runInNewContext, runInThisContext } from 'node:vm';
import { describe, expect, it, rs } from '@rstest/core';
import * as source from '../src/index';

const FILE_MARKER = '__rstest_threads_pool_file_marker__';

describe('node pool - basic', () => {
  it.for(['register', 'registerHooks'] as const)(
    'rejects module.%s in VM pools',
    async (name) => {
      if (!process.env.RSTEST_EXPECT_VM) {
        return;
      }
      const namespace = await import('node:module');
      const entryPoints = [
        require('module'),
        require('node:module'),
        namespace,
        namespace.default,
        namespace.Module,
      ];
      for (const entryPoint of entryPoints) {
        const hook = Reflect.get(entryPoint, name);
        if (hook === undefined) {
          expect(name).toBe('registerHooks');
          continue;
        }
        expect(() => Reflect.apply(hook, undefined, [])).toThrow(
          `module.${name}() is not supported in Rstest VM pools`,
        );
      }
    },
  );

  it('runs sync tests', () => {
    expect(1 + 1).toBe(2);
  });

  it('runs async tests', async () => {
    const value = await Promise.resolve(42);
    expect(value).toBe(42);
  });

  it('reuses the timers shim for both builtin spellings', () => {
    const timers = require('timers');
    const nodeTimers = require('node:timers');

    expect(timers).toBe(nodeTimers);
    const hostGlobal = require('node:vm').runInThisContext('globalThis');
    if (hostGlobal !== globalThis) {
      expect(timers.setTimeout).toBe(globalThis.setTimeout);
    }
  });

  it('records settled results from the test realm', async () => {
    const mock = rs.fn(async () => 42);

    await mock();

    expect(mock.mock.settledResults).toEqual([
      { type: 'fulfilled', value: 42 },
    ]);
  });

  it('preserves custom static methods and mock chaining', () => {
    const original = Object.assign(() => 42, {
      rename(this: { mockName(name: string): unknown }) {
        return this.mockName('renamed');
      },
    });
    const mock = rs.fn(original);
    const rename = Object.getOwnPropertyDescriptor(mock, 'rename')!;

    expect(rename.value.call(mock)).toBe(mock);
    expect(mock.getMockName()).toBe('renamed');
    expect(mock()).toBe(42);
  });

  it('records only user calls when spying on WeakMap methods', () => {
    // The mock registry uses the host WeakMap even when the test runs in a VM.
    const HostWeakMap: WeakMapConstructor = runInThisContext('WeakMap');
    const map = new HostWeakMap<object, number>();
    const key = {};
    try {
      const get = rs.spyOn(HostWeakMap.prototype, 'get');
      const set = rs.spyOn(HostWeakMap.prototype, 'set');
      const remove = rs.spyOn(HostWeakMap.prototype, 'delete');
      rs.clearAllMocks();

      const target = { read: () => 0 };
      const spy = rs.spyOn(target, 'read').mockReturnValue(7);
      const value = map.set(key, target.read()).get(key);
      const deleted = map.delete(key);
      spy.mockRestore();

      const calls = {
        get: get.mock.calls,
        set: set.mock.calls,
        delete: remove.mock.calls,
      };
      expect(calls).toEqual({ get: [[key]], set: [[key, 7]], delete: [[key]] });
      expect(value).toBe(7);
      expect(deleted).toBe(true);
    } finally {
      rs.restoreAllMocks();
    }
  });

  it('dispatches bulk cleanup to overridden mock methods', () => {
    const mock = rs.fn(() => 'initial');
    const clear = mock.mockClear;
    let clears = 0;
    mock.mockClear = function () {
      expect(this).toBe(mock);
      clears++;
      return clear();
    };
    let resets = 0;
    const reset = rs.spyOn(mock, 'mockReset').mockImplementation(() => {
      resets++;
      return mock;
    });
    try {
      rs.clearAllMocks();
      expect(clears).toBe(0);
      mock.mockReturnValue('configured');
      rs.clearAllMocks();
      expect(clears).toBe(0);
      mock();
      rs.clearAllMocks();
      expect(clears).toBe(1);
      mock();
      rs.resetAllMocks();
      expect(resets).toBe(1);
      expect(mock).toHaveBeenCalledTimes(1);
      expect(mock()).toBe('configured');
    } finally {
      reset.mockRestore();
      mock.mockClear = clear;
    }
  });

  it('resets an uncalled mock only when it has implementation settings', () => {
    const mock = rs.fn(() => 'initial');
    const reset = mock.mockReset;
    let resets = 0;
    mock.mockReset = () => {
      resets++;
      return reset();
    };

    expect(mock.mock.calls).toHaveLength(0);
    rs.resetAllMocks();
    expect(resets).toBe(0);

    mock.mockReturnValueOnce('queued');
    rs.resetAllMocks();
    expect(resets).toBe(1);
    rs.resetAllMocks();
    expect(resets).toBe(1);
    expect(mock()).toBe('initial');
  });

  it('strictly equals built-ins created in the host realm', () => {
    expect(new URLSearchParams('a=1').getAll('a')).toStrictEqual(['1']);
    expect(new TextEncoder().encodeInto('a', new Uint8Array(1))).toStrictEqual({
      read: 1,
      written: 1,
    });
  });

  it('matches VM-realm constructors in asymmetric matchers', () => {
    expect('value').toEqual(expect.any(String));
    expect(42).toEqual(expect.any(Number));
    expect(Object('value')).toEqual(expect.any(String));
    expect(Object(42)).toEqual(expect.any(Number));
    expect(Object(true)).toEqual(expect.any(Boolean));
    expect(Object(42n)).toEqual(expect.any(BigInt));
    expect(Object(Symbol('value'))).toEqual(expect.any(Symbol));
    expect(new (class extends String {})('value')).toEqual(expect.any(String));
    expect(() => {}).not.toEqual(expect.any(Object));
    expect(Object.create(Function.prototype)).not.toEqual(expect.any(Function));
    expect({ value: 42 }).toEqual(
      expect.objectContaining({ value: expect.any(Number) }),
    );
  });

  it('can import source modules and observe local mutation', () => {
    source.increment();
    expect(source.getCount()).toBe(1);
  });

  it('can spy on a bundled namespace export', () => {
    const spy = rs.spyOn(source, 'getLabel').mockReturnValue('mocked');

    expect(source.getLabel()).toBe('mocked');
    spy.mockRestore();
    expect(source.getLabel()).toBe('real');
  });

  it('runs in the expected worker transport', () => {
    expect(typeof process.send).toBe(
      process.env.RSTEST_EXPECT_FORKS ? 'function' : 'undefined',
    );
  });

  it('starts with a clean file global', () => {
    expect(document.body).toBeDefined();
    const fileGlobal = globalThis as typeof globalThis &
      Record<string, unknown>;
    expect(fileGlobal[FILE_MARKER]).toBeUndefined();
    fileGlobal[FILE_MARKER] = 'basic';
  });
});

it('compares binary values from another realm by their bytes', () => {
  const buffer = runInNewContext('Uint8Array.of(1, 2).buffer');
  expect(buffer).toStrictEqual(Uint8Array.of(1, 2).buffer);
  expect(buffer).not.toStrictEqual(Uint8Array.of(1, 3).buffer);
  expect(buffer).not.toStrictEqual(new ArrayBuffer(1));
  const view = runInNewContext(
    'new DataView(Uint8Array.of(9, 1, 2, 9).buffer, 1, 2)',
  );
  expect(view).toStrictEqual(new DataView(Uint8Array.of(1, 2).buffer));
  expect(view).not.toStrictEqual(new DataView(Uint8Array.of(1, 3).buffer));
  expect(view).not.toStrictEqual(new DataView(new ArrayBuffer(1)));

  for (const [value, different] of [
    [buffer, Uint8Array.of(1, 3).buffer],
    [view, new DataView(Uint8Array.of(1, 3).buffer)],
  ]) {
    Object.defineProperty(value, Symbol.toStringTag, { value: 'Binary' });
    Object.defineProperty(different, Symbol.toStringTag, { value: 'Binary' });
    expect(value).not.toStrictEqual(different);
  }
});

it('compares ordinary objects with an ArrayBuffer toStringTag', () => {
  const value = { [Symbol.toStringTag]: 'ArrayBuffer', value: 1 };
  expect(value).toStrictEqual({ ...value });
  expect(value).not.toStrictEqual({ ...value, value: 2 });
});

it('compares proxies that reject binary candidate checks', () => {
  const handler: ProxyHandler<{ value: number }> = {
    has(target, key) {
      if (key === 'byteLength') {
        throw new Error('unexpected binary probe');
      }
      return Reflect.has(target, key);
    },
  };
  const value = new Proxy({ value: 1 }, handler);
  expect(value).toStrictEqual(new Proxy({ value: 1 }, handler));
  expect(value).not.toStrictEqual(new Proxy({ value: 2 }, handler));
});

it('maps error stack traces to original TypeScript lines', () => {
  expect(new Error('stack-check').stack).toContain('basic.test.ts:259:');
});
