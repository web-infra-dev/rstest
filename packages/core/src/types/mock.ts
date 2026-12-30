import type {
  Clock as FakeTimerClock,
  Config as FakeTimerInstallOpts,
} from '@sinonjs/fake-timers';
import type { RetryOption } from './api';
import type { FunctionLike, MaybePromise, Truthy } from './utils';
import type { RuntimeConfig } from './worker';

export type { FakeTimerInstallOpts };

export type FakeTimerTickTime = Parameters<FakeTimerClock['tick']>[0];
export type FakeTimerSystemTime = Parameters<
  FakeTimerClock['setSystemTime']
>[0];
export type FakeTimerTickMode = Parameters<FakeTimerClock['setTickMode']>[0];

type MockFactory<T = unknown> = () => Partial<T>;

export type RealTimers = {
  setTimeout: typeof globalThis.setTimeout;
  clearTimeout: typeof globalThis.clearTimeout;
  setImmediate?: typeof globalThis.setImmediate;
};

type MockResultReturn<T> = {
  type: 'return';
  /**
   * The value that was returned from the function. If function returned a Promise, then this will be a resolved value.
   */
  value: T;
};
type MockResultIncomplete = {
  type: 'incomplete';
  value: undefined;
};
type MockResultThrow = {
  type: 'throw';
  /**
   * An error that was thrown during function execution.
   */
  value: any;
};

export type MockResult<T> =
  MockResultReturn<T> | MockResultThrow | MockResultIncomplete;

type MockSettledResultFulfilled<T> = {
  type: 'fulfilled';
  value: T;
};
type MockSettledResultRejected = {
  type: 'rejected';
  value: any;
};

export type MockSettledResult<T> =
  MockSettledResultFulfilled<T> | MockSettledResultRejected;

type RuntimeOptions = Partial<
  Pick<
    RuntimeConfig,
    | 'testTimeout'
    | 'hookTimeout'
    | 'clearMocks'
    | 'resetMocks'
    | 'restoreMocks'
    | 'maxConcurrency'
    | 'repeats'
  >
> & {
  retry?: RetryOption;
};

export type MockContext<T extends FunctionLike = FunctionLike> = {
  /**
   * List of the call arguments of all calls that have been made to the mock.
   */
  calls: MockParameters<T>[];
  /**
   * List of all the object instances that have been instantiated from the mock.
   */
  instances: ReturnType<T>[];
  /**
   * List of all the function contexts that have been applied to calls to the mock.
   */
  contexts: ThisParameterType<T>[];
  /**
   * The order of mock's execution.
   * This returns an array of numbers which are shared between all defined mocks.
   * The index is starting with `1`.
   */
  invocationCallOrder: number[];
  /**
   * List of the call arguments of the last call that was made to the mock.
   * If the function was not called, it will return `undefined`.
   */
  lastCall: MockParameters<T> | undefined;
  /**
   * List of the results of all calls that have been made to the mock.
   */
  results: MockResult<ReturnType<T>>[];

  /**
   * List of the results of all values that were `resolved` or `rejected` from the function.
   */
  settledResults: MockSettledResult<Awaited<ReturnType<T>>>[];
};

type Procedure = (...args: any[]) => any;
// Type for class constructors
type Constructor<T = any> = new (...args: any[]) => T;
type IsAny<T> = 0 extends 1 & T ? true : false;

// pick a single function type from function overloads, unions, etc...
export type NormalizedProcedure<T extends Procedure> = (
  ...args: Parameters<T>
) => ReturnType<T>;

// Bare `MockInstance` defaults to `T = any` so `MockClassInstance` stays
// assignable to `MockInstance` helpers, while keeping `calls`, `lastCall`,
// `getMockImplementation()`, and `mockImplementation()` strict for every
// concrete or generic `T extends FunctionLike`.
type MockParameters<T extends FunctionLike> =
  IsAny<T> extends true ? any[] & Parameters<T> : Parameters<T>;

type MockGetImplementation<T extends FunctionLike> =
  IsAny<T> extends true ? any : NormalizedProcedure<T>;

