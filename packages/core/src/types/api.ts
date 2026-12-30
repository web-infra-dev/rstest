import type { assert } from 'chai';
import type { ExpectStatic } from './expect';
import type { RstestUtilities } from './mock';
import type {
  AfterAllListener,
  AfterEachListener,
  BeforeAllListener,
  BeforeEachListener,
  RawTestResult,
  SerializedError,
  TaskMeta,
} from './testSuite';
import type { MaybePromise } from './utils';

export interface TestContext {
  /**
   * Metadata of the current test
   */
  task: {
    /** A stable, unique identifier for the test */
    id: string;
    /** Test name provided by user */
    name: string;
    /** Name of the owning project when provided by the runner */
    project?: string;
    /** Absolute path of the current test file when provided by the runner */
    filepath?: string;
    /** Absolute path of the current project's root directory. */
    projectRoot?: string;
    /** Current retry index, starting at 0 for the initial attempt. */
    retryCount: number;
    /** Current repeat index, starting at 0 for the initial run. */
    repeatCount: number;
    /** Result of the current test, undefined if the test is not run yet */
    result?: RawTestResult;
    /** Mutable metadata copied to the current test result. */
    meta: TaskMeta;
  };
  /** Signal aborted with the timeout error when the current attempt times out. */
  readonly signal: AbortSignal;
  expect: RstestExpect;
  /** Skip the current test during execution. */
  skip: () => never;
  onTestFinished: RunnerAPI['onTestFinished'];
  onTestFailed: RunnerAPI['onTestFailed'];
}

export type TestCallbackFn<ExtraContext = object> = (
  context: TestContext & ExtraContext,
) => MaybePromise<void>;

export type RetryOption =
  | number
  | {
      /**
       * Number of times to retry the test if it fails.
       * @default 0
       */
      count?: number;
      /**
       * Delay in milliseconds between retry attempts.
       * @default 0
       */
      delay?: number;
      /**
       * Condition to determine whether a failed test should be retried.
       * Can be a `RegExp` tested against the error message, or a predicate
       * receiving the last `SerializedError` of the failed attempt.
       */
      condition?: RegExp | ((error: SerializedError) => boolean);
    };

/**
 * Per-test options accepted as the second argument of `test` / `it` / `test.each` /
 * `test.for`. Passing a plain `number` as the last argument is equivalent to
 * `{ timeout: n }`.
 *
 * Declared as an `interface` so consumers can use module augmentation to add
 * fields in the future without breaking source compatibility.
 */
export interface TestOptions {
  /**
   * Per-test timeout in milliseconds. Overrides `test.testTimeout`.
   */
  timeout?: number;
  /**
   * Retry configuration when the test fails. Overrides enclosing suite options
   * and `test.retry`.
   *
   * @default 0
   */
  retry?: RetryOption;
  /**
   * Number of times to re-run the test after it has already passed. The test is
   * considered failed as soon as any run fails. Total executions per case is
   * `repeats + 1`. Orthogonal to `retry`: each repeat independently honors the
   * configured retry budget. Overrides the global `repeats` default.
   *
   * @default 0
   */
  repeats?: number;
  /**
   * Initial metadata for this test or suite. Suite metadata is inherited by
   * descendant suites and tests; child metadata overrides inherited keys.
   */
  meta?: TaskMeta;
}

/**
 * The two accepted call shapes shared by `test` / `it` and the functions returned
 * by `test.each` / `test.for`:
 * - `(name, fn, timeout?)` — test function second, with an optional numeric timeout
 *   last (kept for Jest compatibility; shorthand for `{ timeout: n }`).
 * - `(name, options, fn?)` — `TestOptions` object as the second argument.
 *
 * The function-first overload is listed first so the common `test(name, fn)` case
 * binds the callback's context types — a function value is otherwise assignable to
 * the all-optional `TestOptions`, which would swallow contextual typing.
 */
type TestCall<Fn> = {
  (description: string | RuntimeFunction, fn?: Fn, timeout?: number): void;
  (description: string | RuntimeFunction, options: TestOptions, fn?: Fn): void;
};

type TestFn<ExtraContext = object> = TestCall<TestCallbackFn<ExtraContext>>;

