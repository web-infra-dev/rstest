import { runInNewContext } from 'node:vm';
import { describe, expect, it, rs } from '@rstest/core';
import { mockObject } from '../../../src/runtime/api/mockObject';
import { initSpy } from '../../../src/runtime/api/spy';
import type { Mocked } from '../../../src/types';

type Key = string | symbol;

const globalConstructors = { Object, Function, Array, Map, RegExp };

const make = (type: 'automock' | 'autospy') => {
  const { createMockInstance, getInstanceFactory, isMockFunction } = initSpy();
  return {
    isMockFunction,
    // `mockObject` is declared as `T -> T`, but every function on the result is
    // a mock at runtime, which is what these tests assert against.
    run: <T extends Record<Key, any>>(object: T): Mocked<T> =>
      mockObject(
        { createMockInstance, getInstanceFactory, globalConstructors, type },
        object,
        {},
      ) as Mocked<T>,
  };
};

it.each(['automock', 'autospy'] as const)(
  'preserves shared object references in %s when WeakMap methods are spied on',
  (mode) => {
    const { run } = make(mode);
    const nested = { value: 1 };
    const has = rs.spyOn(WeakMap.prototype, 'has').mockReturnValue(false);
    const set = rs.spyOn(WeakMap.prototype, 'set');
    try {
      const result = run({ a: nested, b: nested });
      const shared = result.a === result.b;
      const calls = [has.mock.calls.length, set.mock.calls.length];
      expect(shared).toBe(true);
      expect(calls).toEqual([0, 0]);
    } finally {
      set.mockRestore();
      has.mockRestore();
    }
  },
);

