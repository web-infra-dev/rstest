import type { SnapshotResult } from '@vitest/snapshot';
import type { FileCoverageData } from 'istanbul-lib-coverage';
import type {
  NormalizedFixtures,
  OnTestFinishedHandler,
  RetryOption,
  TestContext,
} from './api';
import type { BrowserName } from './config';
import type { ConsoleStreamType, MaybePromise, TestPath } from './utils';

export type TestRunMode = 'run' | 'skip' | 'todo' | 'only';

type ActiveTimeoutContext = {
  /** @internal Active hook or fixture deadline. */
  activeTimeout?: number;
  /** @internal Start time for the active hook or fixture deadline. */
  activeTimeoutStartTime?: number;
};

export type TaskMetaValue =
  | string
  | number
  | boolean
  | null
  | TaskMetaValue[]
  | { [key: string]: TaskMetaValue };

export type TaskMeta = Record<string, TaskMetaValue>;

// Mirrors @vitest/expect's TaskResult.state literals, deliberately not the public TestResultStatus.
export type TaskState = 'pass' | 'fail';

export interface TaskResult {
  /**
   * State of the task. Inherits the `task.mode` during collection.
   * When the task has finished, it will be changed to `pass` or `fail`.
   * - **pass**: task ran successfully
   * - **fail**: task failed
   */
  state: TaskState;
  /**
   * Errors that occurred during the task execution. It is possible to have several errors
   * if `expect.soft()` failed multiple times or `retry` was triggered.
   */
  errors?: SerializedError[];
}

export type Location = {
  line: number;
  column: number;
};

export type RawTestCaseInfo = {
  testId: string;
  testPath: TestPath;
  name: string;
  /** @internal Set only when another test has the same full title. */
  screenshotNameSuffix?: string;
  timeout?: number;
  parentNames?: string[];
  project: string;
  startTime?: number;
  /** Only included when `includeTaskLocation` config is enabled */
  location?: Location;
  /** Best-effort: semantics may change independently of the stable reporter contract. */
  meta?: TaskMeta;
  type: 'case';
  runMode: TestRunMode;
};

export type RawTestCaseFailureInfo = RawTestCaseInfo & {
  retryCount?: number;
  errors?: SerializedError[];
};

export type TestCaseInfo = RawTestCaseInfo & {
  fullName: string;
  relativeTestPath: string;
};

export type FixtureContextParamIndex = 0 | 1 | null;

export type TestCase = RawTestCaseInfo & {
  originalFn?: (context: TestContext) => void | Promise<void>;
  /** @internal Parameter index of the fixture context (`0` for `test`, `1` for `test.for`, `null` for `test.each`). */
  fixtureContextParamIndex?: FixtureContextParamIndex;
  fn?: (context: TestContext) => void | Promise<void>;
  fails?: boolean;
  each?: boolean;
  fixtures?: NormalizedFixtures;
  concurrent?: boolean;
  /** @internal True when the case is nested in a concurrently running suite. */
  inConcurrentScope?: boolean;
  sequential?: boolean;
  inTestEach?: boolean;
  context: TestContext;
  only?: boolean;
  /**
   * Per-test override for retry behavior on failure. When undefined,
   * the runner falls back to `runtimeConfig.retry`.
   */
  retry?: RetryOption;
  /**
   * Number of additional runs to perform on top of the first run; any failure
   * short-circuits remaining repeats. Falls back to `runtimeConfig.repeats`.
   */
  repeats?: number;
  /**
   * @internal Rebound to a fresh per-attempt array by `TestRunner` so async
   * assertion checks (`@vitest/expect`, `expect.poll`, snapshot matchers) stay
   * scoped to the active attempt.
   */
  onFinished: OnTestFinishedHandler[];
  /**
   * Store promises (from async expects) to wait for them before finishing the test
   */
  promises?: Promise<any>[];
  /**
   * Store stack trace error created when test is registered, used for trace original position
   */
  stackTraceError: Error;
  /**
   * Result of the task. if `expect.soft()` failed multiple times or `retry` was triggered.
   */
  result?: TaskResult;
} & ActiveTimeoutContext;

