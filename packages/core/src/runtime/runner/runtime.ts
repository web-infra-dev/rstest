import { normalize } from 'pathe';
import { parse as stackTraceParse } from 'stacktrace-parser';
import { fileURLToPath } from 'url-extras';
import type {
  AfterAllListener,
  AfterEachListener,
  BeforeAllListener,
  BeforeEachListener,
  DescribeAPI,
  DescribeEachFn,
  DescribeForFn,
  FixtureContextParamIndex,
  Fixtures,
  Location,
  MaybePromise,
  NormalizedFixtures,
  RetryOption,
  RunnerAPI,
  RuntimeConfig,
  Test,
  TestAPI,
  TestAPIs,
  TestCallbackFn,
  TestCase,
  TaskMeta,
  TestEachFn,
  TestForFn,
  TestOptions,
  TestRunMode,
  TestSuite,
} from '../../types';
import {
  ROOT_SUITE_NAME,
  SYNTHETIC_STACK_ERROR_MESSAGE,
} from '../../utils/constants';
import {
  generateFilePathHash,
  getTaskNameWithPrefix,
  isPlainObject,
} from '../../utils/helper';
import { fileContext } from '../fileContext';
import {
  formatName,
  isTemplateStringsArray,
  normalizeName,
  parseTemplateTable,
  resolveEachArgs,
  resolveTestArgs,
  TestRegisterError,
} from '../util';
import { normalizeFixtures, normalizeNamedFixture } from './fixtures';
import { cloneTaskMeta, mergeTaskMeta } from './metadata';
import { registerTestSuiteListener, wrapTimeout } from './task';

type CollectStatus = 'lazy' | 'running';
type DescribeName = Parameters<DescribeAPI>[0];
type TestName = Parameters<TestAPI>[0];
type TaskRegistrationFn<Name> = (
  name: Name,
  arg2?: ((...args: any[]) => any) | TestOptions,
  arg3?: ((...args: any[]) => any) | number,
) => void;

const normalizeFrameFile = (file: string): string => {
  const path = file.startsWith('file://') ? fileURLToPath(file) : file;
  // testPath is always unix path style, so convert filename the same way
  return normalize(path);
};

const invokeFrameMethod = (frame: object, key: string): unknown => {
  const method: unknown = Reflect.get(frame, key);
  return typeof method === 'function'
    ? Reflect.apply(method, frame, [])
    : undefined;
};

const isPromiseLike = (value: unknown): value is PromiseLike<unknown> =>
  value !== null &&
  (typeof value === 'object' || typeof value === 'function') &&
  'then' in value &&
  typeof value.then === 'function';

const captureOnlyStack = (
  runMode: TestRunMode | undefined,
  caller: (...args: never[]) => unknown,
): Error | undefined => {
  if (runMode !== 'only') {
    return undefined;
  }
  const error = new Error(SYNTHETIC_STACK_ERROR_MESSAGE);
  Error.captureStackTrace?.(error, caller);
  return error;
};

/**
 * Run-mode / concurrency modifiers shared by the `test` and `describe` APIs.
 * Both factories install these as chainable getters (`test.skip`,
 * `describe.only`, …), so listing them once here keeps the two installs from
 * drifting — a new shared modifier is added in a single place. API-specific
 * modifiers (e.g. `test.fails`) stay inline at their call site.
 */
const SHARED_RUN_MODIFIERS = [
  { name: 'only', overrides: { runMode: 'only' } },
  { name: 'todo', overrides: { runMode: 'todo' } },
  { name: 'skip', overrides: { runMode: 'skip' } },
  { name: 'concurrent', overrides: { concurrent: true } },
  { name: 'sequential', overrides: { sequential: true } },
] as const;

const TEST_EACH_CONTEXT_SYMBOL = Symbol.for('rstest.test.each.context');

export class RunnerRuntime {
  /** all test cases */
  private readonly tests: Test[] = [];
  /** a calling stack of the current test suites and case */
  private readonly _currentTest: Test[] = [];
  private readonly testPath: string;
  private status: 'running' | 'collect' = 'collect';