describe('mockObject automock', () => {
  it('empties arrays', () => {
    const { run } = make('automock');
    const result = run({ list: [1, 2, 3] }).list;
    expect(result).toEqual([]);
    expect(result).toBeInstanceOf(Array);
  });

  it('creates auto-mocked arrays in the supplied realm', () => {
    const context = runInNewContext('globalThis', {}) as Record<string, any>;
    const { createMockInstance, getInstanceFactory } = initSpy(
      () => '',
      () => context,
    );
    const source = runInNewContext('({ list: [1, 2] })', context);
    const result = mockObject(
      {
        createMockInstance,
        getInstanceFactory,
        globalConstructors: {
          Object: context.Object,
          Function: context.Function,
          Array: context.Array,
          Map: context.Map,
          RegExp: context.RegExp,
        },
        type: 'automock',
      },
      source,
      runInNewContext('Object.create(Object.prototype)', context),
    );
    const isVmArray = runInNewContext(
      '(value) => value instanceof Array',
      context,
    ) as (value: unknown) => boolean;

    expect(isVmArray(result.list)).toBe(true);
  });

  it('makes getters return undefined', () => {
    const { run } = make('automock');
    const source = {};
    Object.defineProperty(source, 'value', {
      enumerable: true,
      configurable: true,
      get: () => 42,
    });
    expect((run(source) as { value: unknown }).value).toBeUndefined();
  });

  it('replaces functions with empty mocks', () => {
    const { run, isMockFunction } = make('automock');
    const result = run({ doThing: () => 'real' });
    expect(isMockFunction(result.doThing)).toBe(true);
    expect(result.doThing()).toBeUndefined();
  });

  it('passes primitives through unchanged', () => {
    const { run } = make('automock');
    const result = run({ n: 1, s: 'x', b: true, nil: null });
    expect(result.n).toBe(1);
    expect(result.s).toBe('x');
    expect(result.b).toBe(true);
    expect(result.nil).toBeNull();
  });

  it('returns Date/RegExp/Map values by reference', () => {
    const { run } = make('automock');
    const date = new Date(0);
    const regexp = /abc/;
    const map = new Map([['k', 'v']]);
    const result = run({ date, regexp, map });
    expect(result.date).toBe(date);
    expect(result.regexp).toBe(regexp);
    expect(result.map).toBe(map);
  });

  it('resolves circular references without infinite recursion', () => {
    const { run } = make('automock');
    const source: Record<string, any> = { name: 'a' };
    source.self = source;
    const result = run(source);
    expect(result.name).toBe('a');
    expect(result.self).toBe(result);
  });

  it('collects only own properties for __esModule objects', () => {
    const { run, isMockFunction } = make('automock');
    const proto = { inherited: () => 'p' };
    const mod = Object.create(proto);
    mod.__esModule = true;
    mod.own = () => 'o';
    const result = run(mod);
    expect(isMockFunction(result.own)).toBe(true);
    expect('inherited' in result).toBe(false);
  });

  it('mocks nested objects lazily', () => {
    const { run, isMockFunction } = make('automock');
    let enumerated = false;
    const nested = new Proxy(
      { method: () => 'real' },
      {
        ownKeys: (target) => {
          enumerated = true;
          return Reflect.ownKeys(target);
        },
        getOwnPropertyDescriptor: (target, prop) => {
          return Reflect.getOwnPropertyDescriptor(target, prop);
        },
      },
    );
    const result = run({ nested });

    expect(enumerated).toBe(false);
    expect(isMockFunction(result.nested.method)).toBe(true);
    expect(enumerated).toBe(true);
  });

  it('allows lazy mocked properties to be overwritten', () => {
    const { run } = make('automock');
    const result = run({ nested: { value: 1 } });

    result.nested = { value: 2 };

    expect(result.nested.value).toBe(2);
  });

  it('preserves lazy property descriptors', () => {
    const { run } = make('automock');
    const source = {};
    Object.defineProperty(source, 'hidden', {
      value: () => 'real',
      configurable: true,
      enumerable: false,
    });

    const result = run(source);
    const descriptor = Object.getOwnPropertyDescriptor(result, 'hidden');

    expect(descriptor?.configurable).toBe(true);
    expect(descriptor?.enumerable).toBe(false);
  });

  it('preserves constructor prototype mocks', () => {
    const { run, isMockFunction } = make('automock');
    class Foo {
      greet(): string {
        return 'hi';
      }
    }

    const MockedFoo = run(Foo);

    expect(isMockFunction(MockedFoo.prototype.greet)).toBe(true);
    expect(MockedFoo.prototype.greet()).toBeUndefined();
  });

  it('mocks inherited symbol methods and preserves subclass overrides', () => {
    const { run } = make('automock');
    const key = Symbol('read');
    class Base {
      [key]() {
        return 'base';
      }
    }
    class Service extends Base {}
    const MockService = run({ Service }).Service;
    const a = new MockService();
    const b = new MockService();

    a[key]();
    expect(b[key]).not.toHaveBeenCalled();
    expect(MockService.prototype[key]).toHaveBeenCalledTimes(1);

    class Derived extends MockService {}
    const read = () => 'derived';
    let reads = 0;
    Object.defineProperty(Derived.prototype, key, {
      get() {
        reads++;
        return read;
      },
    });
    const derived = new Derived();
    expect(reads).toBe(0);
    expect(derived[key]()).toBe('derived');
    expect(MockService.prototype[key]).toHaveBeenCalledTimes(1);

    Object.defineProperty(MockService.prototype, key, {
      get() {
        throw new Error('read on demand');
      },
    });
    const instance = new MockService();
    expect(() => instance[key]).toThrow('read on demand');
  });

  it('tracks thrown and settled instance results on the prototype', async () => {
    const { run } = make('automock');
    class Service {
      load() {
        return Promise.resolve(1);
      }
    }
    const MockService = run({ Service }).Service;
    const a = new MockService();
    const b = new MockService();
    const prototype = rs.mocked(MockService.prototype.load);
    const error = new Error('failed');
    const promise = Promise.resolve(42);
    const then = rs.spyOn(promise, 'then');
    rs.mocked(a.load).mockReturnValue(promise);
    rs.mocked(b.load).mockImplementation(() => {
      throw error;
    });
    expect(a.load()).toBe(promise);
    expect(then).toHaveBeenCalledTimes(1);
    expect(() => b.load()).toThrow(error);
    expect(prototype.mock.results).toEqual([
      { type: 'return', value: promise },
      { type: 'throw', value: error },
    ]);
    rs.mocked(a.load).mockClear();
    await promise;
    expect(rs.mocked(a.load).mock.settledResults).toEqual([]);
    expect(prototype.mock.settledResults).toEqual([
      { type: 'fulfilled', value: 42 },
    ]);
  });

  it('leaves unused callable methods untouched and respects property assignment', () => {
    const { run } = make('automock');
    let enumerations = 0;
    class Service {
      declare read: () => string;
    }
    Service.prototype.read = new Proxy(() => 'real', {
      ownKeys(target) {
        enumerations++;
        return Reflect.ownKeys(target);
      },
    });
    const MockService = run({ Service }).Service;
    const a = new MockService();
    const b = Object.freeze(new MockService());
    expect(enumerations).toBe(0);
    const override = () => 'override';
    a.read = override;
    expect(a.read).toBe(override);
    expect(enumerations).toBe(0);
    const read = b.read;
    expect(enumerations).toBeGreaterThan(0);
    expect(rs.isMockFunction(read)).toBe(true);
    expect(b.read).toBe(read);
    expect(Object.getOwnPropertyNames(b)).toEqual([]);
    expect(Object.create(b).read).toBe(read);
    const wrapped = Object.freeze(new MockService());
    const proxy = new Proxy(wrapped, {});
    expect(proxy.read).toBe(wrapped.read);
    proxy.read();
    expect(proxy.read).toHaveBeenCalledTimes(1);
    expect(b.read).not.toHaveBeenCalled();
    expect(MockService.prototype.read).toHaveBeenCalledTimes(1);
  });

  it('binds a lazy method to the project that constructed its instance', () => {
    let project = 'first';
    const { createMockInstance, getInstanceFactory, clearAllMocks } = initSpy(
      () => project,
    );
    class Service {
      read() {}
    }
    const { Service: MockService } = mockObject(
      {
        createMockInstance,
        getInstanceFactory,
        globalConstructors,
        type: 'automock',
      },
      { Service },
    );
    const a = new MockService();
    project = 'second';
    const b = new MockService();
    a.read();
    b.read();
    clearAllMocks();
    expect(a.read).toHaveBeenCalledTimes(1);
    expect(b.read).not.toHaveBeenCalled();
    project = 'first';
    clearAllMocks();
    expect(a.read).not.toHaveBeenCalled();
  });

  it('snapshots nested values before lazy mock initialization', () => {
    const { run, isMockFunction } = make('automock');
    const original = {
      nested: {
        method: () => 'original',
      },
    };

    const result = run(original);
    original.nested.method = () => 'new';

    expect(isMockFunction(result.nested.method)).toBe(true);
    expect(result.nested.method()).toBeUndefined();
  });

  it('creates independent mocks for aliased functions', () => {
    const { run } = make('automock');
    const fn = () => 'real';
    const result = run({ a: fn, b: fn });

    expect(result.a).not.toBe(result.b);

    result.a();

    expect(result.a.mock.calls).toHaveLength(1);
    expect(result.b.mock.calls).toHaveLength(0);
  });

  it('preserves omitted methods and Object.prototype fallbacks on replaced auto-mocked classes', () => {
    const { run, isMockFunction } = make('automock');
    class Token {
      constructor(_label?: string) {}
      connect() {
        return 'real';
      }
      close() {
        return 'closed';
      }
      toString() {
        return 'real';
      }
      valueOf() {
        return 0;
      }
    }
    const { Token: MockToken } = run({ Token });
    rs.mocked(MockToken).mockImplementation(
      class {
        constructor(label = '') {
          rs.mocked((this as unknown as Token).close).mockReturnValue(label);
          rs.mocked(this.toString).mockReturnValue(label);
          rs.mocked(this.valueOf).mockReturnValue(label.length);
        }
        connect() {
          return 'fake';
        }
      } as typeof Token,
    );

    const first = new MockToken('first');
    const second = new MockToken('second');
    expect(first.connect()).toBe('fake');
    expect(first.close()).toBe('first');
    expect(second.close()).toBe('second');
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(MockToken.prototype.close()).toBeUndefined();
    expect(isMockFunction(first.toString)).toBe(true);
    expect(first.toString()).toBe('first');
    expect(first.valueOf()).toBe(5);
    expect(second.toString()).toBe('second');

    class LocalToken extends MockToken {}
    const local = new LocalToken('local');
    expect(local.connect()).toBe('fake');
    expect(local.close()).toBe('local');
    expect(local.toString()).toBe('local');

    rs.mocked(MockToken).mockImplementation(
      class {
        toString() {
          return 'override';
        }
      } as typeof Token,
    );
    const overridden = new MockToken();
    expect(isMockFunction(overridden.toString)).toBe(false);
    expect(overridden.toString()).toBe('override');
    expect(isMockFunction(overridden.valueOf)).toBe(true);
  });
});