export interface SuiteContext {
  /** Absolute path of the current test file. */
  filepath: TestPath;
  /** Name of the owning project. */
  project: string;
  /** Suite name from `describe`, or `undefined` for file-level hooks. */
  name?: string;
  /** Mutable metadata for the current suite. */
  meta: TaskMeta;
}

export type AfterAllListener = (ctx: SuiteContext) => MaybePromise<void>;

// The cleanup signature contextually types returned functions; the void
// signature also accepts setup callbacks whose return value is ignored.
type BeforeHook<Context, Cleanup> =
  ((ctx: Context) => MaybePromise<void | Cleanup>) | ((ctx: Context) => void);

export type BeforeAllListener = BeforeHook<SuiteContext, AfterAllListener>;

export type AfterEachListener<ExtraContext = object> = (
  ctx: TestContext & ExtraContext,
) => MaybePromise<void>;

export type BeforeEachListener<ExtraContext = object> = BeforeHook<
  TestContext & ExtraContext,
  AfterEachListener<ExtraContext>
>;

export type RawTestSuiteInfo = {
  testId: string;
  name: string;
  parentNames?: string[];
  testPath: TestPath;
  project: string;
  type: 'suite';
  /** Only included when `includeTaskLocation` config is enabled */
  location?: Location;
  /** Best-effort: semantics may change independently of the stable reporter contract. */
  meta?: TaskMeta;
  runMode: TestRunMode;
};

export type TestSuiteInfo = RawTestSuiteInfo & {
  fullName: string;
  relativeTestPath: string;
};

export type TestSuite = RawTestSuiteInfo & {
  /** @internal */
  hasRunnableTests?: boolean;
  /** @internal Preserved when `runMode` is rewritten to `skip` (e.g. inside `describe.skip` or by `-t`). */
  only?: boolean;
  /** @internal Registration stack captured for `.only` suites to point errors at the call site. */
  stackTraceError?: Error;
  each?: boolean;
  inTestEach?: boolean;
  concurrent?: boolean;
  /** @internal True when the suite is nested in a concurrently running suite. */
  inConcurrentScope?: boolean;
  sequential?: boolean;
  /**
   * Suite-level `TestOptions` passed to `describe(name, options, fn)`. Applied
   * as inheritable defaults to descendant suites and cases: an explicit child
   * value wins, and a nested `describe` carries inherited values to its own
   * descendants.
   */
  timeout?: number;
  retry?: RetryOption;
  repeats?: number;
  /** nested cases and suite could in a suite */
  tests: Test[];
  afterAllListeners?: AfterAllListener[];
  beforeAllListeners?: BeforeAllListener[];
  afterEachListeners?: AfterEachListener[];
  beforeEachListeners?: BeforeEachListener[];
} & ActiveTimeoutContext;

export type TestSuiteListeners = keyof Pick<
  TestSuite,
  | 'afterAllListeners'
  | 'beforeAllListeners'
  | 'afterEachListeners'
  | 'beforeEachListeners'
>;

export type RawTestInfo =
  RawTestCaseInfo | (RawTestSuiteInfo & { tests: RawTestInfo[] });

export type TestInfo = TestCaseInfo | (TestSuiteInfo & { tests: TestInfo[] });

export type BrowserInfo = {
  /** Browser engine name (`'chromium' | 'firefox' | 'webkit'`). */
  name: BrowserName;
  /** Browser provider name (e.g. `'playwright'`). */
  provider: string;
  /** Effective instance name (`browser.instances[].name`, or `name` when omitted). */
  instanceName: string;
};

export type RawTestFileInfo<Info extends RawTestInfo = RawTestInfo> = {
  testId: string;
  testPath: TestPath;
  project: string;
  /** Browser identity metadata for files executed in Browser Mode. Absent in Node mode. */
  browser?: BrowserInfo;
  tests: Info[];
};

export type TestFileInfo = RawTestFileInfo<TestInfo> & {
  relativeTestPath: string;
};