type ClassProcedure<T extends Constructor> = (
  this: InstanceType<T>,
  ...args: ConstructorParameters<T>
) => InstanceType<T>;

type ClassMockImplementation<T extends Constructor> =
  | (new (...args: ConstructorParameters<T>) => InstanceType<T>)
  | ((
      this: InstanceType<T>,
      ...args: ConstructorParameters<T>
    ) => InstanceType<T> | void);

type FunctionMockImplementation<T extends Procedure> =
  | ((
      ...args: Parameters<IsAny<T> extends true ? Procedure : T>
    ) => ReturnType<T>)
  | (IsAny<T> extends true
      ? Constructor
      : T extends Constructor
        ? new (...args: ConstructorParameters<T>) => InstanceType<T>
        : new (...args: Parameters<T>) => ReturnType<T>);

// A class can implement a mock that is called with `new`.
export type MockImplementation<
  T extends Procedure | Constructor = Procedure | Constructor,
> = T extends Procedure
  ? FunctionMockImplementation<T>
  : T extends Constructor
    ? ClassMockImplementation<T>
    : NormalizedProcedure<FunctionLike>;

interface MockInstanceBase<T extends FunctionLike = FunctionLike> {
  _isMockFunction: true;
  /**
   * Returns the mock name string set by calling `.mockName()`
   */
  getMockName(): string;
  /**
   * Sets the mock name for this mock.
   */
  mockName(name: string): this;
  mock: MockContext<T>;
  /**
   * Clears all information about every call.
   */
  mockClear(): this;
  /**
   * Does what `mockClear` does and resets inner implementation to the original function.
   */
  mockReset(): this;
  /**
   * Does what `mockReset` does and restores original descriptors of spied-on objects.
   */
  mockRestore(): void;
  /**
   * Restores the mock when it leaves a `using` scope.
   */
  [Symbol.dispose](): void;
  /**
   * Return the `this` context from the method without invoking the actual implementation.
   */
  mockReturnThis(): this;
  /**
   * Accepts a value that will be returned whenever the mock function is called.
   */
  mockReturnValue(value: ReturnType<T>): this;
  /**
   * Accepts a value that will be returned for one call to the mock function.
   */
  mockReturnValueOnce(value: ReturnType<T>): this;
  /**
   * Accepts a value that will be thrown whenever the mock function is called.
   */
  mockThrow(value: unknown): this;
  /**
   * Accepts a value that will be thrown during the next function call.
   */
  mockThrowOnce(value: unknown): this;
  /**
   * Accepts a value that will be resolved when the async function is called.
   */
  mockResolvedValue(value: Awaited<ReturnType<T>>): this;
  /**
   * Accepts a value that will be resolved during the next function call.
   */
  mockResolvedValueOnce(value: Awaited<ReturnType<T>>): this;
  /**
   * Accepts an error that will be rejected when async function is called.
   */
  mockRejectedValue(error: unknown): this;
  /**
   * Accepts a value that will be rejected during the next function call.
   */
  mockRejectedValueOnce(error: unknown): this;
}

export interface MockInstance<
  T extends FunctionLike = any,
> extends MockInstanceBase<T> {
  /**
   * Returns current mock implementation if there is one.
   */
  getMockImplementation(): MockGetImplementation<T> | undefined;
  /**
   * Accepts a function or class that should be used as the implementation of the mock.
   */
  mockImplementation(fn: FunctionMockImplementation<T>): this;
  /**
   * Accepts a function or class that will be used as an implementation of the mock for one call to the mocked function.
   */
  mockImplementationOnce(fn: FunctionMockImplementation<T>): this;
  /**
   * Accepts a function or class which should be temporarily used as the implementation of the mock while the callback is being executed.
   */
  withImplementation<T2>(
    fn: FunctionMockImplementation<T>,
    callback: () => T2,
  ): T2 extends Promise<unknown> ? Promise<this> : this;
}

export interface MockClassInstance<
  T extends Constructor = Constructor,