// Without an explicit row type on the tag, infer it from the callback instead.
// The template itself provides no type information about the column names.
type TemplateCall<Args extends unknown[] = []> = {
  <T extends object = Record<string, unknown>>(
    description: string | RuntimeFunction,
    fn?: (param: T, ...args: Args) => MaybePromise<void>,
    timeout?: number,
  ): void;
  <T extends object = Record<string, unknown>>(
    description: string | RuntimeFunction,
    options: TestOptions,
    fn?: (param: T, ...args: Args) => MaybePromise<void>,
  ): void;
};

export type TestEachFn = {
  (strings: TemplateStringsArray, ...expressions: unknown[]): TemplateCall;
  <T extends Record<string, unknown>>(
    cases: readonly T[],
  ): TestCall<(param: T) => MaybePromise<void>>;
  <T extends readonly [unknown, ...unknown[]]>(
    cases: readonly T[],
  ): TestCall<(...args: [...T]) => MaybePromise<void>>;
  <T extends readonly unknown[]>(
    cases: readonly T[],
  ): TestCall<(...args: [...T]) => MaybePromise<void>>;
  <T>(cases: readonly T[]): TestCall<(param: T) => MaybePromise<void>>;
  <T extends object>(
    strings: TemplateStringsArray,
    ...expressions: unknown[]
  ): TestCall<(param: T) => MaybePromise<void>>;
};

export interface TestForFn<ExtraContext = object> {
  (
    strings: TemplateStringsArray,
    ...expressions: unknown[]
  ): TemplateCall<[context: TestContext & ExtraContext]>;
  <T>(
    cases: readonly T[],
  ): TestCall<
    (param: T, context: TestContext & ExtraContext) => MaybePromise<void>
  >;
  <T extends object>(
    strings: TemplateStringsArray,
    ...expressions: unknown[]
  ): TestCall<
    (param: T, context: TestContext & ExtraContext) => MaybePromise<void>
  >;
}

/**
 * The two accepted call shapes for `describe` and the functions returned by
 * `describe.each` / `describe.for`, mirroring `TestCall`:
 * - `(name, fn, timeout?)` — suite function second, optional numeric timeout last.
 * - `(name, options, fn?)` — `TestOptions` object as the second argument.
 *
 * Suite-level options propagate to descendant cases as inheritable defaults.
 */
type DescribeCall<Fn> = {
  (description: string | RuntimeFunction, fn?: Fn, timeout?: number): void;
  (description: string | RuntimeFunction, options: TestOptions, fn?: Fn): void;
};

export type DescribeEachFn = {
  (strings: TemplateStringsArray, ...expressions: unknown[]): TemplateCall;
  <T extends Record<string, unknown>>(
    cases: readonly T[],
  ): DescribeCall<(param: T) => MaybePromise<void>>;
  <T extends readonly [unknown, ...unknown[]]>(
    cases: readonly T[],
  ): DescribeCall<(...args: [...T]) => MaybePromise<void>>;
  <T extends readonly unknown[]>(
    cases: readonly T[],
  ): DescribeCall<(...args: [...T]) => MaybePromise<void>>;
  <T>(cases: readonly T[]): DescribeCall<(param: T) => MaybePromise<void>>;
  <T extends object>(
    strings: TemplateStringsArray,
    ...expressions: unknown[]
  ): DescribeCall<(param: T) => MaybePromise<void>>;
};

export type DescribeForFn = {
  (strings: TemplateStringsArray, ...expressions: unknown[]): TemplateCall;
  <T>(cases: readonly T[]): DescribeCall<(param: T) => MaybePromise<void>>;
  <T extends object>(
    strings: TemplateStringsArray,
    ...expressions: unknown[]
  ): DescribeCall<(param: T) => MaybePromise<void>>;
};

export type TestAPI<ExtraContext = object> = TestFn<ExtraContext> & {
  each: TestEachFn;
  for: TestForFn<ExtraContext>;
  fails: TestAPI<ExtraContext>;
  concurrent: TestAPI<ExtraContext>;
  sequential: TestAPI<ExtraContext>;
  only: TestAPI<ExtraContext>;
  skip: TestAPI<ExtraContext>;
  todo: TestAPI<ExtraContext>;
  runIf: (condition: boolean) => TestAPI<ExtraContext>;
  skipIf: (condition: boolean) => TestAPI<ExtraContext>;
};

