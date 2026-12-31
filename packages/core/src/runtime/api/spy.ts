import {
  createInternalSpy,
  getInternalState,
  internalSpyOn,
  spies as tinyspySpies,
  type SpyInternalImpl,
} from 'tinyspy';
import type {
  FunctionLike,
  Mock,
  MockContext,
  MockFn,
  MockInstance,
  NormalizedProcedure,
  RstestUtilities,
} from '../../types';
import {
  createClassBuilder,
  isClassConstructor,
  type ClassBuilder,
} from './classImplementation';
import type { CreateMockInstanceFn, InstanceMethodFactory } from './mockObject';
import {
  MockRegistry,
  MockWeakMap,
  MockWeakSet,
  vmMockFactories,
  type RealmMockFactory,
} from './mockRegistry';

const isMockFunction = (fn: any): fn is MockInstance =>
  typeof fn === 'function' && '_isMockFunction' in fn && fn._isMockFunction;

const isNodePromise =
  typeof globalThis.process?.getBuiltinModule === 'function'
    ? globalThis.process.getBuiltinModule('node:util/types').isPromise
    : undefined;

function isPromise(value: object): boolean {
  if (isNodePromise) return isNodePromise(value);
  if (value instanceof Promise) return true;
  if (value instanceof Object) return false;

  // An iframe has its own Promise.prototype. Inspect its descriptors without
  // reading properties on a reactive Proxy or subscribing to the promise.
  let proto: object | null = Object.getPrototypeOf(value);
  while (proto) {
    if (
      Object.getOwnPropertyDescriptor(proto, Symbol.toStringTag)?.value ===
        'Promise' &&
      Object.hasOwn(proto, 'then')
    ) {
      return true;
    }
    proto = Object.getPrototypeOf(proto);
  }
  return false;
}

type MockHistory<T extends FunctionLike = FunctionLike> = Omit<
  MockContext<T>,
  'lastCall'
>;

type MockConfig = {
  implementation?: FunctionLike;
  once: FunctionLike[];
};

type ProjectMocks = MockRegistry<MockHistory, MockConfig>;
type MockScope = { project: ProjectMocks; global: Record<string, unknown> };
type SpyEntry = {
  mock: MockInstance;
  history: (recordCall?: boolean) => MockHistory;
  peekImplementation: () => FunctionLike | undefined;
  nextImplementation: (peeked: SpyEntry[]) => FunctionLike | undefined;
  clearPendingOriginal: () => void;
  takeImplementation: () => FunctionLike | undefined;
  ownsInstance: (value: object) => boolean;
};

function recordCall<T extends FunctionLike>(
  history: MockHistory<T>,
  args: Parameters<T>,
  receiver: unknown,
  order: number,
): number {
  const index = history.calls.push(args) - 1;
  history.results[index] = { type: 'incomplete', value: undefined };
  history.instances.push(receiver as ReturnType<T>);
  history.contexts.push(receiver as ThisParameterType<T>);
  history.invocationCallOrder.push(order);
  return index;
}

// With an empty source, Reflect.set creates an own data property on the
// receiver even if its prototype has a setter for that key.
const emptyPropertySource: object = Object.create(null);
const { set: reflectSet } = Reflect;
const { hasOwn } = Object;
const { isPrototypeOf } = Object.prototype;

function defineSpyHook(state: object, name: string, value: FunctionLike) {
  Object.defineProperty(state, name, {
    configurable: true,
    writable: true,
    value,
  });
}

function createStandaloneSpy(implementation?: FunctionLike) {
  const spy = createInternalSpy(implementation);
  if (implementation && implementation.prototype != null) {
    Object.setPrototypeOf(spy.prototype, implementation.prototype);
  }
  const state = getInternalState(spy);
  // A standalone spy has no target property to restore. Its real tinyspy
  // state still exposes the original implementation and the raw callable.
  defineSpyHook(state, 'restore', () => undefined);
  defineSpyHook(state, 'getOriginal', () => implementation);
  defineSpyHook(state, 'willCall', (implementation: FunctionLike) => {
    state.impl = implementation;
    return spy;
  });
  return spy;
}