> extends MockInstanceBase<ClassProcedure<T>> {
  /**
   * Returns current mock implementation if there is one.
   */
  getMockImplementation(): ClassMockImplementation<T> | undefined;
  /**
   * Accepts a function or class that should be used as the implementation of the mock.
   */
  mockImplementation(fn: ClassMockImplementation<T>): this;
  /**
   * Accepts a function or class that will be used as an implementation of the mock for one call to the mocked function.
   */
  mockImplementationOnce(fn: ClassMockImplementation<T>): this;
  /**
   * Accepts a function or class which should be temporarily used as the implementation of the mock while the callback is being executed.
   */
  withImplementation<T2>(
    fn: ClassMockImplementation<T>,
    callback: () => T2,
  ): T2 extends Promise<unknown> ? Promise<this> : this;
}

export interface Mock<
  T extends FunctionLike = FunctionLike,
> extends MockInstance<T> {
  new (...args: Parameters<T>): ReturnType<T>;
  (...args: Parameters<T>): ReturnType<T>;
}

export type MockFn = {
  <T extends FunctionLike = FunctionLike>(fn?: T): Mock<T>;
  // The second type parameter keeps `typeof rs.fn<Signature>` off this overload.
  <T extends Constructor<I>, I>(fn: T): T & MockedClassBase<T>;
  // `ReturnType<typeof rs.fn>` reads the last overload and must stay `Mock`.
  (fn?: FunctionLike): Mock;
};

export type WaitForCallback<T> = () => MaybePromise<T>;

export type WaitForOptions = {
  timeout?: number;
  interval?: number;
};

export type WaitUntilOptions = {
  timeout?: number;
  interval?: number;
};

/**
 * Options for mockObject
 */
export type MockOptions = {
  /**
   * If `true`, the original implementation will be kept.
   * All methods will call the original implementation, but you can still track the calls.
   */
  spy?: boolean;
};

/**
 * Options for rs.mock module mocking.
 * Supports `{ spy: true }` or `{ mock: true }`.
 */
export type MockModuleOptions =
  | {
      /**
       * If `true`, the module will be auto-mocked but the original implementations
       * will be preserved - all exports will be wrapped in spy functions that track calls.
       */
      spy: true;
    }
  | {
      /**
       * If `true`, the module will be auto-mocked with all exports replaced by mock functions.
       * Original implementations will NOT be preserved.
       */
      mock: true;
    };

// Helper types for mocking
type MockProcedure = (...args: any[]) => any;

// Mocked class constructor type - preserves both the constructor signature and mock capabilities
type MockedClassBase<T extends Constructor> = MockClassInstance<T> & {
  new (...args: ConstructorParameters<T>): InstanceType<T>;
  prototype: InstanceType<T>;
};

export type MockedClass<T extends Constructor> = MockedClassBase<T> &
  MockedObject<T>;

type MockedClassDeep<T extends Constructor> = MockedClassBase<T> &
  MockedObjectDeep<T>;

type Methods<T> = {
  [K in keyof T]: T[K] extends MockProcedure ? K : never;
}[keyof T];

type Properties<T> = {
  [K in keyof T]: T[K] extends MockProcedure ? never : K;
}[keyof T];

// A mock-wrapped callable. Stripping `this` keeps `mocked(args)` callable
// without a receiver for methods typed with an explicit `this`, which a bare
// `T` would break — but when a `this` parameter is present,
// `OmitThisParameter<T>` rebuilds a bare call signature and drops `T`'s
// construct signature, so `ConstructSignature<T>` re-extracts it (the tuple
// wrapping avoids distributing over union members). `T`'s real signatures come
// before `Mock<T>` so a construct+call member keeps its real construct
// signature at `new mocked.fn()` sites (`Mock<T>`'s synthetic `new` returns
// `ReturnType<T>` and would otherwise shadow it).
type ConstructSignature<T> = [T] extends [new (...args: infer A) => infer R]
  ? new (...args: A) => R
  : unknown;

type MockedCallable<T extends MockProcedure> = OmitThisParameter<T> &
  ConstructSignature<T> &
  Mock<T>;

