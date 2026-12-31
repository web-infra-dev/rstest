import { runInNewContext } from 'node:vm';
import { describe, expect, it } from '@rstest/core';
import { spies as tinyspySpies } from 'tinyspy';
import { initSpy } from '../../../src/runtime/api/spy';

describe('initSpy fn()', () => {
  it('keeps its mocks out of the strong tinyspy restore registry', () => {
    const { fn, spyOn } = initSpy();
    const initialSize = tinyspySpies.size;
    fn();
    const target = { method: () => 1 };
    spyOn(target, 'method');
    expect(tinyspySpies.size).toBe(initialSize);
  });

  it('creates mocks in the supplied VM realm', () => {
    const context = runInNewContext('globalThis', {}) as Record<
      string,
      unknown
    >;
    const { fn } = initSpy(
      () => '',
      () => context,
    );
    const mock = fn();
    const isVmFunction = runInNewContext(
      '(value) => value instanceof Function',
      context,
    ) as (value: unknown) => boolean;
    const isVmObject = runInNewContext(
      '(value) => value instanceof Object',
      context,
    ) as (value: unknown) => boolean;

    expect(isVmFunction(mock)).toBe(true);
    expect(isVmObject(new mock())).toBe(true);
  });

  it('forwards the original receiver to the implementation in a VM realm', () => {
    const realm: typeof globalThis = runInNewContext('globalThis');
    const { fn } = initSpy(undefined, () => realm);
    const mock = fn(function (this: unknown) {
      return this;
    });

    expect(mock()).toBeUndefined();
    expect(mock.call(null)).toBeNull();
    expect(mock.call(0)).toBe(0);
    expect(mock.call(realm)).toBe(realm);
    expect(mock.mock.contexts).toEqual([undefined, null, 0, realm]);
  });

  it('copies VM helper descriptors without invoking inherited setters', () => {
    const realm: typeof globalThis = runInNewContext('globalThis');
    const { fn } = initSpy(undefined, () => realm);
    const key = Symbol('metadata');
    let writes = 0;
    Object.defineProperty(realm.Function.prototype, key, {
      set() {
        writes++;
      },
    });
    const original = Object.assign((): number => 1, { [key]: 2 });
    Object.defineProperty(original, 'readonly', {
      enumerable: true,
      value: 42,
    });
    const mock = fn(original);
    expect(Object.getOwnPropertyDescriptor(mock, 'readonly')).toEqual(
      Object.getOwnPropertyDescriptor(original, 'readonly'),
    );
    expect(Object.getOwnPropertyDescriptor(mock, key)).toEqual(
      Object.getOwnPropertyDescriptor(original, key),
    );
    expect(writes).toBe(0);
    expect(mock.mockReturnValue(3)).toBe(mock);
    expect(mock()).toBe(3);
  });

  it('creates VM mock helpers without consulting traps on a custom prototype chain', () => {
    const realm: typeof globalThis = runInNewContext('globalThis');
    const { fn } = initSpy(undefined, () => realm);
    Object.setPrototypeOf(
      realm.Function.prototype,
      new Proxy(realm.Object.prototype, {
        has() {
          throw new Error('unexpected lookup while decorating a mock');
        },
        set() {
          throw new Error('unexpected write through the prototype');
        },
      }),
    );
    const mock = fn();
    expect(Object.hasOwn(mock, 'mockReturnValue')).toBe(true);
    expect(mock.mockReturnValue(7)()).toBe(7);
  });

  it('reuses the wrapper factory when returning to a VM realm', () => {
    const first: typeof globalThis = runInNewContext('globalThis');
    const second: typeof globalThis = runInNewContext('globalThis');
    let compilations = 0;
    first.Function = new Proxy(first.Function, {
      apply(target, receiver, args) {
        compilations++;
        return Reflect.apply(target, receiver, args);
      },
    });
    let realm = first;
    const { fn } = initSpy(
      () => '',
      () => realm,
    );
    const a = fn();
    realm = second;
    const b = fn();
    realm = first;
    const c = fn();

    expect(compilations).toBe(1);
    expect(a).toBeInstanceOf(first.Function);
    expect(b).toBeInstanceOf(second.Function);
    expect(c).toBeInstanceOf(first.Function);
    expect(c.prototype).not.toBe(a.prototype);
    expect(c.mockName('third')).toBe(c);
    expect(a.getMockName()).not.toBe('third');
  });

  it('installs mock helpers with the public mock as the setter receiver', () => {
    const original = () => 42;
    const installed = new WeakMap<object, unknown>();
    Object.defineProperty(original, 'mockName', {
      get() {
        return installed.get(this);
      },
      set(value: unknown) {
        installed.set(this, value);
      },
    });
    const mock = initSpy().fn(original);

    expect(installed.has(mock)).toBe(true);
    expect(mock.mockName('renamed')).toBe(mock);
    expect(mock.getMockName()).toBe('renamed');
  });

  it('creates resolved and rejected values in the supplied VM realm', async () => {
    const context = runInNewContext('globalThis', {}) as Record<
      string,
      unknown
    >;
    const { fn } = initSpy(
      () => '',
      () => context,
    );
    const isVmPromise = runInNewContext(
      '(value) => value instanceof Promise',
      context,
    ) as (value: unknown) => boolean;

    const resolved = fn().mockResolvedValue('value')();
    expect(isVmPromise(resolved)).toBe(true);
    await expect(resolved).resolves.toBe('value');

    const rejected = fn().mockRejectedValue('error')();
    expect(isVmPromise(rejected)).toBe(true);
    await expect(rejected).rejects.toBe('error');
  });

  it('exposes mock state collections in the supplied VM realm', () => {
    const context = runInNewContext('globalThis', {}) as Record<
      string,
      unknown
    >;
    const { fn } = initSpy(
      () => '',
      () => context,
    );
    const mock = fn((value: string) => value);
    mock('value');

    const check = (
      runInNewContext(
        `(mock) => ({
        calls: mock.mock.calls instanceof Array,
        call: mock.mock.calls[0] instanceof Array,
        instances: mock.mock.instances instanceof Array,
        contexts: mock.mock.contexts instanceof Array,
        invocationCallOrder: mock.mock.invocationCallOrder instanceof Array,
        results: mock.mock.results instanceof Array,
        result: mock.mock.results[0] instanceof Object,
        settledResults: mock.mock.settledResults instanceof Array,
      })`,
        context,
      ) as (mockValue: unknown) => Record<string, boolean>
    )(mock);

    expect(check).toEqual({
      calls: true,
      call: true,
      instances: true,
      contexts: true,
      invocationCallOrder: true,
      results: true,
      result: true,
      settledResults: true,
    });
  });

  it('installs and reuses the VM-realm spy for a spied method', () => {
    const context = runInNewContext('globalThis', {}) as Record<
      string,
      unknown
    >;
    const { spyOn } = initSpy(
      () => '',
      () => context,
    );
    const object = {
      method: () => 'value',
    };
    const original = object.method;
    const isVmFunction = runInNewContext(
      '(value) => value instanceof Function',
      context,
    ) as (value: unknown) => boolean;

    const spy = spyOn(object, 'method');

    expect(object.method).toBe(spy);
    expect(isVmFunction(object.method)).toBe(true);
    expect(spyOn(object, 'method')).toBe(spy);
    expect(object.method()).toBe('value');

    spy.mockRestore();
    expect(object.method).toBe(original);
  });

  it('installs a VM-realm spy for an accessor-backed method', () => {
    const context = runInNewContext('globalThis', {}) as Record<
      string,
      unknown
    >;
    const { spyOn } = initSpy(
      () => '',
      () => context,
    );
    const original = () => 'real';
    const object = {} as { method: () => string };
    Object.defineProperty(object, 'method', {
      configurable: true,
      enumerable: true,
      get: () => original,
    });

    const spy = spyOn(object, 'method').mockReturnValue('mocked');

    expect(object.method()).toBe('mocked');
    spy.mockRestore();
    expect(object.method).toBe(original);
  });

  it('tracks calls, results and invocationCallOrder', () => {
    const { fn } = initSpy();
    const spy = fn((x: number) => x * 2);

    expect(spy(2)).toBe(4);
    expect(spy(3)).toBe(6);

    expect(spy.mock.calls).toEqual([[2], [3]]);
    expect(spy.mock.results).toEqual([
      { type: 'return', value: 4 },
      { type: 'return', value: 6 },
    ]);
    expect(spy.mock.invocationCallOrder).toHaveLength(2);
    expect(spy.mock.invocationCallOrder[0]!).toBeLessThan(
      spy.mock.invocationCallOrder[1]!,
    );
  });

  it('records throwing results', () => {
    const { fn } = initSpy();
    const spy = fn(() => {
      throw new Error('boom');
    });

    expect(() => spy()).toThrow('boom');
    expect(spy.mock.results[0]!.type).toBe('throw');
  });

  it('keeps results in call order when a mock calls itself', () => {
    const { fn } = initSpy();
    const typesDuringCalls: string[][] = [];
    const depth = fn((n: number): number => {
      typesDuringCalls.push(depth.mock.results.map(({ type }) => type));
      return n > 0 ? depth(n - 1) + 1 : 0;
    });
    const thrower = fn((n: number) => {
      if (n === 0) throw new Error('inner');
      expect(() => thrower(n - 1)).toThrow('inner');
      return 'outer';
    });

    expect(depth(2)).toBe(2);
    expect(thrower(1)).toBe('outer');

    expect(depth.mock.calls).toEqual([[2], [1], [0]]);
    expect(depth.mock.results).toEqual([
      { type: 'return', value: 2 },
      { type: 'return', value: 1 },
      { type: 'return', value: 0 },
    ]);
    expect(typesDuringCalls).toEqual([
      ['incomplete'],
      ['incomplete', 'incomplete'],
      ['incomplete', 'incomplete', 'incomplete'],
    ]);
    expect(thrower.mock.results).toEqual([
      { type: 'return', value: 'outer' },
      { type: 'throw', value: new Error('inner') },
    ]);
  });

  it('keeps settled results in call order when an async mock calls itself', async () => {
    const { fn } = initSpy();
    const depth = fn(async (n: number): Promise<number> =>
      n > 0 ? (await depth(n - 1)) + 1 : 0,
    );

    await expect(depth(2)).resolves.toBe(2);

    expect(depth.mock.settledResults).toEqual([
      { type: 'fulfilled', value: 2 },
      { type: 'fulfilled', value: 1 },
      { type: 'fulfilled', value: 0 },
    ]);
  });

  it('records settled results of a promise with a custom string tag', async () => {
    class TaggedPromise<T> extends Promise<T> {
      override get [Symbol.toStringTag]() {
        return 'TaggedPromise';
      }
    }
    const { fn } = initSpy();
    const spy = fn(() => TaggedPromise.resolve('ok'));

    await spy();

    expect(spy.mock.settledResults).toEqual([
      { type: 'fulfilled', value: 'ok' },
    ]);
  });

  it('observes a returned Promise only once', async () => {
    const { fn, spyOn } = initSpy();
    const promise = Promise.resolve('ok');
    const then = spyOn(promise, 'then');
    const mock = fn(() => promise);

    expect(mock()).toBe(promise);
    expect(then).toHaveBeenCalledTimes(1);
    await promise;
    await Promise.resolve();
    expect(mock.mock.settledResults).toEqual([
      { type: 'fulfilled', value: 'ok' },
    ]);
    expect(then.mock.settledResults).toEqual([
      { type: 'fulfilled', value: undefined },
    ]);
  });

  it('does not inspect a non-Promise return value', () => {
    const { fn } = initSpy();
    const result = {
      get [Symbol.toStringTag]() {
        throw new Error('unexpected tag read');
      },
      get then() {
        throw new Error('unexpected then read');
      },
    };
    const mock = fn(() => result);

    expect(mock()).toBe(result);
    expect(mock.mock.settledResults).toEqual([]);
  });

  it('records settled results of a promise from another realm', async () => {
    const { fn } = initSpy();
    const promise: Promise<number> = runInNewContext('Promise.resolve(42)');
    const mock = fn(() => promise);

    await mock();

    expect(mock.mock.settledResults).toEqual([
      { type: 'fulfilled', value: 42 },
    ]);
  });

  it.each(['then getter', 'then call'])(
    'records a throw when the Promise %s throws',
    (stage) => {
      const { fn } = initSpy();
      const error = new Error(stage);
      const result = Object.defineProperty(Promise.resolve(), 'then', {
        get() {
          if (stage === 'then getter') throw error;
          return () => {
            throw error;
          };
        },
      });
      const mock = fn(() => result);

      expect(mock).toThrow(error);
      expect(mock.mock.results).toEqual([{ type: 'throw', value: error }]);
      expect(mock).not.toHaveReturned();
    },
  );

  it.each(['single', 'project'] as const)(
    'keeps pending results out of a cleared mock (%s)',
    async (scope) => {
      const { fn, clearAllMocks } = initSpy();
      let resolve!: (value: string) => void;
      const promise = new Promise<string>((done) => {
        resolve = done;
      });
      const mock = fn(() => promise);

      mock();
      if (scope === 'single') mock.mockClear();
      else clearAllMocks();
      mock.mockResolvedValueOnce('new');
      await mock();
      resolve('old');
      await promise;

      expect(mock.mock.calls).toEqual([[]]);
      expect(mock.mock.settledResults).toEqual([
        { type: 'fulfilled', value: 'new' },
      ]);
    },
  );

  it('preserves constructor prototypes behind a getter', () => {
    const { spyOn } = initSpy();
    function Original(this: { value: number }, value: number) {
      this.value = value;
    }
    Original.prototype.getValue = function () {
      return this.value;
    };
    const object = {
      get Original() {
        return Original;
      },
    };
    const mock = spyOn(object, 'Original');

    expect(object.Original).toBe(mock);
    const instance = Reflect.construct(object.Original, [42]);

    expect(instance).toBeInstanceOf(Original);
    expect(instance.getValue()).toBe(42);
    expect(mock.mock.results[0]?.value).toBe(instance);
    mock.mockRestore();
    expect(object.Original).toBe(Original);
  });

  it('records the instance as the result of a `new` call', () => {
    const { fn } = initSpy();
    const Mock = fn(function (this: { value?: number }) {
      this.value = 1;
    });

    const instance = new Mock();

    expect(Mock.mock.results).toEqual([{ type: 'return', value: instance }]);
    expect(Mock.mock.results[0]!.value).toBe(instance);
  });

  it('supports permanent and one-time throwing implementations', () => {
    const { fn } = initSpy();
    const spy = fn(() => 'default')
      .mockThrow('permanent')
      .mockThrowOnce('once');

    expect(() => spy()).toThrow('once');
    expect(() => spy()).toThrow('permanent');
    expect(spy.mock.results).toEqual([
      { type: 'throw', value: 'once' },
      { type: 'throw', value: 'permanent' },
    ]);
  });

  it('isMockFunction distinguishes mocks from plain values', () => {
    const { fn, isMockFunction } = initSpy();
    expect(isMockFunction(fn())).toBe(true);
    expect(isMockFunction(() => {})).toBe(false);
    expect(isMockFunction(null)).toBe(false);
  });
});