  /**
   * Collect test status:
   * - lazy: add fn to `currentCollectList` to delay collection;
   * - running: collect it immediately.
   */
  private collectStatus: CollectStatus = 'lazy';
  private currentCollectList: Array<(() => MaybePromise<void>) | undefined> =
    [];
  private suiteCollectionDepth = 0;
  private readonly runtimeConfig;
  private readonly project: string;
  private readonly fileHash: string;

  constructor({
    testPath,
    runtimeConfig,
    project,
  }: {
    testPath: string;
    runtimeConfig: RuntimeConfig;
    project: string;
  }) {
    this.project = project;
    this.testPath = testPath;
    this.fileHash = generateFilePathHash(project, testPath);
    this.runtimeConfig = runtimeConfig;
  }

  updateStatus(status: 'running' | 'collect'): void {
    this.status = status;
  }

  /**
   * Resolve the source location of the current registration call within this
   * file. Lives on the runner (not a per-file closure) so a late-bound test API
   * computes the location against the current file's `testPath`.
   */
  getLocation(): Location | undefined {
    if (!this.runtimeConfig.includeTaskLocation) return undefined;
    try {
      const stack: unknown = new Error().stack;
      if (typeof stack === 'string') {
        for (const frame of stackTraceParse(stack)) {
          if (!frame.file || normalizeFrameFile(frame.file) !== this.testPath) {
            continue;
          }
          if (frame.lineNumber != null && frame.column != null) {
            return { line: frame.lineNumber, column: frame.column };
          }
        }
        return undefined;
      }

      if (Array.isArray(stack)) {
        for (const frame of stack) {
          if (typeof frame !== 'object' || frame === null) continue;
          const file =
            invokeFrameMethod(frame, 'getScriptNameOrSourceURL') ||
            invokeFrameMethod(frame, 'getFileName');
          if (
            typeof file !== 'string' ||
            !file ||
            normalizeFrameFile(file) !== this.testPath
          ) {
            continue;
          }
          const line = invokeFrameMethod(frame, 'getLineNumber');
          const column = invokeFrameMethod(frame, 'getColumnNumber');
          if (
            typeof line === 'number' &&
            Number.isFinite(line) &&
            typeof column === 'number' &&
            Number.isFinite(column)
          ) {
            return { line, column };
          }
        }
      }
    } catch {
      // Location capture is best-effort; a throwing `Error.prepareStackTrace`
      // or frozen `Object.prototype` must not abort test collection.
    }
    return undefined;
  }

  private checkStatus(name: string, type: 'case' | 'suite'): void {
    if (this.status === 'running') {
      const error = new TestRegisterError(
        `${type === 'case' ? 'Test' : 'Describe'} '${name}' cannot run`,
      );

      throw error;
    }
  }

  /**
   * Register a suite hook listener. The explicit `void` return keeps the body
   * strictly checked — a contextual `void` would silently ignore an accidental
   * `Promise` return.
   */
  private registerHook<ExtraContext = object>(
    key: 'beforeAll' | 'afterAll' | 'beforeEach' | 'afterEach',
    fn:
      | AfterAllListener
      | BeforeAllListener
      | AfterEachListener<ExtraContext>
      | BeforeEachListener<ExtraContext>,
    timeout: number,
  ): void {
    registerTestSuiteListener(
      this.getCurrentSuite(),
      key,
      wrapTimeout({
        name: `${key} hook`,
        fn,
        timeout,
        stackTraceError: new Error(SYNTHETIC_STACK_ERROR_MESSAGE),
      }),
    );
  }

  // Hook registration signatures derive from the public `RunnerAPI` contract so
  // the implementation cannot drift from it. Arrow fields are used so the
  // signature can be borrowed from a type (methods cannot) and so `this` stays
  // bound without an explicit `.bind` at the call site.
  afterAll: RunnerAPI['afterAll'] = (
    fn,
    timeout = this.runtimeConfig.hookTimeout,
  ) => this.registerHook('afterAll', fn, timeout);

  beforeAll: RunnerAPI['beforeAll'] = (
    fn,
    timeout = this.runtimeConfig.hookTimeout,
  ) => this.registerHook('beforeAll', fn, timeout);