// The extra `{ [K in keyof T]: T[K] }` restores named/static properties that
// `OmitThisParameter` drops when it rebuilds a this-less call signature.
export type MockedFunction<T extends MockProcedure> = MockedCallable<T> & {
  [K in keyof T]: T[K];
};

export type MockedFunctionDeep<T extends MockProcedure> = MockedCallable<T> &
  MockedObjectDeep<T>;

export type MockedObject<T> = {
  [K in Methods<T>]: T[K] extends MockProcedure ? MockedFunction<T[K]> : T[K];
} & { [K in Properties<T>]: T[K] };

export type MockedObjectDeep<T> = {
  [K in Methods<T>]: T[K] extends MockProcedure
    ? MockedFunctionDeep<T[K]>
    : T[K];
} & { [K in Properties<T>]: MaybeMockedDeep<T[K]> };

export type Mocked<T> = T extends MockProcedure
  ? MockedFunction<T>
  : T extends Constructor
    ? MockedClass<T>
    : T extends object
      ? MockedObject<T>
      : T;

export type MaybeMockedDeep<T> = T extends MockProcedure
  ? MockedFunctionDeep<T>
  : T extends Constructor
    ? MockedClassDeep<T>
    : T extends object
      ? MockedObjectDeep<T>
      : T;

export type MaybePartiallyMocked<T> = Mocked<T>;

export type MaybePartiallyMockedDeep<T> = MaybeMockedDeep<T>;

export type DisposableRstestUtilities = RstestUtilities & {
  /**
   * Restores the resource created by the current utility call when it leaves a `using` scope.
   */
  [Symbol.dispose](): void;
};

export interface RstestUtilities {
  /**
   * Creates a spy on a function.
   */
  fn: MockFn;
  /**
   * Creates a spy on a method of an object
   */
  spyOn: {
    <T extends Record<string, any>, K extends keyof T>(
      obj: T & Record<K, FunctionLike>,
      methodName: K,
      accessType?: 'get' | 'set',
    ): MockInstance<T[K]>;
    <T extends Record<string, any>, K extends keyof T>(
      obj: T & Record<K, Constructor>,
      methodName: K,
    ): MockClassInstance<T[K]>;
    <T extends Record<string, any>, K extends keyof T>(
      obj: T,
      methodName: K,
      accessType?: 'get' | 'set',
    ): MockInstance<T[K]>;
  };

  /**
   * Determines if the given function is a mocked function.
   */
  isMockFunction: (fn: any) => fn is MockInstance;

  /**
   * Deeply mocks properties and methods of a given object
   * in the same way as `rstest.mock()` mocks module exports.
   *
   * @example
   * ```ts
   * const original = {
   *   simple: () => 'value',
   *   nested: {
   *     method: () => 'real'
   *   },
   *   prop: 'foo',
   * }
   *
   * const mocked = rstest.mockObject(original)
   * expect(mocked.simple()).toBe(undefined)
   * expect(mocked.nested.method()).toBe(undefined)
   * expect(mocked.prop).toBe('foo')
   *
   * mocked.simple.mockReturnValue('mocked')
   * expect(mocked.simple()).toBe('mocked')
   *
   * // With spy option to keep original implementations
   * const spied = rstest.mockObject(original, { spy: true })
   * expect(spied.simple()).toBe('value')
   * expect(spied.simple).toHaveBeenCalled()
   * ```
   *
   * @param value - The object to be mocked
   * @param options - Mock options
   * @returns A deeply mocked version of the input object
   */
  mockObject: <T>(value: T, options?: MockOptions) => MaybeMockedDeep<T>;