describe('mockObject autospy', () => {
  it('does not mock host built-in methods through a foreign prototype chain', () => {
    const context = runInNewContext('globalThis', {}) as Record<string, any>;
    const { createMockInstance, getInstanceFactory } = initSpy(
      () => '',
      () => context,
    );
    class HostClass {
      method(): string {
        return 'value';
      }
    }
    const result = mockObject(
      {
        createMockInstance,
        getInstanceFactory,
        globalConstructors: {
          Object: context.Object,
          Function: context.Function,
          Array: context.Array,
          Map: context.Map,
          RegExp: context.RegExp,
        },
        type: 'autospy',
      },
      { HostClass },
      runInNewContext('Object.create(Object.prototype)', context),
    );

    const instance = new result.HostClass();
    expect(Object.prototype.hasOwnProperty.call(instance, 'toString')).toBe(
      false,
    );
  });

  it('wraps functions preserving the original implementation', () => {
    const { run, isMockFunction } = make('autospy');
    const result = run({ doThing: (x: number) => x + 1 });
    expect(isMockFunction(result.doThing)).toBe(true);
    expect(result.doThing(2)).toBe(3);
    expect(result.doThing.mock.calls).toEqual([[2]]);
  });

  it('deep-clones arrays into a new identity', () => {
    const { run } = make('autospy');
    const source = { list: [1, 2, 3] };
    const result = run(source);
    expect(result.list).toEqual([1, 2, 3]);
    expect(result.list).not.toBe(source.list);
  });

  it('preserves getters via their descriptor', () => {
    const { run } = make('autospy');
    const source = {};
    Object.defineProperty(source, 'value', {
      enumerable: true,
      configurable: true,
      get: () => 7,
    });
    expect((run(source) as { value: unknown }).value).toBe(7);
  });

  it('instantiates class constructors with prototype-method spies', () => {
    const { run, isMockFunction } = make('autospy');
    class Foo {
      greet(): string {
        return 'hi';
      }
    }
    const result = run({ Foo });
    expect(isMockFunction(result.Foo)).toBe(true);

    const instance = new result.Foo() as Mocked<InstanceType<typeof Foo>>;
    expect(isMockFunction(instance.greet)).toBe(true);
    expect(instance.greet()).toBe('hi');
    expect(instance.greet.mock.calls).toHaveLength(1);
  });

  it('spies on symbol-keyed prototype methods of class instances', () => {
    const { run, isMockFunction } = make('autospy');
    class Bag {
      items = [1, 2];
      *[Symbol.iterator]() {
        yield* this.items;
      }
    }
    const result = run({ Bag });

    const bag = new result.Bag();
    expect(isMockFunction(bag[Symbol.iterator])).toBe(true);
    expect([...bag]).toEqual([1, 2]);
    expect(bag[Symbol.iterator]).toHaveBeenCalledTimes(1);
  });

  it('snapshots nested object properties before access', () => {
    const { run, isMockFunction } = make('autospy');
    let enumerated = false;
    const nested = new Proxy(
      { method: () => 'real' },
      {
        ownKeys: (target) => {
          enumerated = true;
          return Reflect.ownKeys(target);
        },
        getOwnPropertyDescriptor: (target, prop) => {
          return Reflect.getOwnPropertyDescriptor(target, prop);
        },
      },
    );
    const result = run({ nested });

    expect(enumerated).toBe(true);
    expect(isMockFunction(result.nested.method)).toBe(true);
    expect(result.nested.method()).toBe('real');
  });

  it('snapshots nested values before lazy spy initialization', () => {
    const { run } = make('autospy');
    const original = {
      nested: {
        method: () => 'original',
      },
    };

    const result = run(original);
    original.nested.method = () => 'new';

    expect(result.nested.method()).toBe('original');
  });

  it('creates independent spies for aliased functions', () => {
    const { run } = make('autospy');
    const fn = () => 'real';
    const result = run({ a: fn, b: fn });

    expect(result.a).not.toBe(result.b);

    expect(result.a()).toBe('real');

    expect(result.a.mock.calls).toHaveLength(1);
    expect(result.b.mock.calls).toHaveLength(0);
  });

  it('replaces a spied class without modifying the original', () => {
    const { run } = make('autospy');
    class Client {
      connect() {
        return 'client';
      }
    }
    class FakeClient {
      connect() {
        return 'fake';
      }
    }
    const { Client: SpiedClient } = run({ Client });
    rs.mocked(SpiedClient).mockImplementation(FakeClient);
    expect(new SpiedClient().connect()).toBe('fake');
    expect(new Client().connect()).toBe('client');
  });
});