  afterEach: RunnerAPI['afterEach'] = (
    fn,
    timeout = this.runtimeConfig.hookTimeout,
  ) => this.registerHook('afterEach', fn, timeout);

  beforeEach: RunnerAPI['beforeEach'] = (
    fn,
    timeout = this.runtimeConfig.hookTimeout,
  ) => this.registerHook('beforeEach', fn, timeout);

  private getDefaultRootSuite(): Omit<TestSuite, 'testId'> {
    return {
      project: this.project,
      runMode: 'run',
      testPath: this.testPath,
      name: ROOT_SUITE_NAME,
      tests: [],
      type: 'suite',
      meta: {},
    };
  }

  describe({
    name,
    fn,
    runMode = 'run',
    each = false,
    concurrent,
    sequential,
    timeout,
    retry,
    repeats,
    meta,
    location,
    stackTraceError,
  }: {
    name: string;
    fn?: () => MaybePromise<void>;
    runMode?: TestRunMode;
    each?: boolean;
    concurrent?: boolean;
    sequential?: boolean;
    timeout?: number;
    retry?: RetryOption;
    repeats?: number;
    meta?: TaskMeta;
    location?: Location;
    stackTraceError?: Error;
  }): void {
    this.checkStatus(name, 'suite');
    const currentSuite: Omit<TestSuite, 'testId'> = {
      project: this.project,
      name,
      runMode,
      stackTraceError:
        stackTraceError ??
        (runMode === 'only'
          ? new Error(SYNTHETIC_STACK_ERROR_MESSAGE)
          : undefined),
      tests: [],
      type: 'suite',
      meta: cloneTaskMeta(meta),
      each,
      testPath: this.testPath,
      concurrent,
      sequential,
      timeout,
      retry,
      repeats,
      location,
    };

    if (!fn) {
      this.addTest(currentSuite);
      this.resetCurrentTest();
      return;
    }

    // describe may be async, so we need to collect it later
    this.collectStatus = 'lazy';

    this.currentCollectList.push(async () => {
      this.addTest(currentSuite);
      this.suiteCollectionDepth++;
      try {
        const result = fn();
        if (isPromiseLike(result)) {
          await result;
        }
        // call current collect immediately
        await this.collectCurrentTest();
      } finally {
        this.suiteCollectionDepth--;
      }
      this.resetCurrentTest();
    });
  }

  private resetCurrentTest(): void {
    this._currentTest.pop();
  }

  addTest(
    testInfo: Omit<TestSuite, 'testId'> | Omit<TestCase, 'testId'>,
  ): void {
    // Compute index-based testId: {fileHash}_{idx0}_{idx1}_...
    // The internal ROOT_SUITE_NAME uses the fileHash directly so it doesn't
    // add an extra level to child IDs.
    const parent =
      this._currentTest.length > 0
        ? this._currentTest[this._currentTest.length - 1]
        : undefined;

    let testId: string;
    if (testInfo.name === ROOT_SUITE_NAME) {
      testId = this.fileHash;
    } else {
      const childIndex =
        parent && parent.type === 'suite'
          ? parent.tests.length
          : this.tests.length;
      const parentId = parent?.testId ?? this.fileHash;
      testId = `${parentId}_${childIndex}`;
    }

    const test = {
      ...testInfo,
      testId,
    };
    if (this._currentTest.length === 0) {
      this.tests.push(test);
    } else {
      const current = this._currentTest[this._currentTest.length - 1]!;

      if (current.each || current.inTestEach) {
        test.inTestEach = true;
      }

      if (current.concurrent && test.sequential !== true) {
        test.concurrent = true;
      }

      if (current.concurrent || current.inConcurrentScope) {
        test.inConcurrentScope = true;
      }

      if (current.sequential && test.concurrent !== true) {
        test.sequential = true;
      }

      if (current.type === 'case') {
        throw new Error(
          'Calling the test function inside another test function is not allowed. Please put it inside "describe" so it can be properly collected.',
        );
      }

      // Inherit suite-level `TestOptions` as defaults. An explicit value on the
      // child (case or nested suite) always wins; a nested describe carries the
      // inherited value onto its own descendants. Mirrors concurrent/sequential.
      test.timeout ??= current.timeout;
      test.retry ??= current.retry;
      test.repeats ??= current.repeats;
      test.meta = mergeTaskMeta(current.meta, test.meta);

      current.tests.push(test);
    }

    // Cases must carry a concrete timeout for the runner; fall back to the
    // configured default once suite inheritance (above) has been resolved.
    if (test.type === 'case' && test.timeout === undefined) {
      test.timeout = this.runtimeConfig.testTimeout;
    }

    this._currentTest.push(test);
  }
  private async collectCurrentTest(): Promise<void> {
    const currentCollectList = this.currentCollectList;
    // reset currentCollectList
    this.currentCollectList = [];
    let collectIndex = 0;
    while (collectIndex < currentCollectList.length) {
      this.collectStatus = 'running';
      const fn = currentCollectList[collectIndex++]!;
      currentCollectList[collectIndex - 1] = undefined;
      await fn();
    }
  }