  /**
   * Type helper for TypeScript. Just returns the object that was passed.
   *
   * When `partial` is `true` it will expect a `Partial<T>` as a return value.
   * By default, this will only make TypeScript believe that the first level values are mocked.
   * You can pass down `{ deep: true }` as a second argument to tell TypeScript
   * that the whole object is mocked, if it actually is.
   *
   * @example
   * ```ts
   * import example from './example.js'
   *
   * rstest.mock('./example.js')
   *
   * test('1 + 1 equals 10', async () => {
   *   rstest.mocked(example.calc).mockReturnValue(10)
   *   expect(example.calc(1, '+', 1)).toBe(10)
   * })
   * ```
   * @param item - Anything that can be mocked
   * @returns The same item with mocked type
   */
  mocked: (<T>(item: T, deep?: false) => Mocked<T>) &
    (<T>(item: T, deep: true) => MaybeMockedDeep<T>) &
    (<T>(item: T, options: { partial?: false; deep?: false }) => Mocked<T>) &
    (<T>(
      item: T,
      options: { partial?: false; deep: true },
    ) => MaybeMockedDeep<T>) &
    (<T>(
      item: T,
      options: { partial: true; deep?: false },
    ) => MaybePartiallyMocked<T>) &
    (<T>(
      item: T,
      options: { partial: true; deep: true },
    ) => MaybePartiallyMockedDeep<T>);

  /**
   * Calls `mockClear` on mocks in the current project that have recorded calls.
   */
  clearAllMocks: () => RstestUtilities;
  /**
   * Clears call history and restores the initial implementation of every mock
   * in the current project, discarding queued one-time implementations. Calls
   * `mockReset` on mocks with recorded calls or implementation settings.
   */
  resetAllMocks: () => RstestUtilities;
  /**
   * Restores the original descriptors of objects spied on with `rs.spyOn()`.
   * This does not clear mock call history or reset mock implementations. Standalone mocks created with `rs.fn()` are not affected.
   */
  restoreAllMocks: () => RstestUtilities;

  /**
   * Mock a module.
   *
   * When called with a factory function, the module will be replaced with the return value of the factory.
   * When called with `{ spy: true }`, the module will be auto-mocked but the original implementations
   * will be preserved - all exports will be wrapped in spy functions that track calls.
   *
   * @example
   * ```ts
   * // Replace module with factory
   * rs.mock('./module', () => ({ fn: rs.fn() }))
   *
   * // Auto-mock with spy mode - keeps original implementations
   * rs.mock('./module', { spy: true })
   * ```
   */
  mock<T = unknown>(
    moduleName: string | Promise<T>,
    factoryOrOptions?: MockFactory<T> | MockModuleOptions,
  ): void;

  /**
   * Mock a module (CommonJS require)
   */
  mockRequire: <T = unknown>(
    moduleName: string,
    factoryOrOptions?: (() => T) | MockModuleOptions,
  ) => void;

  /**
   * Mock a module, not hoisted.
   *
   * When called with `{ spy: true }`, the module will be auto-mocked but the original implementations
   * will be preserved - all exports will be wrapped in spy functions that track calls.
   */
  doMock<T = unknown>(
    moduleName: string | Promise<T>,
    factoryOrOptions?: MockFactory<T> | MockModuleOptions,
  ): void;

  /**
   * Mock a module, not hoisted (CommonJS require).
   */
  doMockRequire: <T = unknown>(
    moduleName: string,
    factoryOrOptions?: (() => T) | MockModuleOptions,
  ) => void;

  /**
   * Hoisted mock function.
   */
  hoisted: <T = unknown>(fn: () => T) => T;

  /**
   * Removes module from the mocked registry.
   */
  unmock: (path: string) => void;

  /**
   * Removes CommonJS require module from the mocked registry.
   */
  unmockRequire: (path: string) => void;

  /**
   * Removes module from the mocked registry, not hoisted.
   */
  doUnmock: (path: string) => void;

  /**
   * Removes CommonJS require module from the mocked registry, not hoisted.
   */
  doUnmockRequire: (path: string) => void;

  /**
   * Imports a module with all of its properties (including nested properties) mocked.
   */
  importMock: <T = Record<string, unknown>>(path: string) => Promise<T>;

  /**
   * Imports a module with all of its properties (including nested properties) mocked.
   */
  requireMock: <T = Record<string, unknown>>(path: string) => T;

  /**
   * Import and return the actual module instead of a mock, bypassing all checks on whether the module should receive a mock implementation or not.
   */
  importActual: <T = Record<string, unknown>>(path: string) => Promise<T>;