type DescribeFn = DescribeCall<() => MaybePromise<void>>;

export type DescribeAPI = DescribeFn & {
  each: DescribeEachFn;
  for: DescribeForFn;
  only: DescribeAPI;
  skip: DescribeAPI;
  runIf: (condition: boolean) => DescribeAPI;
  skipIf: (condition: boolean) => DescribeAPI;
  todo: DescribeAPI;
  concurrent: DescribeAPI;
  sequential: DescribeAPI;
};

type FixtureOptions = {
  /**
   * Whether to automatically set up current fixture, even though it's not being used in tests.
   */
  auto?: boolean;
};

export type FileFixtureOptions = {
  /**
   * Keep one fixture instance for the duration of the current test file.
   */
  scope: 'file';
};

export type WorkerFixtureOptions = {
  /**
   * Keep one fixture instance for the duration of the current worker.
   */
  scope: 'worker';
};

export type Use<T> = (value: T) => Promise<void>;

export type FixtureCleanup = () => MaybePromise<void>;

export type FixtureLifecycle = {
  /**
   * Register one cleanup callback for the fixture.
   */
  onCleanup: (cleanup: FixtureCleanup) => void;
};

type FixtureFn<T, K extends keyof T, ExtraContext> = (
  context: Omit<T, K> & ExtraContext,
  use: Use<T[K]>,
) => Promise<void>;

type Fixture<T, K extends keyof T, ExtraContext = object> = ((
  ...args: any
) => any) extends T[K]
  ? T[K] extends any
    ? FixtureFn<T, K, Omit<ExtraContext, Exclude<keyof T, K>>>
    : never
  : | T[K]
    | (T[K] extends any
        ? FixtureFn<T, K, Omit<ExtraContext, Exclude<keyof T, K>>>
        : never);

export type Fixtures<
  T extends Record<string, any> = object,
  ExtraContext = object,
> = {
  [K in keyof T]:
    | Fixture<T, K, ExtraContext & TestContext>
    | [Fixture<T, K, ExtraContext & TestContext>, FixtureOptions?];
};

export type NormalizedFixture = {
  isFn: boolean;
  deps?: string[];
  value: FixtureFn<any, any, any> | any;
  options?: FixtureOptions;
  mode?: 'return';
  scope?: 'worker' | 'file';
};

export type NormalizedFixtures = Record<string, NormalizedFixture>;

type MergeFixtureContext<Context, Added extends Record<string, any>> = {
  [K in keyof Context | keyof Added]: K extends keyof Added
    ? Added[K]
    : K extends keyof Context
      ? Context[K]
      : never;
};

type MergeNamedFixtureContext<
  Context,
  Name extends string,
  Value,
> = Name extends string
  ? MergeFixtureContext<Context, Record<Name, Value>>
  : never;

type AsciiLowercaseLetter =
  | 'a'
  | 'b'
  | 'c'
  | 'd'
  | 'e'
  | 'f'
  | 'g'
  | 'h'
  | 'i'
  | 'j'
  | 'k'
  | 'l'
  | 'm'
  | 'n'
  | 'o'
  | 'p'
  | 'q'
  | 'r'
  | 's'
  | 't'
  | 'u'
  | 'v'
  | 'w'
  | 'x'
  | 'y'
  | 'z';

type IdentifierStart =
  AsciiLowercaseLetter | Uppercase<AsciiLowercaseLetter> | '$' | '_';
type IdentifierPart =
  IdentifierStart | '0' | '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9';

type IsIdentifierRest<Name extends string> = string extends Name
  ? false
  : Name extends ''
    ? true
    : Name extends `${infer First}${infer Rest}`
      ? First extends IdentifierPart
        ? IsIdentifierRest<Rest>
        : false
      : false;

type IsIdentifier<Name extends string> = string extends Name
  ? false
  : Name extends `${infer First}${infer Rest}`
    ? First extends IdentifierStart
      ? IsIdentifierRest<Rest>
      : false
    : false;

type ReservedNamedFixtureName = keyof TestContext | '_useLocalExpect';