  async getTests(environment = 'node'): Promise<Test[]> {
    while (this.currentCollectList.length > 0) {
      await this.collectCurrentTest();
    }

    if (environment !== 'browser') {
      return this.tests;
    }

    const duplicateTitles = new Map<string, TestCase | TestCase[]>();
    const collectDuplicateTitles = (tests: Test[], parentNames: string[]) => {
      for (const test of tests) {
        if (test.type === 'suite') {
          collectDuplicateTitles(test.tests, [...parentNames, test.name]);
          continue;
        }

        const title = getTaskNameWithPrefix({
          name: test.name,
          parentNames,
        });
        const previous = duplicateTitles.get(title);
        if (!previous) {
          duplicateTitles.set(title, test);
        } else if (Array.isArray(previous)) {
          previous.push(test);
        } else {
          duplicateTitles.set(title, [previous, test]);
        }
      }
    };
    collectDuplicateTitles(this.tests, []);

    for (const duplicates of duplicateTitles.values()) {
      if (!Array.isArray(duplicates)) {
        continue;
      }

      duplicates.forEach((test, index) => {
        test.screenshotNameSuffix = ` [duplicate ${index + 1}]`;
      });
    }

    return this.tests;
  }

  addTestCase(test: Omit<TestCase, 'testId'>): void {
    if (this.collectStatus === 'lazy') {
      this.currentCollectList.push(() => {
        this.addTest(test);
        this.resetCurrentTest();
      });
    } else {
      this.addTest(test);
      this.resetCurrentTest();
    }
  }

  /**
   * Ensure that the current test suite is not empty and is used
   * for `beforeAll` or `afterAll` at the file scope.
   */
  private ensureRootSuite(): void {
    if (this._currentTest.length === 0) {
      this.addTest(this.getDefaultRootSuite());
    }
  }

  it({
    name,
    fn,
    originalFn = fn,
    fixtureContextParamIndex,
    fixtures,
    // Left undefined when the caller omits it; `addTest` resolves the effective
    // timeout (explicit > enclosing suite > config.testTimeout).
    timeout,
    retry,
    repeats,
    meta,
    runMode = 'run',
    fails = false,
    each = false,
    concurrent,
    sequential,
    location,
    stackTraceError,
  }: {
    name: string;
    fixtures?: NormalizedFixtures;
    originalFn?: TestCallbackFn;
    fixtureContextParamIndex?: FixtureContextParamIndex;
    fn?: TestCallbackFn;
    timeout?: number;
    retry?: RetryOption;
    repeats?: number;
    meta?: TaskMeta;
    runMode?: TestRunMode;
    each?: boolean;
    fails?: boolean;
    concurrent?: boolean;
    sequential?: boolean;
    location?: Location;
    stackTraceError?: Error;
  }): void {
    this.checkStatus(name, 'case');
    this.addTestCase({
      project: this.project,
      name,
      originalFn,
      fixtureContextParamIndex,
      fn,
      stackTraceError:
        stackTraceError ?? new Error(SYNTHETIC_STACK_ERROR_MESSAGE),
      runMode,
      type: 'case',
      meta: cloneTaskMeta(meta),
      timeout,
      retry,
      repeats,
      fixtures,
      concurrent,
      sequential,
      each,
      fails,
      onFinished: [],
      location,
      testPath: this.testPath,
      context: undefined!,
    });
  }