describe('initSpy once-implementation queue (LIFO-peek vs FIFO-consume)', () => {
  it('pins the intentional divergence between getMockImplementation and dispatch', () => {
    const { fn } = initSpy();
    const baseImpl = () => 'base';
    const spy = fn(baseImpl);
    const onceA = () => 'A';
    const onceB = () => 'B';

    spy.mockImplementationOnce(onceA);
    spy.mockImplementationOnce(onceB);

    // getMockImplementation peeks the LAST queued once-impl (LIFO, spy.ts:62)...
    expect(spy.getMockImplementation()).toBe(onceB);
    // ...but actual dispatch consumes the FIRST queued once-impl (FIFO, spy.ts:143).
    // The two intentionally disagree — this is pinned, not a bug to "fix".
    expect(spy()).toBe('A');

    // After A is consumed, B is both peeked and dispatched.
    expect(spy.getMockImplementation()).toBe(onceB);
    expect(spy()).toBe('B');

    // Queue drained → falls back to the base implementation.
    expect(spy.getMockImplementation()).toBe(baseImpl);
    expect(spy()).toBe('base');
  });
});

describe('initSpy reset semantics', () => {
  it('mockClear resets call state but keeps the implementation', () => {
    const { fn } = initSpy();
    const spy = fn(() => 'impl');

    expect(spy()).toBe('impl');
    expect(spy.mock.calls).toHaveLength(1);

    spy.mockClear();
    expect(spy.mock.calls).toHaveLength(0);
    expect(spy()).toBe('impl');
  });

  it('mockReset clears the once-queue and restores the base implementation', () => {
    const { fn } = initSpy();
    const spy = fn(() => 'base');

    spy.mockImplementation(() => 'override');
    spy.mockImplementationOnce(() => 'once');
    expect(spy()).toBe('once');

    spy.mockReset();
    expect(spy()).toBe('base');
  });

  it('scopes call history, implementations and spy restoration to the creating project', () => {
    let project = 'A';
    const { fn, spyOn, clearAllMocks, resetAllMocks, restoreAllSpies } =
      initSpy(() => project);
    const mock = fn(() => 'base').mockReturnValue('override');
    const target = { method: () => 'original' };
    const spy = spyOn(target, 'method');
    mock();

    project = 'B';
    const other = fn();
    other();
    clearAllMocks();
    resetAllMocks();
    restoreAllSpies();
    expect(other.mock.calls).toHaveLength(0);
    expect(mock.mock.calls).toHaveLength(1);
    expect(mock()).toBe('override');
    expect(target.method).toBe(spy);

    project = 'A';
    const context = mock.mock;
    mock.mockReturnValueOnce('once');
    clearAllMocks();
    expect(context.calls).toEqual([]);
    expect(mock()).toBe('once');
    expect(mock()).toBe('override');
    mock.mockReturnValueOnce('discard');
    resetAllMocks();
    expect(mock.mock.calls).toEqual([]);
    expect(mock()).toBe('base');
    restoreAllSpies();
    expect(target.method).not.toBe(spy);
  });
});