export type Test = TestSuite | TestCase;

// Past-tense results follow Vitest's reported test states (`passed`, `failed`,
// `skipped`); `todo` carries over from the pre-1.0 contract and is also part of
// Jest's status union. `skipped` is Vitest's spelling: Jest reserves it in the
// type but its default runner reports `pending` for intentional skips.
export type TestResultStatus = 'skipped' | 'passed' | 'failed' | 'todo';

export interface SerializedError {
  /** Identifies screenshot artifacts retained by the headed browser UI. */
  screenshotComparisonId?: string;
  fullStack?: boolean;
  message: string;
  name?: string;
  stack?: string;
  diff?: string;
  expected?: string;
  actual?: string;
  retryCount?: number;
  /** The error that this error was created from (`error.cause`), if any. */
  cause?: SerializedError;
  /** Members of an AggregateError, in their original order. */
  errors?: SerializedError[];
}

export interface TestAttachment {
  name: string;
  /** Absolute path to the attachment file on disk. */
  path: string;
  /** POSIX path relative to `rootPath`. */
  relativePath: string;
  contentType?: string;
  /** Zero-based attempt index when `retry > 0` (mirrors `SerializedError.retryCount`). */
  retryCount?: number;
}

export type RawTestAttachment = Omit<TestAttachment, 'relativePath'>;

export type RawTestResult = {
  testId: string;
  status: TestResultStatus;
  name: string;
  testPath: TestPath;
  parentNames?: string[];
  duration?: number;
  errors?: SerializedError[];
  retryErrors?: SerializedError[];
  retryCount?: number;
  repeatCount?: number;
  project: string;
  /** Best-effort: semantics may change independently of the stable reporter contract. */
  meta?: TaskMeta;
  /** Best-effort: semantics may change independently of the stable reporter contract. */
  heap?: number;
  attachments?: RawTestAttachment[];
};

export type TestResult = Omit<RawTestResult, 'attachments'> & {
  fullName: string;
  relativeTestPath: string;
  attachments?: TestAttachment[];
};

export type TestFileSummary = {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  todo: number;
  flaky: number;
};

type BaseTestFileResult<
  Result extends RawTestResult = RawTestResult,
  Base extends RawTestResult = RawTestResult,
> = Base & {
  /**
   * Node pool loading time in milliseconds: worker-side assets, setup files,
   * test module evaluation and collection. Excludes worker/environment startup
   * and teardown. Absent when loading did not start or in browser mode.
   */
  loadDuration?: number;
  /** Browser identity metadata for files executed in Browser Mode. Absent in Node mode. */
  browser?: BrowserInfo;
  results: Result[];
  snapshotResult?: SnapshotResult;
  /** Best-effort: semantics may change independently of the stable reporter contract. */
  coverage?: Record<string, FileCoverageData>;
};

export type RawTestFileResult<Result extends RawTestResult = RawTestResult> =
  BaseTestFileResult<Result> & {
    /**
     * Raw coverage payload used internally between workers and the pool.
     * Stripped at the pool boundary before results are exposed to reporters.
     *
     * @internal
     */
    coverageRaw?: unknown;
    /**
     * Perfetto-compatible trace events. Stripped at the pool boundary.
     *
     * @internal
     */
    traceEvents?: import('../utils/trace').TraceEvent[];
  };

export type TestFileResult = BaseTestFileResult<TestResult, TestResult> & {
  summary: TestFileSummary;
};

export type RawUserConsoleLog = {
  content: string;
  name: string;
  taskId?: string;
  taskName?: string;
  taskParentNames?: string[];
  taskType?: 'file' | 'suite' | 'case';
  trace?: string;
  testPath: TestPath;
  /**
   * Owning project. A test path alone does not identify the emitter once
   * several projects run the same file, and consumers that attribute output to
   * a file (the blob reporter's replay track, the browser host's sink routing)
   * cannot recover it from the other fields.
   */
  project: string;
  type: ConsoleStreamType;
};

export type UserConsoleLog = RawUserConsoleLog & { relativeTestPath: string };