  describeEach({
    cases,
    ...options
  }: {
    cases: readonly unknown[];
    runMode?: TestRunMode;
    concurrent?: boolean;
    sequential?: boolean;
    location?: Location;
  }): TaskRegistrationFn<DescribeName> {
    const register: TaskRegistrationFn<DescribeName> = (name, arg2, arg3) => {
      const { fn, options: suiteOptions } = resolveTestArgs(arg2, arg3);
      const { timeout, retry, repeats, meta } = suiteOptions;
      const argsByRow = resolveEachArgs(cases);
      const stackTraceError = captureOnlyStack(options.runMode, register);
      for (let i = 0; i < cases.length; i++) {
        const param = cases[i]!;
        const params = argsByRow[i]!;

        this.describe({
          name: formatName(name, param, i),
          fn: () => fn?.(...params),
          timeout,
          retry,
          repeats,
          meta,
          ...options,
          each: true,
          stackTraceError,
        });
      }
    };
    return register;
  }

  describeFor({
    cases,
    ...options
  }: {
    cases: readonly unknown[];
    runMode?: TestRunMode;
    concurrent?: boolean;
    sequential?: boolean;
    location?: Location;
  }): TaskRegistrationFn<DescribeName> {
    const register: TaskRegistrationFn<DescribeName> = (name, arg2, arg3) => {
      const { fn, options: suiteOptions } = resolveTestArgs(arg2, arg3);
      const { timeout, retry, repeats, meta } = suiteOptions;
      const stackTraceError = captureOnlyStack(options.runMode, register);
      for (let i = 0; i < cases.length; i++) {
        const param = cases[i]!;

        this.describe({
          name: formatName(name, param, i),
          fn: () => fn?.(param),
          timeout,
          retry,
          repeats,
          meta,
          ...options,
          each: true,
          stackTraceError,
        });
      }
    };
    return register;
  }

  each({
    cases,
    ...options
  }: {
    cases: readonly unknown[];
    fixtures?: NormalizedFixtures;
    runMode?: TestRunMode;
    fails?: boolean;
    concurrent?: boolean;
    sequential?: boolean;
    location?: Location;
  }): TaskRegistrationFn<TestName> {
    const register: TaskRegistrationFn<TestName> = (name, arg2, arg3) => {
      const { fn, options: testOptions } = resolveTestArgs(arg2, arg3);
      const { timeout, retry, repeats, meta } = testOptions;
      const argsByRow = resolveEachArgs(cases);
      const stackTraceError = captureOnlyStack(options.runMode, register);
      for (let i = 0; i < cases.length; i++) {
        const param = cases[i]!;
        const params = argsByRow[i]!;

        const shouldPassContext =
          typeof fn === 'function' && TEST_EACH_CONTEXT_SYMBOL in fn;

        this.it({
          name: formatName(name, param, i),
          originalFn: fn,
          fixtureContextParamIndex: null,
          fn: (context) =>
            shouldPassContext ? fn?.(...params, context) : fn?.(...params),
          timeout,
          retry,
          repeats,
          meta,
          ...options,
          each: true,
          stackTraceError,
        });
      }
    };
    return register;
  }

  for({
    cases,
    ...options
  }: {
    cases: readonly unknown[];
    fixtures?: NormalizedFixtures;
    fails?: boolean;
    runMode?: TestRunMode;
    concurrent?: boolean;
    sequential?: boolean;
    location?: Location;
  }): TaskRegistrationFn<TestName> {
    const register: TaskRegistrationFn<TestName> = (name, arg2, arg3) => {
      const { fn, options: testOptions } = resolveTestArgs(arg2, arg3);
      const { timeout, retry, repeats, meta } = testOptions;
      const stackTraceError = captureOnlyStack(options.runMode, register);
      for (let i = 0; i < cases.length; i++) {
        const param = cases[i]!;

        this.it({
          name: formatName(name, param, i),
          originalFn: fn,
          fixtureContextParamIndex: 1,
          fn: (context) => fn?.(param, context),
          timeout,
          retry,
          repeats,
          meta,
          ...options,
          each: true,
          stackTraceError,
        });
      }
    };
    return register;
  }