describe('initSpy withImplementation', () => {
  it('does not reinstall a discarded override when an async scope finishes after reset', async () => {
    const { fn, resetAllMocks } = initSpy();
    const mock = fn(() => 'base').mockReturnValue('old override');
    await mock.withImplementation(
      () => 'temporary',
      async () => {
        expect(mock()).toBe('temporary');
        resetAllMocks();
        await Promise.resolve();
      },
    );
    expect(mock()).toBe('base');
  });

  it('restores the implementation after a synchronous callback throws', () => {
    const { fn } = initSpy();
    const spy = fn(() => 'original');
    spy.mockImplementationOnce(() => 'once');

    expect(() =>
      spy.withImplementation(
        () => 'temporary',
        () => {
          expect(spy()).toBe('temporary');
          throw new Error('sync failure');
        },
      ),
    ).toThrow('sync failure');

    expect(spy()).toBe('once');
    expect(spy()).toBe('original');
  });

  it('restores the implementation after an asynchronous callback rejects', async () => {
    const { fn } = initSpy();
    const spy = fn(() => 'original');
    spy.mockImplementationOnce(() => 'once');

    await expect(
      spy.withImplementation(
        () => 'temporary',
        async () => {
          expect(spy()).toBe('temporary');
          throw new Error('async failure');
        },
      ),
    ).rejects.toThrow('async failure');

    expect(spy()).toBe('once');
    expect(spy()).toBe('original');
  });

  it('keeps the temporary implementation until a cross-realm Promise resolves', async () => {
    const callbackPromise: Promise<void> = runInNewContext('Promise.resolve()');
    expect(callbackPromise).not.toBeInstanceOf(Promise);

    const { fn } = initSpy();
    const spy = fn(() => 'original');
    spy.mockImplementationOnce(() => 'once');

    const withImplReturn = spy.withImplementation(
      () => 'temporary',
      () => callbackPromise,
    );

    expect(spy()).toBe('temporary');
    await withImplReturn;
    expect(spy()).toBe('once');
    expect(spy()).toBe('original');
  });

  it('returns the VM mock after an asynchronous withImplementation callback', async () => {
    const context: typeof globalThis = runInNewContext('globalThis');
    const { fn } = initSpy(
      () => '',
      () => context,
    );
    const spy = fn(() => 'original');

    const result = spy.withImplementation(
      () => 'temporary',
      () => Promise.resolve(),
    );

    expect(result).toBeInstanceOf(context.Promise);
    expect(await result).toBe(spy);
  });
});