  /**
   * Require and return the actual module instead of a mock, bypassing all checks on whether the module should receive a mock implementation or not.
   */
  requireActual: <T = Record<string, unknown>>(path: string) => T;

  /**
   * Resets modules registry by clearing the cache of all modules.
   */
  resetModules: () => RstestUtilities;

  /**
   * Changes the value of an environment variable in the current runtime env store.
   * Uses `process.env` in Node.js and runtime env store in browser mode.
   */
  stubEnv: (
    name: string,
    value: string | undefined,
  ) => DisposableRstestUtilities;

  /**
   * Restores all env values that were changed with `rstest.stubEnv`.
   */
  unstubAllEnvs: () => RstestUtilities;

  /**
   * Changes the value of global variable.
   */
  stubGlobal: (
    name: string | number | symbol,
    value: unknown,
  ) => DisposableRstestUtilities;

  /**
   * Restores all global variables that were changed with `rstest.stubGlobal`.
   */
  unstubAllGlobals: () => RstestUtilities;

  /**
   * Update runtime config for the current test.
   */
  setConfig: (config: RuntimeOptions) => void;

  /**
   * Get runtime config for the current test.
   */
  getConfig: () => RuntimeOptions &
    Pick<RuntimeConfig, 'expect'> & {
      /** Name of the current project. */
      project: string;
    };
  /**
   * Returns the remaining time for the active test or hook operation.
   *
   * @internal Used by integrations that run asynchronous operations outside
   * the core runner, such as `@rstest/playwright`.
   */
  getCurrentTimeout: () => number | undefined;

  /**
   * Reset runtime config that were changed with `rstest.setConfig`.
   */
  resetConfig: () => void;

  /**
   * Mocks timers using `@sinonjs/fake-timers`.
   */
  useFakeTimers: (config?: FakeTimerInstallOpts) => DisposableRstestUtilities;
  useRealTimers: () => RstestUtilities;
  isFakeTimers: () => boolean;
  /**
   * Set the current system time used by fake timers.
   */
  setSystemTime: (now?: FakeTimerSystemTime) => RstestUtilities;
  getRealSystemTime: () => number;
  getRealTimers: () => RealTimers;

  runAllTicks: () => RstestUtilities;
  runAllTimers: () => RstestUtilities;
  runAllTimersAsync: () => Promise<RstestUtilities>;
  runOnlyPendingTimers: () => RstestUtilities;
  runOnlyPendingTimersAsync: () => Promise<RstestUtilities>;

  advanceTimersByTime: (ms: FakeTimerTickTime) => RstestUtilities;
  advanceTimersByTimeAsync: (ms: FakeTimerTickTime) => Promise<RstestUtilities>;
  advanceTimersToNextTimer: (steps?: number) => RstestUtilities;
  advanceTimersToNextTimerAsync: (steps?: number) => Promise<RstestUtilities>;
  advanceTimersToNextFrame: () => RstestUtilities;
  jumpTimersByTime: (ms: FakeTimerTickTime) => RstestUtilities;
  setTimerTickMode: (mode: FakeTimerTickMode) => RstestUtilities;

  /**
   * Returns the number of fake timers still left to run.
   */
  getTimerCount: () => number;
  /**
   * Removes all timers that are scheduled to run.
   */
  clearAllTimers: () => RstestUtilities;

  /**
   * Retry callback until it succeeds (doesn't throw) or timeout is reached.
   * If timeout is reached, throws the last error from the callback.
   */
  waitFor: <T>(
    callback: WaitForCallback<T>,
    options?: number | WaitForOptions,
  ) => Promise<T>;

  /**
   * Retry callback until it returns a truthy value or timeout is reached.
   * If callback throws, it interrupts immediately and throws that error.
   * If timeout is reached, throws an error.
   */
  waitUntil: <T>(
    callback: () => MaybePromise<T>,
    options?: number | WaitUntilOptions,
  ) => Promise<Truthy<Awaited<T>>>;
}