  private getCurrentSuite(): TestSuite {
    this.ensureRootSuite();

    for (let i = this._currentTest.length - 1; i >= 0; i--) {
      const test = this._currentTest[i];
      if (test!.type === 'suite') {
        return test!;
      }
    }

    throw new Error('Expect to find a suite, but got undefined');
  }

  isTopLevelCollection(): boolean {
    return this.suiteCollectionDepth === 0;
  }
}

// The running file's collection-phase registrar (see the live-binding
// contract in `../api`; `createRunner` publishes the context per file).
const currentRuntime = (): RunnerRuntime => fileContext().runnerRuntime;

/**
 * The collection-phase subset of the runner API — everything except the
 * execution-phase `onTestFinished`/`onTestFailed`, which are added in
 * runner/index.ts to form the full `runnerAPI`.
 */
type CollectionAPI = Omit<RunnerAPI, 'onTestFinished' | 'onTestFailed'>;

// Build the collection-phase surface ONCE at module load (`runtimeAPI` below).
// Every leaf registration resolves `currentRuntime()` at call time and closes
// over nothing per-file (see the live-binding contract in `../api`).
const buildRuntimeAPI = (): CollectionAPI => {
  const createTestAPI = (
    options: {
      concurrent?: boolean;
      sequential?: boolean;
      fails?: boolean;
      fixtures?: NormalizedFixtures;
      runMode?: 'skip' | 'only' | 'todo';
      location?: Location;
    } = {},
  ): TestAPI => {
    const testFn = ((name, arg2, arg3) => {
      const { fn, options: testOptions } = resolveTestArgs(arg2, arg3);
      const { timeout, retry, repeats, meta } = testOptions;
      const rt = currentRuntime();
      rt.it({
        name: normalizeName(name),
        fn,
        timeout,
        retry,
        repeats,
        meta,
        ...options,
        location: options.location ?? rt.getLocation(),
        stackTraceError: captureOnlyStack(options.runMode, testFn),
      });
    }) as TestAPI;

    for (const { name, overrides } of [
      { name: 'fails', overrides: { fails: true } },
      ...SHARED_RUN_MODIFIERS,
    ]) {
      Object.defineProperty(testFn, name, {
        get: () => {
          return createTestAPI({ ...options, ...overrides });
        },
        enumerable: true,
      });
    }

    testFn.runIf = (condition: boolean) =>
      createTestAPI({
        ...options,
        location: currentRuntime().getLocation(),
        runMode: condition ? options.runMode : 'skip',
      });

    testFn.skipIf = (condition: boolean) =>
      createTestAPI({
        ...options,
        location: currentRuntime().getLocation(),
        runMode: condition ? 'skip' : options.runMode,
      });

    testFn.each = ((...args: any[]) => {
      const rt = currentRuntime();
      const location = rt.getLocation();
      const cases = isTemplateStringsArray(args[0])
        ? parseTemplateTable(args[0], ...args.slice(1))
        : args[0];
      return rt.each({ cases, ...options, location });
    }) as TestEachFn;

    testFn.for = ((...args: any[]) => {
      const rt = currentRuntime();
      const location = rt.getLocation();
      const cases = isTemplateStringsArray(args[0])
        ? parseTemplateTable(args[0], ...args.slice(1))
        : args[0];
      return rt.for({ cases, ...options, location });
    }) as TestForFn;

    return testFn;
  };

  const it = createTestAPI() as TestAPIs;

  it.extend = ((...initialArgs: unknown[]): TestAPIs => {
    const extend = (
      args: unknown[],
      extendFixtures: NormalizedFixtures = {},
    ) => {
      let normalizedFixtures: NormalizedFixtures;
      if (typeof args[0] === 'string') {
        if (args.length === 2) {
          normalizedFixtures = normalizeNamedFixture(
            args[0],
            args[1],
            extendFixtures,
            'test',
          );
        } else if (args.length === 3) {
          if (
            !isPlainObject(args[1]) ||
            !['file', 'worker'].includes(args[1].scope as string) ||
            Object.keys(args[1]).some((key) => key !== 'scope')
          ) {
            throw new Error(
              "test.extend(name, options, fixture) expects { scope: 'file' | 'worker' } as options.",
            );
          }
          if (!currentRuntime().isTopLevelCollection()) {
            throw new Error(
              `${args[1].scope === 'worker' ? 'worker' : 'File'}-scoped fixtures must be defined at the top level of the test file.`,
            );
          }
          normalizedFixtures = normalizeNamedFixture(
            args[0],
            args[2],
            extendFixtures,
            args[1].scope as 'file' | 'worker',
          );
        } else {
          throw new Error(
            'test.extend(name, fixture) or test.extend(name, options, fixture) expects two or three arguments.',
          );
        }
      } else {
        if (args.length !== 1) {
          throw new Error('test.extend(fixtures) expects one argument.');
        }
        normalizedFixtures = normalizeFixtures(
          args[0] as Fixtures,
          extendFixtures,
        );
      }
      const api = createTestAPI({ fixtures: normalizedFixtures }) as TestAPIs;
      api.extend = ((...subArgs: unknown[]) => {
        return extend(subArgs, normalizedFixtures);
      }) as TestAPIs['extend'];
      return api;
    };

    return extend(initialArgs);
  }) as TestAPIs['extend'];

  const createDescribeAPI = (
    options: {
      sequential?: boolean;
      concurrent?: boolean;
      runMode?: 'skip' | 'only' | 'todo';
      location?: Location;
    } = {},
  ): DescribeAPI => {
    const describeFn = ((name, arg2, arg3) => {
      const { fn, options: suiteOptions } = resolveTestArgs(arg2, arg3);
      const { timeout, retry, repeats, meta } = suiteOptions;
      const rt = currentRuntime();
      rt.describe({
        name: normalizeName(name),
        fn,
        timeout,
        retry,
        repeats,
        meta,
        ...options,
        location: options.location ?? rt.getLocation(),
        stackTraceError: captureOnlyStack(options.runMode, describeFn),
      });
    }) as DescribeAPI;

    for (const { name, overrides } of SHARED_RUN_MODIFIERS) {
      Object.defineProperty(describeFn, name, {
        get: () => {
          return createDescribeAPI({ ...options, ...overrides });
        },
        enumerable: true,
      });
    }

    describeFn.skipIf = (condition: boolean) =>
      createDescribeAPI({
        ...options,
        location: currentRuntime().getLocation(),
        runMode: condition ? 'skip' : options.runMode,
      });
    describeFn.runIf = (condition: boolean) =>
      createDescribeAPI({
        ...options,
        location: currentRuntime().getLocation(),
        runMode: condition ? options.runMode : 'skip',
      });

    describeFn.each = ((...args: any[]) => {
      const rt = currentRuntime();
      const location = rt.getLocation();
      const cases = isTemplateStringsArray(args[0])
        ? parseTemplateTable(args[0], ...args.slice(1))
        : args[0];
      return rt.describeEach({ cases, ...options, location });
    }) as DescribeEachFn;

    describeFn.for = ((...args: any[]) => {
      const rt = currentRuntime();
      const location = rt.getLocation();
      const cases = isTemplateStringsArray(args[0])
        ? parseTemplateTable(args[0], ...args.slice(1))
        : args[0];
      return rt.describeFor({ cases, ...options, location });
    }) as DescribeForFn;

    return describeFn;
  };

  const describe = createDescribeAPI();

  return {
    describe,
    it,
    test: it,
    afterAll: (...args) => currentRuntime().afterAll(...args),
    beforeAll: (...args) => currentRuntime().beforeAll(...args),
    afterEach: (...args) => currentRuntime().afterEach(...args),
    beforeEach: (...args) => currentRuntime().beforeEach(...args),
  };
};

/** The stable collection-phase surface. Built once; see `buildRuntimeAPI`. */
export const runtimeAPI: CollectionAPI = buildRuntimeAPI();