describe('custom bulk mock cleanup', () => {
  it('only dispatches cleanup for the corresponding pending state', () => {
    const { fn, clearAllMocks, resetAllMocks } = initSpy();
    const mock = fn(() => 'initial');
    const clear = mock.mockClear;
    const reset = mock.mockReset;
    const hooks: string[] = [];
    mock.mockClear = () => {
      hooks.push('clear');
      return clear();
    };
    mock.mockReset = () => {
      hooks.push('reset');
      return reset();
    };

    expect(mock.mock.calls).toEqual([]);
    expect(mock.getMockImplementation()).toBeDefined();
    clearAllMocks();
    resetAllMocks();
    expect(hooks).toEqual([]);

    mock.mockReturnValueOnce('once');
    clearAllMocks();
    expect(hooks).toEqual([]);
    resetAllMocks();
    // The default mockReset also delegates to the mock's mockClear.
    expect(hooks).toEqual(['reset', 'clear']);
    expect(mock()).toBe('initial');
    clearAllMocks();
    clearAllMocks();
    resetAllMocks();
    expect(hooks).toEqual(['reset', 'clear', 'clear']);
  });

  it('keeps native history arrays live until cleanup, even when read before a call', () => {
    const { fn, clearAllMocks } = initSpy();
    const mock = fn();
    const beforeClear = mock.mock.contexts;
    clearAllMocks();
    const afterClear = mock.mock.contexts;
    const receiver = {};
    mock.call(receiver);
    expect(beforeClear).toEqual([]);
    expect(afterClear).toEqual([receiver]);
  });

  it('skips a later mock that an earlier hook has already cleared', () => {
    const { fn, clearAllMocks } = initSpy();
    const first = fn();
    const later = fn();
    const clearLater = later.mockClear;
    let calls = 0;
    later.mockClear = () => {
      calls++;
      return clearLater();
    };
    first.mockClear = () => {
      clearLater();
      return first;
    };
    later();
    first();
    clearAllMocks();
    expect(calls).toBe(0);
  });

  it('runs hooks in creation order and stops at a thrown error', () => {
    const { fn, clearAllMocks } = initSpy();
    const first = fn();
    const custom = fn();
    const last = fn();
    first();
    custom();
    last();
    const original = custom.mockClear;
    let reads = 0;
    Object.defineProperty(custom, 'mockClear', {
      configurable: true,
      get() {
        reads++;
        return function () {
          expect(first.mock.calls).toHaveLength(0);
          expect(custom.mock.calls).toHaveLength(1);
          expect(last.mock.calls).toHaveLength(1);
          throw new Error('stop here');
        };
      },
    });

    expect(reads).toBe(0);
    expect(clearAllMocks).toThrow('stop here');
    expect(reads).toBe(1);
    expect(last.mock.calls).toHaveLength(1);
    Object.defineProperty(custom, 'mockClear', { value: original });
    clearAllMocks();
    expect(custom.mock.calls).toHaveLength(0);
    expect(last.mock.calls).toHaveLength(0);
  });

  it('keeps a custom helper copied into a VM after the host helper is restored', () => {
    const realm: typeof globalThis = runInNewContext('globalThis');
    const { fn, clearAllMocks } = initSpy(undefined, () => realm);
    const implementation = () => 1;
    let restoreHost!: () => void;
    let clears = 0;
    Object.defineProperty(implementation, 'mockClear', {
      configurable: true,
      set(original: () => unknown) {
        Object.defineProperty(this, 'mockClear', {
          configurable: true,
          value() {
            clears++;
            return original();
          },
        });
        restoreHost = () =>
          Object.defineProperty(this, 'mockClear', { value: original });
      },
    });
    const mock = fn(implementation);
    mock();
    restoreHost();
    clearAllMocks();
    expect(clears).toBe(1);
    expect(mock.mock.calls).toHaveLength(0);
  });

  it('observes a deleted helper when the corresponding operation runs', () => {
    const { fn, clearAllMocks, resetAllMocks } = initSpy();
    const mock = fn();
    const reset = mock.mockReset;
    Reflect.deleteProperty(mock, 'mockReset');
    clearAllMocks();
    resetAllMocks();
    mock.mockReturnValueOnce(1);
    expect(resetAllMocks).toThrow(TypeError);
    mock.mockReset = reset;
    resetAllMocks();
  });

  it('picks up later mocks first used or created by a cleanup hook', () => {
    const { fn, clearAllMocks } = initSpy();
    const earlier = fn();
    const custom = fn();
    const later = fn();
    let nestedCalls = 0;
    custom.mockClear = () => {
      earlier();
      later();
      const nested = fn();
      nested.mockClear = () => {
        nestedCalls++;
        return nested;
      };
      nested();
      return custom;
    };

    custom();
    clearAllMocks();
    expect(earlier.mock.calls).toHaveLength(1);
    expect(later.mock.calls).toHaveLength(0);
    expect(nestedCalls).toBe(1);
  });

  it('visits a newly used mock once in each nested cleanup', () => {
    const { fn, clearAllMocks, resetAllMocks } = initSpy();
    const first = fn();
    const configured = fn().mockReturnValueOnce(1);
    const later = fn();
    const clearFirst = first.mockClear;
    const resetConfigured = configured.mockReset;
    const calls: string[] = [];
    first.mockClear = () => {
      clearFirst();
      resetAllMocks();
      return first;
    };
    configured.mockReset = () => {
      later.mockReturnValue(1);
      later();
      return resetConfigured();
    };
    later.mockClear = () => {
      calls.push('clear');
      return later;
    };
    later.mockReset = () => {
      calls.push('reset');
      return later;
    };

    first();
    clearAllMocks();
    expect(calls).toEqual(['reset', 'clear']);
  });

  it('honors overrides through the native mock prototype constructor', () => {
    const { fn, clearAllMocks } = initSpy();
    const mock = fn();
    const alias: typeof mock = mock.prototype.constructor;
    let clears = 0;
    alias.mockClear = () => {
      clears++;
      return mock;
    };
    mock();
    clearAllMocks();
    expect(clears).toBe(1);
  });

  it('skips an untouched spy on Set size', () => {
    const { spyOn, clearAllMocks } = initSpy();
    const size = spyOn(Set.prototype, 'size', 'get');
    const original = size.mockClear;
    let clears = 0;
    size.mockClear = () => {
      clears++;
      return original();
    };
    try {
      clearAllMocks();
    } finally {
      size.mockClear = original;
      size.mockRestore();
    }
    expect(clears).toBe(0);
  });

  it('does not invoke a user-defined sort while ordering cleanup hooks', () => {
    const { fn, spyOn, clearAllMocks } = initSpy();
    const mock = fn();
    mock();
    const sort = spyOn(Array.prototype, 'sort').mockImplementation(() => {
      throw new Error('unexpected sort');
    });
    try {
      clearAllMocks();
    } finally {
      sort.mockRestore();
    }
    expect(mock.mock.calls).toHaveLength(0);
  });

  it('keeps its bookkeeping out of calls to a spied Set method', () => {
    const { spyOn, clearAllMocks } = initSpy();
    const add = spyOn(Set.prototype, 'add');
    try {
      new Set().add(1);
      clearAllMocks();
      expect(add.mock.calls).toHaveLength(0);
    } finally {
      add.mockRestore();
    }
  });

  it('only invokes overrides in the active project', () => {
    let project = 'a';
    const { fn, resetAllMocks } = initSpy(() => project);
    const a = fn();
    let resets = 0;
    a.mockReset = () => {
      resets++;
      return a;
    };
    a();
    project = 'b';
    const b = fn();
    b();
    resetAllMocks();
    expect(b.mock.calls).toHaveLength(0);
    expect(resets).toBe(0);
    project = 'a';
    resetAllMocks();
    expect(resets).toBe(1);
  });
});