const createSpyState = (
  getProjectKey: () => string,
  getRuntimeGlobal: () => Record<string, unknown>,
  mocksByProject: Map<string, ProjectMocks>,
  instanceKey: symbol,
) => {
  let creationOrder = 0;
  let callOrder = 0;
  // Tracks which class implementation each mock used to construct a Promise so
  // internal `then.call` observation lets `Symbol.species` construct derived
  // instances without recursing, recording synthetic calls, or consuming `once`.
  const promiseConstructors = new MockWeakMap<
    object,
    MockWeakMap<SpyEntry, FunctionLike>
  >();
  const activeClassBuilds: Array<{ entry: SpyEntry; impl: FunctionLike }> = [];
  let observedPromise: object | undefined;

  const recordPromiseConstructors = (built: object) => {
    let constructors = promiseConstructors.get(built);
    if (!constructors) {
      constructors = new MockWeakMap();
      promiseConstructors.set(built, constructors);
    }
    let childEntry: SpyEntry | undefined;
    for (let i = activeClassBuilds.length - 1; i >= 0; i--) {
      const frame = activeClassBuilds[i]!;
      if (childEntry && spyEntries.get(frame.impl) !== childEntry) break;
      if (!constructors.has(frame.entry)) {
        constructors.set(frame.entry, frame.impl);
      }
      childEntry = frame.entry;
    }
  };
  // An overwritten property no longer keeps its spy alive, but its target
  // still needs the original descriptor until the spy is restored.
  const restoresByTarget = new MockWeakMap<object, Set<() => void>>();
  // A long-lived target alone must not retain an empty map after cleanup.
  const accessorRestores = new MockWeakMap<
    Set<() => void>,
    Map<PropertyKey, { active: number; restore: () => void }>
  >();
  const realmMockFactories = new MockWeakMap<object, RealmMockFactory>();
  const spyEntries = new MockWeakMap<FunctionLike, SpyEntry>();

  // Another mock can be the implementation and run a class itself.
  const buildsClass = (firstEntry: SpyEntry, peeked: SpyEntry[]): boolean => {
    const seen = new MockWeakSet<SpyEntry>();
    let entry: SpyEntry | undefined = firstEntry;
    while (entry) {
      if (seen.has(entry)) return false;
      seen.add(entry);
      const next = entry.nextImplementation(peeked);
      if (!next) return false;
      if (isClassConstructor(next)) return true;
      entry = spyEntries.get(next);
    }
    return false;
  };

  const ownsMockInstance = (fn: FunctionLike, value: object): boolean =>
    spyEntries.get(fn)?.ownsInstance(value) ?? false;

  // A transparent proxy and its target must resolve to the same method mock.
  const instanceFactories = new MockWeakMap<object, InstanceMethodFactory>();
  const getRealmPromise = (): PromiseConstructor => {
    const promise = getRuntimeGlobal().Promise;
    if (typeof promise !== 'function') {
      throw new TypeError('The runtime global does not provide Promise.');
    }
    return promise as PromiseConstructor;
  };

  const getRealmArray = (): ArrayConstructor => {
    const array = getRuntimeGlobal().Array;
    if (typeof array !== 'function') {
      throw new TypeError('The runtime global does not provide Array.');
    }
    return array as ArrayConstructor;
  };

  const getRealmObject = (): ObjectConstructor => {
    const object = getRuntimeGlobal().Object;
    if (typeof object !== 'function') {
      throw new TypeError('The runtime global does not provide Object.');
    }
    return object as ObjectConstructor;
  };

  const toRealmArray = <T>(values: readonly T[]): T[] => {
    const array = getRealmArray();
    return array === Array ? (values as T[]) : array.from(values);
  };

  const toRealmCall = <T extends readonly unknown[]>(call: T): T =>
    toRealmArray(call) as unknown as T;

  const toRealmResult = <T>(
    type: 'return' | 'throw' | 'incomplete' | 'fulfilled' | 'rejected',
    value: T,
  ): { type: typeof type; value: T } => {
    const object = getRealmObject();
    if (object === Object) {
      return { type, value };
    }
    return object.assign(new object(), { type, value });
  };

  const projectMocks = (): ProjectMocks => {
    const key = getProjectKey();
    let project = mocksByProject.get(key);
    if (!project) {
      project = new MockRegistry<MockHistory, MockConfig>();
      mocksByProject.set(key, project);
    }
    return project;
  };

  const createRealmMethodWrapper = (
    spyFn: FunctionLike,
    realmSpy: FunctionLike,
  ) => {
    const toRealmMock = (result: unknown) =>
      result === spyFn ? realmSpy : result;
    const toWithImplementationResult = (result: unknown) => {
      if (
        result !== spyFn &&
        result !== null &&
        (typeof result === 'object' || typeof result === 'function') &&
        typeof Reflect.get(result, 'then') === 'function'
      ) {
        return getRealmPromise().resolve(result).then(toRealmMock);
      }
      return toRealmMock(result);
    };
    return (key: PropertyKey, value: FunctionLike) => {
      const convert =
        key === 'withImplementation' ? toWithImplementationResult : toRealmMock;
      return (...args: unknown[]) => convert(Reflect.apply(value, spyFn, args));
    };
  };

  const wrapRealmMock = <T extends FunctionLike>(
    spyFn: Mock<T>,
    target: SpyInternalImpl<Parameters<T>, ReturnType<T>>,
    runtimeGlobal = getRuntimeGlobal(),
  ): Mock<T> => {
    const realmFunction = runtimeGlobal.Function;
    if (typeof realmFunction !== 'function' || realmFunction === Function) {
      return spyFn;
    }

    let factory = realmMockFactories.get(realmFunction);
    if (!factory) {
      const createFactory = realmFunction as (
        ...args: string[]
      ) => RealmMockFactory;
      factory = createFactory(
        'implementation',
        '"use strict"; return function(...args) { return new.target ? Reflect.construct(implementation, args, new.target) : implementation.apply(this, args); };',
      );
      realmMockFactories.set(realmFunction, factory);
    }
    const realmSpy = factory(spyFn) as Mock<T>;

    const wrapMethod = createRealmMethodWrapper(spyFn, realmSpy);

    for (const key of Reflect.ownKeys(target)) {
      if (key === 'caller' || key === 'callee' || key === 'arguments') {
        continue;
      }
      if (key === 'length' || key === 'name' || key === 'prototype') {
        continue;
      }
      const descriptor = Object.getOwnPropertyDescriptor(target, key);
      if (!descriptor) {
        continue;
      }
      if (typeof descriptor.value === 'function') {
        descriptor.value = wrapMethod(key, descriptor.value);
      }
      if (
        descriptor.enumerable &&
        descriptor.configurable &&
        descriptor.writable &&
        !hasOwn(realmSpy, key) &&
        reflectSet(emptyPropertySource, key, descriptor.value, realmSpy)
      ) {
        continue;
      }
      Object.defineProperty(realmSpy, key, descriptor);
    }

    Object.defineProperty(realmSpy, 'name', {
      configurable: true,
      value: spyFn.name,
    });
    Object.defineProperty(realmSpy, 'length', {
      configurable: true,
      value: spyFn.length,
    });
    // A bare tinyspy mock gets a host-realm default prototype. Keep the
    // wrapper's VM-realm prototype unless the original spy carries a custom
    // prototype that must be preserved for constructor mocks.
    if (
      spyFn.prototype &&
      Object.getPrototypeOf(spyFn.prototype) !== Object.prototype
    ) {
      realmSpy.prototype = spyFn.prototype;
    }
    return realmSpy;
  };

  const wrapSpy = <T extends FunctionLike>(
    obj: Record<string, any> | undefined,
    methodName: PropertyKey | { getter: PropertyKey } | { setter: PropertyKey },
    mockFn?: NormalizedProcedure<T>,
    {
      registerRestore = false,
      automockClass,
      parent,
      scope,
    }: {
      registerRestore?: boolean;
      automockClass?: boolean;
      parent?: SpyEntry;
      scope?: MockScope;
    } = {},
  ): Mock<T> => {
    const propertyName =
      typeof methodName === 'object'
        ? Object.values(methodName)[0]!
        : methodName;
    let existing: FunctionLike | undefined = mockFn;
    let inheritedAccessor: PropertyDescriptor | undefined;
    if (obj) {
      let descriptor: PropertyDescriptor | undefined;
      let current: object | null = obj;
      while (current) {
        descriptor = Object.getOwnPropertyDescriptor(current, propertyName);
        if (descriptor) break;
        current = Object.getPrototypeOf(current);
      }
      // tinyspy would copy a non-configurable prototype accessor onto the
      // instance, preventing us from replacing its spy with the public one.
      if (
        typeof methodName === 'object' &&
        current !== obj &&
        descriptor &&
        !('value' in descriptor)
      ) {
        inheritedAccessor = { ...descriptor, configurable: true };
      }
      existing =
        typeof methodName !== 'object'
          ? descriptor?.value
          : 'getter' in methodName
            ? descriptor?.get
            : descriptor?.set;
    }
    if (typeof existing === 'function') {
      const existingEntry = spyEntries.get(existing);
      if (existingEntry) {
        return existingEntry.mock as Mock<T>;
      }
    }

    // Some Proxies (e.g. happy-dom's element.style) report no descriptor for
    // properties they expose. Remember whether the method is reachable before
    // tinyspy installs its spy, and keep the original value for restore.
    const reportsNoDescriptor =
      !!obj &&
      typeof methodName !== 'object' &&
      Object.getOwnPropertyDescriptor(obj, propertyName) === undefined &&
      propertyName in Object(obj);

    const standalone = !obj && mockFn === undefined;
    const runtimeGlobal = obj
      ? undefined
      : (scope?.global ?? getRuntimeGlobal());
    const vm =
      runtimeGlobal && runtimeGlobal !== globalThis
        ? vmMockFactories.get(runtimeGlobal)
        : undefined;
    const plainVmMock =
      typeof mockFn === 'function' && vm?.hasPlainMetadata(mockFn);
    const simple = standalone || plainVmMock || inheritedAccessor !== undefined;
    const spyImpl = (
      simple
        ? createStandaloneSpy(existing)
        : internalSpyOn(
            obj ?? { [propertyName]: mockFn },
            // tinyspy types keys as strings, but treats any non-object key as a property.
            methodName as string | { getter: string } | { setter: string },
            mockFn,
          )
    ) as SpyInternalImpl<Parameters<T>, ReturnType<T>>;
    if (!simple) {
      // Rstest owns restoration, including for spies installed in another realm.
      (tinyspySpies as Set<FunctionLike>).delete(spyImpl);
    }

    // Keep tinyspy's descriptors and function metadata, but own execution so
    // its call wrapper cannot subscribe to the returned Promise a second time.
    const makeCallable = standalone && vm?.makeCallable;
    const spyFn = (
      makeCallable
        ? makeCallable(willCall)
        : new Proxy(spyImpl, {
            apply: (_target, thisArg, args) =>
              Reflect.apply(willCall, thisArg, args),
            construct: (_target, args, newTarget) =>
              Reflect.construct(willCall, args, newTarget),
          })
    ) as Mock<T>;
    const target = makeCallable ? spyFn : spyImpl;
    if (makeCallable) {
      // Preserve tinyspy's real state and descriptors on the public callable.
      for (const key of [
        '_isMockFunction',
        ...Object.getOwnPropertySymbols(spyImpl),
      ]) {
        Object.defineProperty(
          spyFn,
          key,
          Object.getOwnPropertyDescriptor(spyImpl, key)!,
        );
      }
    }

    // Bind to the creating project even when a reused worker switches projects.
    const project = scope?.project ?? projectMocks();
    const entry = {
      mock: spyFn,
      order: 0,
      history,
      peekImplementation,
      nextImplementation,
      clearPendingOriginal,
      takeImplementation,
      ownsInstance,
    };
    let mockName = mockFn?.name;
    function history(recordCall = false): MockHistory<T> {
      let state = project.histories.get(entry);
      if (!state) {
        state = project.uncalledHistories?.get(entry) ?? {
          calls: [],
          instances: [],
          contexts: [],
          invocationCallOrder: [],
          results: [],
          settledResults: [],
        };
        const histories = recordCall
          ? project.histories
          : (project.uncalledHistories ??= new MockWeakMap());
        histories.set(entry, state);
      }
      // Each function key is only used with its own call signature.
      return state as MockHistory<T>;
    }

    const config = (): MockConfig => {
      let current = project.configs.get(entry);
      if (!current) {
        current = { implementation: mockFn, once: [] };
        project.configs.set(entry, current);
      }
      return current;
    };

    const spyState = getInternalState(spyImpl);
    // Captured once on spy creation so class-builder bookkeeping does not
    // re-invoke getter-backed spied properties.
    const originalImplementation = mockFn ?? spyState.impl;
    let restore = spyState.restore;

    // A normal object that inherits the method gets an own copy from tinyspy,
    // so its descriptor is readable now. Only when it is still missing does
    // the object hide its descriptors: tinyspy then treats the property as
    // inherited and its restore deletes it, which either removes an own method
    // or leaves the spy in place if the Proxy rejects deletion (e.g. happy-dom
    // Storage), so put the original back in both cases.
    const hasHiddenDescriptor =
      reportsNoDescriptor &&
      Object.getOwnPropertyDescriptor(obj!, propertyName) === undefined;
    if (hasHiddenDescriptor) {
      const tinyspyRestore = restore;
      restore = () => {
        tinyspyRestore();
        if (
          !Reflect.has(obj!, propertyName) ||
          Reflect.get(obj!, propertyName) === entry.mock
        ) {
          // tinyspy already read the original while installing the spy.
          Object.defineProperty(obj!, propertyName, {
            value: spyState.getOriginal(),
            writable: true,
            enumerable: true,
            configurable: true,
          });
        }
      };
    }

    // Plain implementations have no static helper overrides. Install the
    // public VM methods as we create their worker counterparts.
    let vmSpy = plainVmMock
      ? wrapRealmMock(spyFn, spyImpl, runtimeGlobal)
      : undefined;
    const wrapVmMethod = vmSpy && createRealmMethodWrapper(spyFn, vmSpy);
    const wrapMethod = makeCallable && createRealmMethodWrapper(spyFn, spyFn);
    type MethodKey = Exclude<keyof Mock<T>, '_isMockFunction' | 'mock'>;
    const setMethod = <K extends MethodKey>(key: K, value: Mock<T>[K]) => {
      if (wrapMethod) {
        reflectSet(emptyPropertySource, key, wrapMethod(key, value), spyFn);
      } else {
        // An original setter must receive the callable proxy as its receiver.
        const present = key in spyImpl;
        const receiver = (present ? spyFn : spyImpl) as Mock<T>;
        receiver[key] = value;
        if (vmSpy) {
          if (present) {
            // A user setter may also have changed unrelated properties.
            // Copy the finished host mock in that case.
            vmSpy = undefined;
          } else {
            vmSpy[key] = wrapVmMethod!(key, value) as Mock<T>[K];
          }
        }
      }
    };

    // VM compound helpers call their original implementations even when a test
    // overwrites a public method. Global cleanup still calls the public override.
    const methods = (wrapMethod ? spyImpl : spyFn) as Mock<T>;
    const setInternalMethod: typeof setMethod = wrapMethod
      ? (key, value) => {
          reflectSet(emptyPropertySource, key, value, methods);
          setMethod(key, value);
        }
      : setMethod;
    setMethod('getMockName', () => mockName || String(propertyName));

    setMethod('mockName', (name: string) => {
      mockName = name;

      return spyFn;
    });

    setMethod('getMockImplementation', peekImplementation);

    function withImplementation(
      fn: NormalizedProcedure<T>,
      cb: () => Promise<unknown>,
    ): Promise<Mock<T>>;
    function withImplementation(
      fn: NormalizedProcedure<T>,
      cb: () => unknown,
    ): Mock<T>;
    function withImplementation(
      fn: NormalizedProcedure<T>,
      cb: () => unknown,
    ): Mock<T> | Promise<Mock<T>> {
      const current = config();
      const previous = current.implementation;
      const previousOnce = current.once;
      current.implementation = fn;
      current.once = [];

      // If the mock was reset in the meantime, this config is already detached.
      const reset = () => {
        current.implementation = previous;
        current.once = previousOnce;
      };

      try {
        const result = cb();

        if (
          typeof result === 'object' &&
          result !== null &&
          'then' in result &&
          typeof result.then === 'function'
        ) {
          return result.then(
            () => {
              reset();
              return spyFn;
            },
            (error: unknown) => {
              reset();
              throw error;
            },
          );
        }

        reset();
        return spyFn;
      } catch (error) {
        reset();
        throw error;
      }
    }

    setMethod('withImplementation', withImplementation);

    setInternalMethod('mockImplementation', (fn: FunctionLike) => {
      config().implementation = fn;
      return spyFn;
    });

    setInternalMethod('mockImplementationOnce', (fn: FunctionLike) => {
      config().once.push(fn);
      return spyFn;
    });

    setMethod('mockReturnValue', (value) => {
      return methods.mockImplementation((() => value) as T);
    });

    setMethod('mockReturnValueOnce', (value) => {
      return methods.mockImplementationOnce((() => value) as T);
    });

    setMethod('mockThrow', (value) => {
      return methods.mockImplementation(() => {
        throw value;
      });
    });

    setMethod('mockThrowOnce', (value) => {
      return methods.mockImplementationOnce(() => {
        throw value;
      });
    });

    setMethod('mockResolvedValue', (value) => {
      return methods.mockImplementation((() =>
        getRealmPromise().resolve(value)) as T);
    });

    setMethod('mockResolvedValueOnce', (value) => {
      return methods.mockImplementationOnce((() =>
        getRealmPromise().resolve(value)) as T);
    });

    setMethod('mockRejectedValue', (value) => {
      return methods.mockImplementation((() =>
        getRealmPromise().reject(value)) as T);
    });

    setMethod('mockRejectedValueOnce', (value) => {
      return methods.mockImplementationOnce((() =>
        getRealmPromise().reject(value)) as T);
    });

    setMethod('mockReturnThis', () => {
      return methods.mockImplementation(function (this: ReturnType<T>) {
        return this;
      } as T);
    });

    function peekImplementation(): FunctionLike | undefined {
      const current = project.configs.get(entry);
      return (
        current?.once.at(-1) ??
        current?.implementation ??
        parent?.peekImplementation() ??
        mockFn
      );
    }

    let pendingOriginal:
      | { type: 'return'; value: FunctionLike | undefined }
      | { type: 'throw'; error: unknown }
      | undefined;

    function clearPendingOriginal(): void {
      pendingOriginal = undefined;
    }

    function nextImplementation(peeked: SpyEntry[]): FunctionLike | undefined {
      const current = project.configs.get(entry);
      if (current?.once.length) return current.once[0];
      const configured =
        current?.implementation ?? parent?.nextImplementation(peeked) ?? mockFn;
      if (configured !== undefined) return configured;
      // Cache a getter-backed `getOriginal()` read (including throws) for the
      // immediately following `takeImplementation()` so nested `new` calls
      // evaluate user getters once and still record inner call/throw history.
      if (!pendingOriginal) {
        try {
          pendingOriginal = { type: 'return', value: spyState.getOriginal() };
        } catch (error) {
          pendingOriginal = { type: 'throw', error };
        }
        peeked[peeked.length] = entry;
      }
      return pendingOriginal.type === 'return'
        ? pendingOriginal.value
        : undefined;
    }

    function takeImplementation(): FunctionLike | undefined {
      const pending = pendingOriginal;
      pendingOriginal = undefined;
      const current = project.configs.get(entry);
      if (current?.once.length) return current.once.shift();
      const configured =
        current?.implementation ?? parent?.takeImplementation() ?? mockFn;
      if (configured !== undefined) return configured;
      if (pending) {
        if (pending.type === 'throw') throw pending.error;
        return pending.value;
      }
      return spyState.getOriginal();
    }

    let classBuilder: ClassBuilder | undefined;
    let observing = false;
    function ownsInstance(value: object): boolean {
      return classBuilder
        ? classBuilder.ownsInstance(value)
        : isPrototypeOf.call(entry.mock.prototype, value);
    }
    const isolateMethods = (instance: object) => {
      // The first method read can happen after a shared worker switches projects.
      const scope = { project: projectMocks(), global: getRuntimeGlobal() };
      const token = Object.freeze({});
      Object.defineProperty(instance, instanceKey, {
        configurable: true,
        value: token,
      });
      instanceFactories.set(token, (key, method) => {
        const parent = spyEntries.get(method);
        return parent
          ? wrapSpy(undefined, String(key), undefined, { parent, scope })
          : method;
      });
    };

    function willCall(this: unknown, ...args: Parameters<T>) {
      if (observedPromise && new.target) {
        const constructors = promiseConstructors.get(observedPromise);
        const speciesImpl = constructors?.get(entry);
        if (constructors && speciesImpl) {
          const derived = classBuilder!.build(speciesImpl, args, new.target);
          if (!promiseConstructors.has(derived)) {
            promiseConstructors.set(derived, constructors);
          }
          return derived as ReturnType<T>;
        }
      }
      // A call that settles after `mockClear` must not write into the new state.
      const mockState = history(true);
      const order = ++callOrder;
      const callIndex = recordCall(mockState, args, this, order);
      const parentState = parent?.history(true);
      const parentIndex = parentState
        ? recordCall(parentState, args, this, order)
        : 0;
      let peeked: SpyEntry[] | undefined;
      try {
        const impl = takeImplementation();
        let instance: ReturnType<T> | undefined;
        if (new.target) {
          let isClass = Boolean(impl && isClassConstructor(impl));
          if (impl && !isClass) {
            const implEntry = spyEntries.get(impl);
            if (implEntry) isClass = buildsClass(implEntry, (peeked = []));
          }
          if (impl && isClass) {
            classBuilder ??= createClassBuilder({
              mock: entry.mock,
              spy: spyImpl,
              original: originalImplementation,
              isolatePrototype: automockClass ? isolateMethods : undefined,
              ownsMockInstance,
            });
            activeClassBuilds[activeClassBuilds.length] = { entry, impl };
            let built: object;
            try {
              built = classBuilder.build(impl, args, new.target);
              if (isPromise(built)) recordPromiseConstructors(built);
            } finally {
              activeClassBuilds.length--;
            }
            instance = built as ReturnType<T>;
            mockState.instances[callIndex] = built as ReturnType<T>;
            mockState.contexts[callIndex] = built as ThisParameterType<T>;
          } else {
            classBuilder?.unlinkSubclass(new.target);
            if (automockClass) isolateMethods(this as object);
          }
        }
        const result: ReturnType<T> = instance ?? impl?.apply(this, args);
        const isObject =
          (typeof result === 'object' && result !== null) ||
          typeof result === 'function';
        if (isObject && !observing && isPromise(result)) {
          const then: unknown = Reflect.get(result, 'then');
          if (typeof then === 'function') {
            const { settledResults } = mockState;
            const parentSettled = parentState?.settledResults;
            const settle = (
              result: MockHistory<T>['settledResults'][number],
            ) => {
              settledResults[callIndex] = result;
              if (parentSettled) parentSettled[parentIndex] = result;
            };
            const previousObserved = observedPromise;
            observing = true;
            observedPromise = result;
            try {
              void then.call(
                result,
                (value: Awaited<ReturnType<T>>) =>
                  settle({ type: 'fulfilled', value }),
                (error: unknown) => settle({ type: 'rejected', value: error }),
              );
            } finally {
              observing = false;
              observedPromise = previousObserved;
            }
          }
        }
        mockState.results[callIndex] = {
          type: 'return',
          // `new` returns the instance unless the implementation returns an object.
          value: new.target && !isObject ? (this as ReturnType<T>) : result,
        };
        return result;
      } catch (error) {
        mockState.results[callIndex] = { type: 'throw', value: error };
        throw error;
      } finally {
        if (peeked) {
          for (let i = 0; i < peeked.length; i++) {
            peeked[i]!.clearPendingOriginal();
          }
        }
        if (parentState) {
          parentState.instances[parentIndex] = mockState.instances[callIndex]!;
          parentState.contexts[parentIndex] = mockState.contexts[callIndex]!;
          parentState.results[parentIndex] = mockState.results[callIndex]!;
        }
      }
    }

    const mockDescriptor = {
      get: (): MockContext<T> => ({
        get calls() {
          if (getRealmArray() === Array) {
            return history().calls.slice();
          }
          return toRealmArray(
            history().calls.map((call) => toRealmCall(call)),
          ) as MockContext<T>['calls'];
        },
        get lastCall() {
          const lastCall = history().calls.at(-1);
          return lastCall
            ? (toRealmCall(lastCall) as MockContext<T>['lastCall'])
            : undefined;
        },
        get instances() {
          return toRealmArray(history().instances);
        },
        get contexts() {
          return toRealmArray(history().contexts);
        },
        get invocationCallOrder() {
          return toRealmArray(history().invocationCallOrder);
        },
        get results() {
          return toRealmArray(
            history().results.map(({ type, value }) =>
              toRealmResult(type, value),
            ),
          ) as MockContext<T>['results'];
        },
        get settledResults() {
          return toRealmArray(
            history().settledResults.map(({ type, value }) =>
              toRealmResult(type, value),
            ),
          ) as MockContext<T>['settledResults'];
        },
      }),
    };
    Object.defineProperty(target, 'mock', mockDescriptor);
    if (vmSpy) Object.defineProperty(vmSpy, 'mock', mockDescriptor);
    setInternalMethod('mockClear', () => {
      project.histories.delete(entry);
      project.uncalledHistories?.delete(entry);

      return spyFn;
    });

    setInternalMethod('mockReset', () => {
      methods.mockClear();
      project.configs.delete(entry);

      return spyFn;
    });

    setInternalMethod('mockRestore', () => {
      methods.mockReset();
      restore();
      mockName = mockFn?.name;
    });

    if (Symbol.dispose) {
      const descriptor = {
        value: () => {
          methods.mockRestore();
        },
        configurable: true,
      };
      if (wrapMethod)
        descriptor.value = wrapMethod(Symbol.dispose, descriptor.value);
      Object.defineProperty(target, Symbol.dispose, descriptor);
      if (vmSpy) {
        Object.defineProperty(vmSpy, Symbol.dispose, {
          configurable: true,
          value: wrapVmMethod!(Symbol.dispose, descriptor.value),
        });
      }
    }

    const realmSpy =
      vmSpy ??
      (makeCallable ? spyFn : wrapRealmMock(spyFn, spyImpl, runtimeGlobal));
    entry.mock = realmSpy;
    entry.order = ++creationOrder;
    spyEntries.set(spyFn, entry);
    if (realmSpy !== spyFn) spyEntries.set(realmSpy, entry);
    if (!obj) return realmSpy;
    if (registerRestore) {
      let targetRestores = restoresByTarget.get(obj);
      if (!targetRestores) {
        targetRestores = new Set();
        restoresByTarget.set(obj, targetRestores);
      }
      let restoreProperty = restore;
      if (typeof methodName === 'object') {
        const side = 'getter' in methodName ? 'get' : 'set';
        let accessors = accessorRestores.get(targetRestores);
        if (!accessors) {
          accessors = new Map();
          accessorRestores.set(targetRestores, accessors);
        }
        // Only the first spy captured the descriptor before either side was
        // wrapped, including whether the property was inherited.
        const property = accessors.get(propertyName) ?? {
          active: 0,
          restore: inheritedAccessor
            ? () => Reflect.deleteProperty(obj, propertyName)
            : spyState.restore,
        };
        property.active++;
        accessors.set(propertyName, property);
        let active = true;
        restoreProperty = () => {
          if (!active) return;
          if (property.active > 1 && hasOwn(obj, propertyName)) {
            Object.defineProperty(obj, propertyName, { [side]: existing });
          } else {
            // A deleted property has no sibling spy left to preserve.
            property.restore();
          }
          property.active--;
          if (property.active === 0) accessors.delete(propertyName);
          active = false;
        };
      }
      const restoreSpy = () => {
        restoreProperty();
        if (targetRestores.delete(restoreSpy) && targetRestores.size === 0) {
          restoresByTarget.delete(obj);
        }
        project.restores.delete(ref);
      };
      const ref = new WeakRef(restoreSpy);
      targetRestores.add(restoreSpy);
      project.restores.add(ref);
      restore = restoreSpy;
    }
    const descriptor =
      inheritedAccessor ?? Object.getOwnPropertyDescriptor(obj, propertyName);
    if (descriptor) {
      if (typeof methodName !== 'object') {
        if ('value' in descriptor) {
          descriptor.value = realmSpy;
        } else {
          // tinyspy's accessor initializes the original constructor prototype.
          const getSpy = descriptor.get!;
          descriptor.get = () => {
            getSpy.call(obj);
            return realmSpy;
          };
        }
      } else if ('getter' in methodName) {
        descriptor.get = realmSpy;
      } else {
        descriptor.set = realmSpy as unknown as NonNullable<
          PropertyDescriptor['set']
        >;
      }
      Object.defineProperty(obj, propertyName, descriptor);
    } else if (hasHiddenDescriptor) {
      // The object reports no descriptor, so swap tinyspy's spy for Rstest's own.
      Object.defineProperty(obj, propertyName, {
        value: realmSpy,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }

    return realmSpy;
  };

  return {
    wrapSpy,
    instanceFactories,
    resetCallOrder: () => {
      callOrder = 0;
    },
  };
};

export const initSpy = (
  // The running file's project key (`workerState.project`). The `rstest`
  // singleton is shared by a reused worker, which under `isolate: false` can
  // serve several projects; scoping the registry by project keeps one project's
  // `*AllMocks` from resetting another project's kept mocks. Defaults to a single
  // bucket for callers (and unit tests) that don't run multiple projects.
  // See https://github.com/web-infra-dev/rstest/pull/1376#discussion_r3458343793.
  getProjectKey: () => string = () => '',
  getRuntimeGlobal: () => Record<string, unknown> = () => globalThis,
): Pick<RstestUtilities, 'isMockFunction' | 'spyOn' | 'fn'> & {
  clearAllMocks: () => void;
  resetAllMocks: () => void;
  discardMockState: () => void;
  restoreAllSpies: () => void;
  createMockInstance: CreateMockInstanceFn;
  getInstanceFactory: (receiver: object) => InstanceMethodFactory | undefined;
  /**
   * Restart `invocationCallOrder` numbering. The spy state lives for the whole
   * worker (the `rstest` singleton), so under `isolate: false` the per-file
   * reset must rewind this counter to mirror the previous per-file rebuild.
   */
  resetCallOrder: () => void;
} => {
  const mocksByProject = new Map<string, ProjectMocks>();
  const instanceKey = Symbol('rstest.automock.instance');
  // Workers that never create a mock can skip the spy registries, even during file cleanup.
  let state: ReturnType<typeof createSpyState> | undefined;
  const getState = () =>
    (state ??= createSpyState(
      getProjectKey,
      getRuntimeGlobal,
      mocksByProject,
      instanceKey,
    ));

  const restoreAllSpies = (): void => {
    const restores = mocksByProject.get(getProjectKey())?.restores;
    if (!restores) return;
    for (const ref of restores) {
      const restore = ref.deref();
      if (restore) {
        restore();
      } else {
        restores.delete(ref);
      }
    }
  };

  const getInstanceFactory = (receiver: object) =>
    receiver && (typeof receiver === 'object' || typeof receiver === 'function')
      ? getState().instanceFactories.get(Reflect.get(receiver, instanceKey))
      : undefined;

  const fn: MockFn = <T extends FunctionLike>(mockFn?: T) => {
    if (mockFn !== undefined && typeof mockFn !== 'function') {
      throw new TypeError(
        `rs.fn() expects a function or no argument. Received: ${mockFn === null ? 'null' : typeof mockFn}`,
      );
    }
    const { wrapSpy } = getState();
    return wrapSpy(undefined, 'rstest.fn()', mockFn);
  };

  const spyOn = (<T extends Record<string, any>, K extends keyof T>(
    obj: T,
    methodName: K,
    accessType?: 'get' | 'set',
  ): MockInstance<T[K]> => {
    if (accessType) {
      const descriptor = Object.getOwnPropertyDescriptor(obj, methodName);
      const accessor =
        accessType === 'get'
          ? Reflect.get(descriptor ?? {}, 'get')
          : Reflect.get(descriptor ?? {}, 'set');
      if (typeof accessor === 'function' && isMockFunction(accessor)) {
        return accessor as MockInstance<T[K]>;
      }
    } else {
      const method = obj[methodName];
      if (isMockFunction(method)) {
        return method;
      }
    }

    // A native ES module namespace is an exotic object whose exports can't be
    // redefined — even when the descriptor reports `writable: true` — so
    // installing a spy fails with a bare "Cannot redefine property". Detect that
    // exact object (a `[object Module]`) and throw an actionable error instead.
    // The check matches ONLY a real module namespace, deliberately NOT an
    // `__esModule` interop object from a transpiled CommonJS module: those are
    // ordinary objects whose writable exports tinyspy can still spy, so they
    // must fall through untouched. Bundled deps expose *configurable* getters,
    // so this never fires for them either. See
    // https://github.com/web-infra-dev/rstest/issues/1492
    const targetDescriptor = Object.getOwnPropertyDescriptor(obj, methodName);
    if (
      targetDescriptor?.configurable === false &&
      (obj as Record<PropertyKey, unknown>)[Symbol.toStringTag] === 'Module'
    ) {
      throw new Error(
        `[Rstest] Cannot spy on "${String(methodName)}": it is a read-only export of a third-party or native ES module. Mock the module instead with \`rs.mock('<module>', { spy: true })\`. See https://rstest.rs/api/runtime-api/rstest/mock-functions#rsspyon`,
      );
    }

    const accessTypeMap = {
      get: 'getter',
      set: 'setter',
    };

    const method = accessType
      ? { [accessTypeMap[accessType]]: methodName }
      : methodName;

    const { wrapSpy } = getState();
    return wrapSpy(
      obj,
      method as PropertyKey | { getter: PropertyKey } | { setter: PropertyKey },
      undefined,
      { registerRestore: true },
    );
  }) as RstestUtilities['spyOn'];

  /**
   * Creates a mock instance for use with mockObject.
   * This creates a mock function that can optionally preserve the original implementation
   * and support prototype members for class mocking.
   */
  const createMockInstance: CreateMockInstanceFn = (options) => {
    const { wrapSpy } = getState();
    const {
      name,
      originalImplementation,
      prototypeMembers = [],
      automockClass,
      keepMembersImplementation = false,
    } = options || {};
    const mockName = name ? String(name) : 'rstest.fn()';

    // Check if the original implementation is a class constructor
    const isClass =
      originalImplementation &&
      /^class\s/.test(Function.prototype.toString.call(originalImplementation));

    // For class constructors, we need special handling
    if (isClass && originalImplementation) {
      // Create a wrapper function that can be called with 'new'
      const classWrapper = function (
        this: any,
        ...args: any[]
      ): ReturnType<typeof originalImplementation> {
        // Use Reflect.construct to properly instantiate the class
        const instance = Reflect.construct(
          originalImplementation,
          args,
          new.target || originalImplementation,
        );

        // If keepMembersImplementation is true, wrap instance methods as spies
        if (keepMembersImplementation && prototypeMembers.length > 0) {
          for (const memberName of prototypeMembers) {
            const originalMethod = instance[memberName];
            if (typeof originalMethod === 'function') {
              // Create a spy for each prototype method
              const methodSpy = wrapSpy(
                instance,
                memberName,
                originalMethod.bind(instance),
              );
              instance[memberName] = methodSpy;
            }
          }
        }

        return instance;
      } as any;

      // Make the wrapper behave like a constructor
      Object.defineProperty(classWrapper, 'name', {
        value: mockName,
        configurable: true,
      });

      // Copy the prototype
      classWrapper.prototype = originalImplementation.prototype;

      // Create the mock using the class wrapper
      const mock = wrapSpy(
        {
          [mockName]: classWrapper,
        },
        mockName,
        classWrapper,
      );

      // Make sure the mock can be used with 'new'
      const realmFunction = getRuntimeGlobal().Function;
      Object.setPrototypeOf(
        mock,
        typeof realmFunction === 'function'
          ? realmFunction.prototype
          : Function.prototype,
      );
      mock.prototype = originalImplementation.prototype;

      return mock;
    }

    // Create a base mock function for non-class functions
    const mock = wrapSpy(
      {
        [mockName]: originalImplementation,
      },
      mockName,
      originalImplementation,
      { automockClass },
    );

    // For class constructors, we need to set up the prototype
    if (prototypeMembers.length > 0 && originalImplementation?.prototype) {
      // Copy prototype to the mock
      Object.setPrototypeOf(mock.prototype, originalImplementation.prototype);
    }

    return mock;
  };

  return {
    isMockFunction,
    spyOn,
    fn,
    clearAllMocks: () =>
      mocksByProject.get(getProjectKey())?.clean('mockClear'),
    resetAllMocks: () =>
      mocksByProject.get(getProjectKey())?.clean('mockReset'),
    discardMockState: () => mocksByProject.get(getProjectKey())?.discard(),
    restoreAllSpies,
    createMockInstance,
    getInstanceFactory,
    resetCallOrder: () => state?.resetCallOrder(),
  };
};