type NamedFixtureName<Name extends string> =
  Name extends ReservedNamedFixtureName
    ? never
    : IsIdentifier<Name> extends true
      ? Name
      : never;

// This must match runtime `typeof value === 'function'`, including broadly
// typed Function and CallableFunction values without call signatures.
// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
type RuntimeFunction = Function;

type NamedFixture<Value, Context> =
  | (Value extends RuntimeFunction ? never : Value)
  | ((context: Context, lifecycle: FixtureLifecycle) => MaybePromise<Value>);

type TestFixtureName<
  Name extends string,
  FileFixtures,
  WorkerFixtures,
> = Name extends keyof FileFixtures | keyof WorkerFixtures
  ? never
  : NamedFixtureName<Name>;

type ScopedFixtureName<
  Name extends string,
  TestFixtures,
  FileFixtures,
  WorkerFixtures,
> = Name extends keyof TestFixtures | keyof FileFixtures | keyof WorkerFixtures
  ? never
  : NamedFixtureName<Name>;

type TestExtend<TestFixtures, FileFixtures, WorkerFixtures> = {
  <T extends Record<string, any> = object>(
    fixtures: Fixtures<T, TestFixtures & FileFixtures & WorkerFixtures> &
      Partial<Record<keyof FileFixtures | keyof WorkerFixtures, never>>,
  ): TestAPIs<
    MergeFixtureContext<TestFixtures, T>,
    FileFixtures,
    WorkerFixtures
  >;
  <Name extends string, Value>(
    name: TestFixtureName<Name, FileFixtures, WorkerFixtures>,
    fixture: NamedFixture<
      Value,
      Omit<TestContext & TestFixtures & FileFixtures & WorkerFixtures, Name>
    >,
  ): TestAPIs<
    MergeNamedFixtureContext<TestFixtures, Name, Value>,
    FileFixtures,
    WorkerFixtures
  >;
  <Name extends string, Value>(
    name: ScopedFixtureName<Name, TestFixtures, FileFixtures, WorkerFixtures>,
    options: WorkerFixtureOptions,
    fixture: NamedFixture<Value, Omit<WorkerFixtures, Name>>,
  ): TestAPIs<
    TestFixtures,
    FileFixtures,
    MergeNamedFixtureContext<WorkerFixtures, Name, Value>
  >;
  <Name extends string, Value>(
    name: ScopedFixtureName<Name, TestFixtures, FileFixtures, WorkerFixtures>,
    options: FileFixtureOptions,
    fixture: NamedFixture<Value, Omit<FileFixtures & WorkerFixtures, Name>>,
  ): TestAPIs<
    TestFixtures,
    MergeNamedFixtureContext<FileFixtures, Name, Value>,
    WorkerFixtures
  >;
};

export type TestAPIs<
  TestFixtures = object,
  FileFixtures = object,
  WorkerFixtures = object,
> = TestAPI<TestFixtures & FileFixtures & WorkerFixtures> & {
  extend: TestExtend<TestFixtures, FileFixtures, WorkerFixtures>;
};

export type OnTestFinishedHandler = (ctx: TestContext) => MaybePromise<void>;

export type OnTestFailedHandler = (ctx: TestContext) => MaybePromise<void>;

export type RunnerAPI = {
  describe: DescribeAPI;
  it: TestAPIs;
  test: TestAPIs;
  beforeAll: (fn: BeforeAllListener, timeout?: number) => void;
  afterAll: (fn: AfterAllListener, timeout?: number) => void;
  beforeEach: <ExtraContext = object>(
    fn: BeforeEachListener<ExtraContext>,
    timeout?: number,
  ) => void;
  afterEach: <ExtraContext = object>(
    fn: AfterEachListener<ExtraContext>,
    timeout?: number,
  ) => void;
  onTestFinished: (fn: OnTestFinishedHandler, timeout?: number) => void;
  onTestFailed: (fn: OnTestFailedHandler, timeout?: number) => void;
};

export type RstestExpect = ExpectStatic;

export type Rstest = RunnerAPI & {
  expect: RstestExpect;
  assert: typeof assert;
  rstest: RstestUtilities;
  rs: RstestUtilities;
};