describe('initSpy spyOn', () => {
  it('restores spies without resetting mock implementations or call history', () => {
    const { fn, spyOn, restoreAllSpies } = initSpy();
    const mock = fn().mockReturnValue('mocked');
    const object = { method: () => 'original' };
    const spy = spyOn(object, 'method').mockReturnValue('spied');

    expect(mock()).toBe('mocked');
    expect(object.method()).toBe('spied');

    restoreAllSpies();

    expect(mock()).toBe('mocked');
    expect(mock.mock.calls).toEqual([[], []]);
    expect(object.method()).toBe('original');
    expect(spy.mock.calls).toEqual([[]]);

    object.method = () => 'changed';
    restoreAllSpies();
    expect(object.method()).toBe('changed');
  });

  it('replaces a method while preserving original behavior and restores it', () => {
    const { spyOn } = initSpy();
    const obj = { greet: () => 'hi' };
    const original = obj.greet;

    const spy = spyOn(obj, 'greet');
    expect(obj.greet).not.toBe(original);
    expect(obj.greet()).toBe('hi');
    expect(spy.mock.calls).toHaveLength(1);

    spy.mockRestore();
    expect(obj.greet).toBe(original);
  });

  it('unregisters only the individually restored property of a target', () => {
    const { spyOn, restoreAllSpies } = initSpy();
    const original = () => 'original';
    const replacement = () => 'replacement';
    const target = { read: original, write: original };
    const read = spyOn(target, 'read');
    spyOn(target, 'write');

    read.mockRestore();
    target.read = replacement;
    target.write = replacement;
    restoreAllSpies();

    expect(target.read).toBe(replacement);
    expect(target.write).toBe(original);
  });

  it('spies on a method with a symbol key', () => {
    const { spyOn, restoreAllSpies } = initSpy();
    const key = Symbol('read');
    const original = () => 'original';
    const obj = { [key]: original };

    const spy = spyOn(obj, key);
    expect(obj[key]()).toBe('original');
    spy.mockReturnValue('mocked');
    expect(obj[key]()).toBe('mocked');
    expect(spy.mock.calls).toHaveLength(2);
    expect(spy.getMockName()).toBe('Symbol(read)');
    expect(spyOn(obj, key)).toBe(spy);

    restoreAllSpies();
    expect(obj[key]).toBe(original);
  });

  it('returns the existing mock when the method is already mocked', () => {
    const { spyOn } = initSpy();
    const obj = { greet: () => 'hi' };
    const spy1 = spyOn(obj, 'greet');
    const spy2 = spyOn(obj, 'greet');
    expect(spy2).toBe(spy1);
  });

  it('spies on a getter accessor', () => {
    const { spyOn } = initSpy();
    let backing = 1;
    let reads = 0;
    const obj = {} as { val: number };
    Object.defineProperty(obj, 'val', {
      configurable: true,
      get() {
        reads++;
        return backing;
      },
      set(next: number) {
        backing = next;
      },
    });

    const getSpy = spyOn(obj, 'val', 'get');
    expect(reads).toBe(0);
    void obj.val;
    expect(reads).toBe(1);
    expect(getSpy.mock.calls).toHaveLength(1);
  });

  it.for([
    ['get', false],
    ['set', false],
    ['get', true],
    ['set', true],
  ] as const)(
    'restores both accessors (first %s, deleted %s)',
    ([first, deleted]) => {
      const { spyOn, restoreAllSpies } = initSpy();
      const target = {
        stored: 1,
        get value() {
          return this.stored;
        },
        set value(next: number) {
          this.stored = next;
        },
      };
      const original = Object.getOwnPropertyDescriptor(target, 'value');
      spyOn(target, 'value', first);
      spyOn(target, 'value', first === 'get' ? 'set' : 'get');
      if (deleted) expect(Reflect.deleteProperty(target, 'value')).toBe(true);

      restoreAllSpies();

      expect(Object.getOwnPropertyDescriptor(target, 'value')).toEqual(
        original,
      );
    },
  );

  it.each([true, false])(
    'restores inherited accessors independently (configurable: %s)',
    (configurable) => {
      const { spyOn, restoreAllSpies } = initSpy();
      class Target {
        stored = 0;
        get value() {
          return this.stored;
        }
        set value(next: number) {
          this.stored = next;
        }
      }
      Object.defineProperty(Target.prototype, 'value', { configurable });
      const original = Object.getOwnPropertyDescriptor(
        Target.prototype,
        'value',
      );
      const target = new Target();
      const getter = spyOn(target, 'value', 'get');
      const setter = spyOn(target, 'value', 'set');

      expect(target.value).toBe(0);
      expect(getter).toHaveBeenCalledTimes(1);
      expect(
        Object.getOwnPropertyDescriptor(Target.prototype, 'value'),
      ).toEqual(original);
      getter.mockRestore();
      target.value = 2;
      expect(setter).toHaveBeenCalledWith(2);
      expect(target.value).toBe(2);
      expect(getter).not.toHaveBeenCalled();

      restoreAllSpies();
      expect(Object.hasOwn(target, 'value')).toBe(false);
    },
  );

  it('does not redefine a non-configurable own accessor', () => {
    const { spyOn } = initSpy();
    const target = {
      get value() {
        return 1;
      },
    };
    Object.defineProperty(target, 'value', { configurable: false });
    expect(() => spyOn(target, 'value', 'get')).toThrow(TypeError);
    expect(target.value).toBe(1);
  });

  it('restores the spy via Symbol.dispose', () => {
    if (!Symbol.dispose) return;
    const { spyOn } = initSpy();
    const obj = { greet: () => 'hi' };
    const original = obj.greet;

    const spy = spyOn(obj, 'greet');
    expect(obj.greet).not.toBe(original);
    (spy as unknown as Record<symbol, () => void>)[Symbol.dispose]!();
    expect(obj.greet).toBe(original);
  });
});

describe('initSpy spyOn on objects that report no property descriptor', () => {
  const hideDescriptors = <T extends object>(target: T): T =>
    new Proxy(target, { getOwnPropertyDescriptor: () => undefined });

  it('records calls and returns the original result', () => {
    const { spyOn } = initSpy();
    const proxy = hideDescriptors({
      greet: (name: string) => `hi ${name}`,
    });

    const spy = spyOn(proxy, 'greet');
    expect(proxy.greet).toBe(spy);
    expect(proxy.greet('a')).toBe('hi a');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith('a');
  });

  it('returns the existing spy when spying on the same property again', () => {
    const { spyOn } = initSpy();
    const proxy = hideDescriptors({ greet: () => 'hi' });

    const spy = spyOn(proxy, 'greet');
    expect(spyOn(proxy, 'greet')).toBe(spy);
    proxy.greet();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('supports mockReturnValue and mockImplementation', () => {
    const { spyOn } = initSpy();
    const proxy = hideDescriptors({ greet: (): string => 'hi' });
    const spy = spyOn(proxy, 'greet');

    spy.mockReturnValue('returned');
    expect(proxy.greet()).toBe('returned');
    spy.mockImplementation(() => 'implemented');
    expect(proxy.greet()).toBe('implemented');
    expect(spy).toHaveBeenCalledTimes(2);

    spy.mockReset();
    expect(proxy.greet()).toBe('hi');
    expect(proxy.greet).toBe(spy);
  });

  it('puts the original method back on mockRestore', () => {
    const { spyOn } = initSpy();
    const original = () => 'hi';
    const target = { greet: original };
    const proxy = hideDescriptors(target);

    const spy = spyOn(proxy, 'greet');
    spy.mockImplementation(() => 'mock');
    expect(proxy.greet()).toBe('mock');

    spy.mockRestore();
    expect(proxy.greet).toBe(original);
    expect(proxy.greet()).toBe('hi');
    expect(Object.hasOwn(target, 'greet')).toBe(true);

    // Spying again after a restore installs a fresh, working spy.
    const again = spyOn(proxy, 'greet');
    expect(again).not.toBe(spy);
    proxy.greet();
    expect(again).toHaveBeenCalledTimes(1);
    again.mockRestore();
    expect(proxy.greet).toBe(original);
  });

  it('puts the original method back on restoreAllSpies', () => {
    const { spyOn, restoreAllSpies } = initSpy();
    const original = () => 'hi';
    const proxy = hideDescriptors({ greet: original });

    const spy = spyOn(proxy, 'greet');
    spy.mockImplementation(() => 'mock');
    expect(proxy.greet()).toBe('mock');

    restoreAllSpies();
    expect(proxy.greet).toBe(original);
    expect(proxy.greet()).toBe('hi');
  });

  it('records calls to a method the Proxy target inherits', () => {
    const { spyOn } = initSpy();
    const target = Object.create({
      greet: () => 'proto',
    }) as { greet: () => string };
    const proxy = hideDescriptors(target);

    const spy = spyOn(proxy, 'greet');
    expect(proxy.greet()).toBe('proto');
    expect(spy).toHaveBeenCalledTimes(1);

    spy.mockRestore();
    expect(proxy.greet()).toBe('proto');
    expect(Object.hasOwn(target, 'greet')).toBe(false);
  });

  it('supports symbol keys', () => {
    const { spyOn } = initSpy();
    const key = Symbol('greet');
    const original = () => 'hi';
    const proxy = hideDescriptors({ [key]: original });

    const spy = spyOn(proxy, key);
    expect(proxy[key]()).toBe('hi');
    expect(spy).toHaveBeenCalledTimes(1);

    spy.mockRestore();
    expect(proxy[key]).toBe(original);
  });

  it('restores an inherited method without leaving an own property', () => {
    const { spyOn, restoreAllSpies } = initSpy();
    const proto = {
      greet() {
        return 'hi';
      },
    };
    const child: { greet: () => string } = Object.create(proto);

    const spy = spyOn(child, 'greet');
    expect(child.greet()).toBe('hi');
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    expect(child.greet()).toBe('hi');
    expect(Object.prototype.hasOwnProperty.call(child, 'greet')).toBe(false);

    class Target {
      greet() {
        return 'cls';
      }
    }
    const instance = new Target();
    const classSpy = spyOn(instance, 'greet');
    expect(instance.greet()).toBe('cls');
    expect(classSpy).toHaveBeenCalledTimes(1);
    restoreAllSpies();
    expect(instance.greet()).toBe('cls');
    expect(Object.prototype.hasOwnProperty.call(instance, 'greet')).toBe(false);
  });

  it("records calls to happy-dom's style.setProperty and restores it", async () => {
    const { Window } = await import('happy-dom');
    const window = new Window();
    try {
      const { spyOn } = initSpy();
      const style = window.document.documentElement.style;

      const spy = spyOn(style, 'setProperty');
      style.setProperty('--a', '1');
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith('--a', '1');
      expect(style.getPropertyValue('--a')).toBe('1');

      spy.mockRestore();
      expect(typeof style.setProperty).toBe('function');
      style.setProperty('--b', '2');
      expect(style.getPropertyValue('--b')).toBe('2');
    } finally {
      await window.happyDOM.close();
    }
  });

  it('restores an inherited method when the Proxy refuses deletion', () => {
    const proto = {
      greet() {
        return 'hi';
      },
    };
    const createNonDeletingProxy = () =>
      new Proxy(Object.create(proto) as { greet: () => string }, {
        getOwnPropertyDescriptor: () => undefined,
        deleteProperty: () => false,
      });

    const { spyOn, restoreAllSpies, isMockFunction } = initSpy();
    const proxy = createNonDeletingProxy();

    // Mocking twice with a wrapper calling the original must not recurse.
    for (let i = 0; i < 2; i++) {
      const original = proxy.greet.bind(proxy);
      const spy = spyOn(proxy, 'greet').mockImplementation(() => original());
      expect(proxy.greet()).toBe('hi');
      expect(spy).toHaveBeenCalledTimes(1);
      spy.mockRestore();
      expect(proxy.greet).not.toBe(spy);
      expect(isMockFunction(proxy.greet)).toBe(false);
    }

    // Repeated restore of an already-restored spy must not clobber a newer spy.
    const first = spyOn(proxy, 'greet').mockReturnValue('first');
    first.mockRestore();
    const second = spyOn(proxy, 'greet').mockReturnValue('second');
    first.mockRestore();
    expect(proxy.greet).toBe(second);
    expect(proxy.greet()).toBe('second');

    restoreAllSpies();
    expect(proxy.greet).not.toBe(second);
    expect(isMockFunction(proxy.greet)).toBe(false);
    expect(proxy.greet()).toBe('hi');

    // VM-realm spies install realmSpy (entry.mock), not the host proxy.
    const context = runInNewContext('globalThis', {}) as Record<
      string,
      unknown
    >;
    const vmSpy = initSpy(
      () => '',
      () => context,
    );
    const vmProxy = createNonDeletingProxy();
    const realmSpy = vmSpy.spyOn(vmProxy, 'greet').mockReturnValue('vm');
    expect(vmProxy.greet()).toBe('vm');
    realmSpy.mockRestore();
    expect(vmProxy.greet).not.toBe(realmSpy);
    expect(vmSpy.isMockFunction(vmProxy.greet)).toBe(false);
    expect(vmProxy.greet()).toBe('hi');
  });

  it('keeps an inherited fresh-closure getter intact when restoring a hidden-descriptor Proxy', () => {
    const { spyOn } = initSpy();
    const proto = {
      get method() {
        return () => 'hi';
      },
    };
    const target = Object.create(proto) as { method: () => string };
    const proxy = hideDescriptors(target);

    const spy = spyOn(proxy, 'method');
    expect(proxy.method()).toBe('hi');
    expect(spy).toHaveBeenCalledTimes(1);

    spy.mockRestore();
    expect(Object.hasOwn(target, 'method')).toBe(false);
    expect(proxy.method()).toBe('hi');
  });

  it("restores happy-dom's localStorage.getItem across repeated mocks that call the original", async () => {
    const { Window } = await import('happy-dom');
    const window = new Window();
    try {
      const { spyOn, isMockFunction } = initSpy();
      const { localStorage } = window;

      for (let i = 0; i < 2; i++) {
        const original = localStorage.getItem.bind(localStorage);
        const spy = spyOn(localStorage, 'getItem').mockImplementation((key) =>
          original(key),
        );
        expect(localStorage.getItem('theme')).toBeNull();
        expect(spy).toHaveBeenCalledTimes(1);
        spy.mockRestore();
        expect(localStorage.getItem).not.toBe(spy);
        expect(isMockFunction(localStorage.getItem)).toBe(false);
      }
    } finally {
      await window.happyDOM.close();
    }
  });
});

describe('initSpy spyOn and inherited getters', () => {
  it('does not read an inherited getter again before installing the spy', () => {
    const { spyOn } = initSpy();
    let reads = 0;
    const implementations = [() => 'first', () => 'second', () => 'third'];
    const proto = {
      get method() {
        return implementations[reads++];
      },
    };
    const instance = Object.create(proto) as { method: () => string };

    const spy = spyOn(instance, 'method');
    // tinyspy reads the getter once to find the implementation and once more
    // to install the spy, matching the behavior before this change.
    expect(reads).toBe(2);
    expect(instance.method()).toBe('third');
    expect(spy).toHaveBeenCalledTimes(1);

    spy.mockRestore();
    expect(Object.hasOwn(instance, 'method')).toBe(false);
  });
});

describe('initSpy class implementations', () => {
  class Client {
    status = 'client';
    constructor(readonly url: string) {}
    connect() {
      return `client ${this.url}`;
    }
  }

  class FakeClient {
    status = 'fake';
    constructor(readonly url: string) {}
    connect() {
      return `fake ${this.url}`;
    }
  }

  const unrelated = { ok: true };
  class Redirect {
    constructor() {
      return unrelated;
    }
  }

  it('constructs mocked and spied classes, supports once/withImplementation, and handles throws and bare calls', () => {
    const { fn, spyOn } = initSpy();

    // Direct fn(Class), call recording, and bare call rejection.
    const MockClient = fn(Client);
    const client = new MockClient('/a');
    expect(client.status).toBe('client');
    expect(client.connect()).toBe('client /a');
    expect(client).toBeInstanceOf(MockClient);
    expect(client).toBeInstanceOf(Client);
    expect(MockClient.mock.calls).toEqual([['/a']]);
    expect(MockClient.mock.instances).toEqual([client]);
    expect(MockClient.mock.contexts).toEqual([client]);
    expect(MockClient.mock.results).toEqual([
      { type: 'return', value: client },
    ]);
    expect(() =>
      // @ts-expect-error class mocks require new
      MockClient('/a'),
    ).toThrow(TypeError);

    // spyOn override, reset, and restore.
    const api = { Client };
    const spy = spyOn(api, 'Client');
    expect(new api.Client('/a').connect()).toBe('client /a');
    spy.mockImplementation(FakeClient);
    const fake = new api.Client('/b');
    expect(fake.connect()).toBe('fake /b');
    expect(fake).toBeInstanceOf(api.Client);
    spy.mockReset();
    expect(new api.Client('/c').connect()).toBe('client /c');
    spy.mockRestore();
    expect(api.Client).toBe(Client);

    // Once, withImplementation, fallback initializer, and instance isolation.
    const fallback = fn(function (this: { status: string }) {
      this.status = 'function';
    } as (url: string) => any);
    fallback.mockImplementationOnce(Client);
    const onceInst = new fallback('/a');
    let scopedInst!: FakeClient;
    fallback.withImplementation(FakeClient, () => {
      scopedInst = new fallback('/b');
    });
    const fnInst = new fallback('/c');
    fallback.mockReset();
    expect(onceInst.connect()).toBe('client /a');
    expect(onceInst).toBeInstanceOf(Client);
    expect(onceInst).toBeInstanceOf(fallback);
    expect(scopedInst.connect()).toBe('fake /b');
    expect(fnInst.status).toBe('function');
    expect(fnInst).not.toHaveProperty('connect');
    expect(fnInst).not.toBeInstanceOf(FakeClient);

    // Assigned prototype stays untouched, constructor throws record, custom Symbol.hasInstance is skipped, non-class object returns pass through.
    const assigned = fn();
    assigned.prototype = Client.prototype;
    assigned.mockImplementation(FakeClient);
    expect(new assigned('/a').connect()).toBe('fake /a');
    expect(new Client('/a').connect()).toBe('client /a');
    expect(Object.getPrototypeOf(Client.prototype)).toBe(Object.prototype);

    const boom = new Error('refused');
    const Throwing = fn(
      class {
        constructor() {
          throw boom;
        }
      },
    );
    expect(() => new Throwing()).toThrow(boom);
    expect(Throwing.mock.results).toEqual([{ type: 'throw', value: boom }]);

    class Strict {
      status = 'strict';
      static [Symbol.hasInstance](): boolean {
        throw new Error('unexpected instanceof');
      }
    }
    const MockStrict = fn().mockImplementation(Strict);
    expect(new MockStrict().status).toBe('strict');
    expect(new MockStrict()).toBeInstanceOf(MockStrict);
    expect(new (fn(Strict))().status).toBe('strict');

    const plain = { url: '/p' };
    expect(new (fn(() => plain))()).toBe(plain);
    expect(new (fn().mockReturnValue(plain))()).toBe(plain);
  });

  it('supports subclass super calls, relinking, and preserves instanceof on earlier instances', () => {
    const { fn } = initSpy();
    const Mock = fn(Client);
    class RetryClient extends Mock {
      override connect() {
        return `retry ${super.connect()}`;
      }
    }

    const first = new RetryClient('/a');
    expect(first.connect()).toBe('retry client /a');
    Mock.mockImplementationOnce(FakeClient);
    const second = new RetryClient('/b');
    new Mock('/c');
    Mock.mockReset();
    new Mock('/d');

    expect(second.connect()).toBe('retry fake /b');
    expect(first).toBeInstanceOf(RetryClient);
    expect(first).toBeInstanceOf(Mock);
    expect(second).toBeInstanceOf(RetryClient);
    expect(second).toBeInstanceOf(Mock);
    expect(new FakeClient('/e')).not.toBeInstanceOf(Mock);
    expect(new RetryClient('/f').connect()).toBe('retry client /f');

    Mock.mockImplementationOnce(Redirect as unknown as typeof Client);
    const returned = new RetryClient('/g');
    expect(returned).toBe(unrelated);
    expect(returned).not.toBeInstanceOf(RetryClient);
    expect(returned).not.toBeInstanceOf(Mock);
    expect(first).toBeInstanceOf(Mock);
    expect(second).toBeInstanceOf(Mock);

    // Unlinks subclass back to Mock.prototype when overridden by a plain function.
    Mock.mockImplementationOnce(function (this: Client) {
      this.status = 'init';
    });
    const initialized = new RetryClient('/h');
    expect(initialized.status).toBe('init');
    expect(initialized.connect()).toBe('retry client undefined');
  });

  it('delegates to nested mocks in FIFO order, guards cycles, and excludes unrelated return values', () => {
    const { fn, spyOn } = initSpy();

    // Nested spied class via original implementation.
    const api = { Client };
    const inner = spyOn(api, 'Client');
    const outer = fn().mockImplementation(api.Client);
    const built = new outer('/a') as Client;
    expect(built).toBeInstanceOf(Client);
    expect(built).toBeInstanceOf(api.Client);
    expect(built).toBeInstanceOf(outer);
    expect(built.connect()).toBe('client /a');
    expect(inner.mock.instances).toEqual([built]);
    expect(outer.mock.instances).toEqual([built]);

    // Mixed once-implementations in both orders (class->fn and fn->class).
    const classFirst = fn()
      .mockImplementationOnce(Client)
      .mockImplementationOnce(function (this: { status?: string }) {
        this.status = 'offline';
      });
    const outerClassFirst = fn().mockImplementation(classFirst);
    const first = new outerClassFirst('/a') as Client;
    const second = new outerClassFirst('/b') as { status?: string };
    expect(first).toBeInstanceOf(Client);
    expect(first).toBeInstanceOf(outerClassFirst);
    expect(second.status).toBe('offline');
    expect(second).toBeInstanceOf(outerClassFirst);
    expect(second).not.toBeInstanceOf(Client);
    expect(outerClassFirst.mock.instances).toEqual([first, second]);

    const plain = { status: 'plain' };
    const fnFirst = fn()
      .mockImplementationOnce(() => plain)
      .mockImplementationOnce(Client);
    const outerFnFirst = fn().mockImplementation(fnFirst);
    const plainRes = new outerFnFirst('/c');
    const classRes = new outerFnFirst('/d') as Client;
    expect(plainRes).toBe(plain);
    expect(plainRes).not.toBeInstanceOf(outerFnFirst);
    expect(classRes).toBeInstanceOf(Client);
    expect(classRes).toBeInstanceOf(outerFnFirst);
    expect(fnFirst.mock.results).toEqual([
      { type: 'return', value: plain },
      { type: 'return', value: classRes },
    ]);

    // Cyclic mock references do not overflow.
    const a = fn();
    const b = fn().mockImplementation(() => ({ done: true }));
    a.mockImplementation(b);
    b.mockImplementationOnce(() => ({ ok: true })).mockImplementationOnce(a);
    expect(new a()).toEqual({ ok: true });
    expect(new a()).toEqual({ done: true });

    // Unrelated object returned by nested class mock is not marked instanceof outer.
    for (const innerRedirect of [
      fn(Redirect),
      fn().mockImplementation(Redirect),
    ]) {
      const outerRedirect = fn().mockImplementation(innerRedirect);
      const res = new outerRedirect();
      expect(res).toBe(unrelated);
      expect(res).not.toBeInstanceOf(innerRedirect);
      expect(res).not.toBeInstanceOf(outerRedirect);
    }
  });

  it('evaluates getter-backed spied constructors at most once, skips overrides, and records getter throws', () => {
    const { fn, spyOn } = initSpy();

    let fnReads = 0;
    const fnApi = {
      get Original() {
        fnReads++;
        return function Original() {};
      },
    };
    spyOn(fnApi, 'Original');
    const outerFn = fn().mockImplementation(fnApi.Original);
    fnReads = 0;
    new outerFn();
    expect(fnReads).toBe(1);

    let classReads = 0;
    let fail = false;
    const failure = new Error('unavailable');
    const classApi = {
      get Client() {
        classReads++;
        if (fail) throw failure;
        return Client;
      },
    };
    const inner = spyOn(classApi, 'Client');
    const outer = fn().mockImplementation(classApi.Client);
    classReads = 0;
    expect((new outer('/g') as Client).connect()).toBe('client /g');
    expect(classReads).toBe(1);

    fail = true;
    expect(() => new outer('/err')).toThrow(failure);
    expect(classReads).toBe(2);
    expect(inner.mock.results[1]).toEqual({ type: 'throw', value: failure });
    expect(outer.mock.results[1]).toEqual({ type: 'throw', value: failure });

    inner.mockImplementation(FakeClient);
    expect(new classApi.Client('/h').connect()).toBe('fake /h');
    expect(classReads).toBe(2);
  });

  it('constructs built-in classes and preserves Object argument and subclass semantics', async () => {
    const { fn, spyOn } = initSpy();

    expect(new (fn(Map))([['key', 1]]).get('key')).toBe(1);
    const MockPromise = fn(Promise);
    await expect(
      new MockPromise((resolve) => resolve(1)).then((v) => v),
    ).resolves.toBe(1);
    expect(MockPromise).toHaveBeenCalledTimes(1);
    const intl = { ListFormat: Intl.ListFormat };
    spyOn(intl, 'ListFormat');
    expect(new intl.ListFormat('en').format(['a', 'b'])).toBe('a and b');

    const MockObject = fn(Object);
    const value = { id: 1 };
    expect(new MockObject(value)).toBe(value);
    expect(value).toBeInstanceOf(MockObject);

    const boxed = new MockObject(1);
    expect(boxed).toBeInstanceOf(Number);
    expect(boxed).toBeInstanceOf(MockObject);
    expect(boxed.valueOf()).toBe(1);

    const empty = new (MockObject as unknown as typeof Object)();
    expect(Object.getPrototypeOf(empty)).toBe(Object.prototype);
    expect(empty).toBeInstanceOf(MockObject);
    expect(Object.getPrototypeOf(new MockObject(undefined))).toBe(
      Object.prototype,
    );

    const nullProto = Object.create(null);
    expect(new MockObject(nullProto)).toBe(nullProto);
    expect(nullProto).not.toBeInstanceOf(MockObject);

    class SubObject extends MockObject {}
    const sub = new SubObject(value);
    expect(sub).not.toBe(value);
    expect(sub).toBeInstanceOf(SubObject);
    expect(sub).toBeInstanceOf(MockObject);

    const context = runInNewContext('globalThis', {}) as Record<
      string,
      unknown
    >;
    const vmValue = runInNewContext('({ id: 2 })', context);
    expect(new (fn(context.Object as typeof Object))(vmValue)).toBe(vmValue);
  });

  it('observes mocked Promise subclasses with Symbol.species without recursing or suppressing independent mocks', async () => {
    const { fn, spyOn } = initSpy();
    const MockPromise = fn(Promise);
    const withSpecies = (Base: typeof MockPromise) =>
      class<T> extends Base<T> {
        static override get [Symbol.species]() {
          return this;
        }
      };

    const SubPromise = withSpecies(MockPromise);
    const fulfilled = new SubPromise<number>((resolve) => resolve(1));
    expect(fulfilled).toBeInstanceOf(SubPromise);
    expect(fulfilled).toBeInstanceOf(MockPromise);
    expect(MockPromise).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    expect(MockPromise.mock.settledResults).toEqual([
      { type: 'fulfilled', value: 1 },
    ]);

    const derived = fulfilled.then((value) => value + 1);
    expect(derived).toBeInstanceOf(SubPromise);
    expect(MockPromise).toHaveBeenCalledTimes(2);
    await expect(derived).resolves.toBe(2);

    const failure = new Error('rejected');
    const rejected = new SubPromise<number>((_, reject) => reject(failure));
    const rejectedIndex = MockPromise.mock.calls.length - 1;
    await Promise.resolve();
    expect(MockPromise.mock.settledResults[rejectedIndex]).toEqual({
      type: 'rejected',
      value: failure,
    });
    await expect(rejected).rejects.toThrow(failure);

    // Returning an existing SubPromise from another mock skips synthetic species calls and preserves mockThrowOnce.
    const nextFailure = new Error('next call');
    MockPromise.mockThrowOnce(nextFailure);
    const callsBeforeLoad = MockPromise.mock.calls.length;
    const load = fn(() => fulfilled);
    expect(load()).toBe(fulfilled);
    expect(MockPromise).toHaveBeenCalledTimes(callsBeforeLoad);
    await Promise.resolve();
    expect(load.mock.settledResults).toEqual([{ type: 'fulfilled', value: 1 }]);
    expect(() => new SubPromise<number>((resolve) => resolve(2))).toThrow(
      nextFailure,
    );

    // Spied prototype.then and delegated mockImplementationOnce preserve single-call and settledResults semantics.
    const spied = fn(Promise)
      .mockImplementationOnce(Promise)
      .mockThrowOnce(nextFailure);
    const SpiedSub = withSpecies(spied);
    const thenSpy = spyOn(SpiedSub.prototype, 'then');
    new SpiedSub<number>((resolve) => resolve(5));
    expect(spied).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(spied.mock.settledResults).toEqual([
      { type: 'fulfilled', value: 5 },
    ]);
    expect(thenSpy.mock.settledResults[0]).toEqual({
      type: 'fulfilled',
      value: undefined,
    });
    expect(() => new SpiedSub<number>((resolve) => resolve(6))).toThrow(
      nextFailure,
    );
    thenSpy.mockRestore();

    const inner = fn(Promise);
    const delegated = fn().mockImplementationOnce(
      inner,
    ) as unknown as typeof MockPromise;
    const DelegatedSub = withSpecies(delegated);
    expect(new DelegatedSub<number>((resolve) => resolve(4))).toBeInstanceOf(
      DelegatedSub,
    );
    expect(delegated).toHaveBeenCalledTimes(1);
    expect(inner).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    expect(delegated.mock.settledResults).toEqual([
      { type: 'fulfilled', value: 4 },
    ]);
    expect(inner.mock.settledResults).toEqual([
      { type: 'fulfilled', value: 4 },
    ]);

    // Independent async mock invoked synchronously during custom .then() still records settledResults.
    const track = fn(async () => 123);
    class TrackedPromise<T> extends Promise<T> {
      override then<TResult1 = T, TResult2 = never>(
        onFulfilled?:
          ((value: T) => TResult1 | PromiseLike<TResult1>) | null | undefined,
        onRejected?:
          | ((reason: unknown) => TResult2 | PromiseLike<TResult2>)
          | null
          | undefined,
      ): Promise<TResult1 | TResult2> {
        void track();
        return super.then(onFulfilled, onRejected);
      }
    }
    const trackedLoad = fn(() => TrackedPromise.resolve(1));
    trackedLoad();
    await Promise.resolve();
    expect(trackedLoad.mock.settledResults).toEqual([
      { type: 'fulfilled', value: 1 },
    ]);
    expect(track.mock.settledResults).toEqual([
      { type: 'fulfilled', value: 123 },
    ]);
  });
});
