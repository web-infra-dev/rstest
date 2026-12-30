import { getState } from '@vitest/expect';
import type {
  SnapshotClient,
  SnapshotResult,
  SnapshotState,
} from '@vitest/snapshot';
import type {
  AfterEachListener,
  BeforeAllListener,
  SerializedError,
  OnTestFailedHandler,
  OnTestFinishedHandler,
  RawTestAttachment,
  RetryOption,
  Rstest,
  RstestExpect,
  RunnerHooks,
  SuiteContext,
  Test,
  TestCase,
  TestContext,
  RawTestFileResult,
  RawTestResult,
  TestResultStatus,
  TestSuite,
  WorkerState,
} from '../../types';
import {
  ROOT_SUITE_NAME,
  SYNTHETIC_STACK_ERROR_MESSAGE,
} from '../../utils/constants';
import {
  getFileTaskId,
  getTaskNameWithPrefix,
  toNativePath,
} from '../../utils/helper';
import { isRegExp } from '../../utils/regexpWireFormat';
import { createExpect, getGlobalExpect, resetExpectState } from '../api/expect';
import { getRealNow, getRealTimers, monotonicNow } from '../realTimers';
import { formatTestError, formatTestErrors, TestSkipError } from '../util';
import type { TaskContext } from '../worker/taskContext';
import type { FileCleanupHooks } from './index';
import {
  createFixtureResolver,
  emptyFixtureResolver,
  FileFixtureManager,
  workerFixtureManager,
} from './fixtures';
import type { FixtureResolver } from './fixtures';
import { HookRunner, type ParentHooks } from './hooks';
import { cloneTaskMeta } from './metadata';
import {
  getTestStatus,
  getWrappedTimeout,
  inheritTimeout,
  limitConcurrency,
  makeError,
  markAllTestAsSkipped,
  sanitizeAttemptCount,
  wrapTimeout,
} from './task';

const RealAbortController = AbortController;
// Keep the await boundary between groups without creating a promise per empty group.
const resolvedPromise = Promise.resolve();
// Internal post-verdict cleanup seam for first-party integrations (such as
// `@rstest/playwright`) that need final `task.result` after `test.fails` inversion.
const ON_TEST_FINALIZED_SYMBOL = Symbol.for('rstest.test.onFinalized');

const resolveRetryOptions = (
  retry: RetryOption | undefined,
): {
  count: number;
  delay: number;
  condition?: RegExp | ((error: SerializedError) => boolean);
} => {
  if (typeof retry === 'number') {
    return { count: sanitizeAttemptCount(retry), delay: 0 };
  }
  if (typeof retry === 'object' && retry !== null) {
    return {
      count: sanitizeAttemptCount(retry.count),
      delay:
        typeof retry.delay === 'number' &&
        Number.isFinite(retry.delay) &&
        retry.delay > 0
          ? retry.delay
          : 0,
      condition: retry.condition,
    };
  }
  return { count: 0, delay: 0 };
};

const passesRetryCondition = (
  condition: RegExp | ((error: SerializedError) => boolean) | undefined,
  errors: SerializedError[] | undefined,
): boolean => {
  const error = errors?.at(-1);
  if (error == null) {
    return false;
  }
  if (condition === undefined) {
    return true;
  }
  if (isRegExp(condition)) {
    condition.lastIndex = 0;
    return condition.test(error.message || '');
  }
  if (typeof condition === 'function') {
    return Boolean(condition(error));
  }
  return false;
};

/**
 * The `expect.soft` failures of one test attempt. They are thrown together
 * and reported one by one, unlike a value the test throws itself.
 */
class SoftAssertionErrors {
  constructor(readonly errors: unknown[]) {}
}

/**
 * The `expect.soft` failures recorded in the current attempt of `test`, or
 * `undefined` when the attempt has not failed.
 */
const getSoftAssertionErrors = (test: TestCase): unknown[] | undefined =>
  test.result?.state === 'fail' ? (test.result.errors ?? []) : undefined;

// Cancellation can start cleanup before setup unwinds. Linked frames let the
// later phase skip an expired predecessor instead of restoring its deadline.
type ActiveTimeoutFrame = {
  active: boolean;
  previousTestFrame?: ActiveTimeoutFrame;
  previousTaskFrame?: ActiveTimeoutFrame;
  startTime: number;
  task: TestCase | TestSuite;
  timeout: number;
};

type AttemptHookState = {
  context: TestContext;
  onFinished: OnTestFinishedHandler[];
  onFailed: OnTestFailedHandler[];
  onFinalized: OnTestFinishedHandler[];
  tearingDown: boolean;
  finalizing: boolean;
  closed: boolean;
};

/**
 * Sample heap usage when `logHeapUsage` is enabled. Guarded so the shared
 * runner is safe when bundled into the web-target browser runtime, where
 * `process.memoryUsage` does not exist and an unguarded call would crash
 * (see #1389).
 */
export const sampleHeapUsed = (
  logHeapUsage: boolean | undefined,
): number | undefined =>
  logHeapUsage &&
  typeof process !== 'undefined' &&
  typeof process.memoryUsage === 'function'
    ? process.memoryUsage().heapUsed
    : undefined;

const createAllowOnlyError = (test: Test): Error => {
  const message =
    test.type === 'suite'
      ? `Unexpected .only modifier in suite "${getTaskNameWithPrefix(test)}". Remove it or pass --allowOnly to bypass this error.`
      : 'Unexpected .only modifier. Remove it or pass --allowOnly to bypass this error.';
  return makeError(message, test.stackTraceError);
};

const hasAllowedRunnableTasks = (suite: TestSuite): boolean =>
  suite.tests.some((child) => {
    if (child.only) {
      return false;
    }
    const isRunnable = child.runMode === 'run' || child.runMode === 'only';
    return child.type === 'case'
      ? isRunnable
      : isRunnable && hasAllowedRunnableTasks(child);
  });

export class TestRunner {
  /** current test case */
  private _test: TestCase | undefined;
  private _currentAttempt: AttemptHookState | undefined;
  private workerState: WorkerState | undefined;
  private nativeTestPath = '';
  private nativeProjectRoot = '';
  private readonly fileFixtureManager = new FileFixtureManager();
  private readonly localExpects = new WeakMap<TestContext, RstestExpect>();
  private readonly activeTimeoutFrames = new WeakMap<
    TestCase | TestSuite,
    ActiveTimeoutFrame
  >();
  private readonly activeTimeoutContexts = new Map<
    string,
    ActiveTimeoutFrame
  >();
  private readonly abortControllers = new WeakMap<
    TestContext,
    AbortController
  >();

  private concurrentTasks = 0;

  constructor(private readonly taskContext: TaskContext) {}

  isRunningConcurrentTests(): boolean {
    return this.concurrentTasks > 0;
  }

  private async runWithActiveTimeout<T>(
    test: TestCase | TestSuite,
    fn: (...args: any[]) => any,
    callback: () => T | Promise<T>,
  ): Promise<T> {
    const timeout = getWrappedTimeout(fn);
    if (timeout === undefined) {
      return callback();
    }

    const taskId = this.taskContext.getCurrent()?.taskId;
    const frame: ActiveTimeoutFrame = {
      active: true,
      previousTestFrame: this.activeTimeoutFrames.get(test),
      previousTaskFrame: taskId
        ? this.activeTimeoutContexts.get(taskId)
        : undefined,
      startTime: getRealNow(),
      task: test,
      timeout,
    };
    this.activeTimeoutFrames.set(test, frame);
    test.activeTimeout = timeout;
    test.activeTimeoutStartTime = frame.startTime;
    if (taskId) {
      this.activeTimeoutContexts.set(taskId, frame);
    }
    try {
      return await callback();
    } finally {
      frame.active = false;
      if (this.activeTimeoutFrames.get(test) === frame) {
        let previousFrame = frame.previousTestFrame;
        while (previousFrame && !previousFrame.active) {
          previousFrame = previousFrame.previousTestFrame;
        }
        if (previousFrame) {
          this.activeTimeoutFrames.set(test, previousFrame);
          test.activeTimeout = previousFrame.timeout;
          test.activeTimeoutStartTime = previousFrame.startTime;
        } else {
          this.activeTimeoutFrames.delete(test);
          test.activeTimeout = undefined;
          test.activeTimeoutStartTime = undefined;
        }
      }
      if (taskId && this.activeTimeoutContexts.get(taskId) === frame) {
        let previousFrame = frame.previousTaskFrame;
        while (previousFrame && !previousFrame.active) {
          previousFrame = previousFrame.previousTaskFrame;
        }
        if (previousFrame) {
          this.activeTimeoutContexts.set(taskId, previousFrame);
        } else {
          this.activeTimeoutContexts.delete(taskId);
        }
      }
    }
  }

  hasFileFixtures(): boolean {
    return this.fileFixtureManager.hasInstances();
  }

  async cleanupFileFixtures(
    result?: RawTestFileResult,
  ): Promise<RawTestFileResult | undefined> {
    const cleanupStart = monotonicNow();
    try {
      await this.fileFixtureManager.cleanup();
    } catch (error) {
      if (!result) {
        throw error;
      }
      result.status = 'failed';
      result.errors = [
        ...(result.errors ?? []),
        ...(await formatTestError(error)),
      ];
    } finally {
      if (result?.duration !== undefined) {
        result.duration += Math.round(monotonicNow() - cleanupStart);
      }
    }
    return result;
  }

  async runTests({
    tests,
    testPath,
    state,
    hooks,
    api,
    snapshotClient,
  }: {
    tests: Test[];
    testPath: string;
    state: WorkerState;
    hooks: RunnerHooks & FileCleanupHooks;
    snapshotClient: SnapshotClient;
    api: Rstest;
  }): Promise<RawTestFileResult> {
    this.workerState = state;
    this.nativeTestPath = toNativePath(testPath);
    this.nativeProjectRoot = toNativePath(state.projectRoot);
    const {
      runtimeConfig: {
        passWithNoTests,
        allowOnly,
        maxConcurrency,
        bail,
        sequence,
      },
      project,
    } = state;
    const results: RawTestResult[] = [];
    const errors: SerializedError[] = [];
    let defaultStatus: TestResultStatus = 'passed';

    const hookRunner = new HookRunner(
      { sequence, maxConcurrency },
      (test, fn, callback) => this.runWithActiveTimeout(test, fn, callback),
      (context, error) => this.abortContextSignal(context, error),
    );

    const hasConcurrentTests = (tests: Test[]): boolean =>
      tests.some(
        (test) =>
          ['run', 'only'].includes(test.runMode) &&
          (test.type !== 'suite' || test.hasRunnableTests === true) &&
          (test.concurrent ||
            test.inConcurrentScope ||
            (test.type === 'suite' && hasConcurrentTests(test.tests))),
      );

    const runSuiteHook = async <T>(
      test: TestSuite,
      fn: BeforeAllListener,
      callback: () => T | Promise<T>,
    ): Promise<T> => {
      const concurrent = hasConcurrentTests(test.tests);
      if (concurrent) this.concurrentTasks++;
      try {
        return await hookRunner.runWithTimeoutContext(test, fn, callback);
      } finally {
        if (concurrent) this.concurrentTasks--;
      }
    };

    const runTestsCase = async (
      test: TestCase,
      parentHooks: ParentHooks,
      retryCount: number,
      repeatCount: number,
      hasRetry: boolean,
    ): Promise<RawTestResult> => {
      if (test.runMode === 'skip') {
        snapshotClient.skipTest(testPath, getTaskNameWithPrefix(test));
        const result = {
          testId: test.testId,
          status: 'skipped' as const,
          parentNames: test.parentNames,
          name: test.name,
          testPath,
          project,
          meta: test.meta,
        };
        return result;
      }
      if (test.runMode === 'todo') {
        const result = {
          testId: test.testId,
          status: 'todo' as const,
          parentNames: test.parentNames,
          name: test.name,
          testPath,
          project,
          meta: test.meta,
        };
        return result;
      }

      let result: RawTestResult | undefined;

      test.startTime = undefined;

      let attemptHooks: AttemptHookState | undefined;
      try {
        this.beforeEach(test, state, api);

        // A retry or a repeat runs the same test again. Drop the snapshot state
        // of the previous attempt, so the snapshot counter restarts and
        // `toMatchSnapshot()` resolves to the same keys on every attempt.
        if (retryCount > 0 || repeatCount > 0) {
          snapshotClient.clearTest(testPath, test.testId);
        }

        const cleanups: AfterEachListener[] = [];
        const fixtureCleanups: (() => Promise<void>)[] = [];

        let skipped = false;

        const skipResult = (): RawTestResult => ({
          testId: test.testId,
          status: 'skipped' as const,
          parentNames: test.parentNames,
          name: test.name,
          testPath,
          project,
          meta: test.meta,
        });

        const { fixtureResolver, attemptHooks: currentAttempt } =
          this.beforeRunTest(
            test,
            snapshotClient.getSnapshotState(testPath),
            fixtureCleanups,
            retryCount,
            repeatCount,
          );
        attemptHooks = currentAttempt;
        const { context } = attemptHooks;

        try {
          await fixtureResolver.resolveTestFixtures(
            test.originalFn,
            test.fixtureContextParamIndex,
          );
        } catch (error) {
          if (error instanceof TestSkipError) {
            skipped = true;
            result = skipResult();
          } else {
            result = {
              testId: test.testId,
              status: 'failed' as const,
              parentNames: test.parentNames,
              name: test.name,
              errors: await formatTestError(error, test),
              testPath,
              project,
              meta: test.meta,
            };
          }
        }

        if (!result) {
          for (const listeners of parentHooks.beforeEachListeners) {
            if (listeners.length === 0) {
              await resolvedPromise;
              continue;
            }
            const completed = await hookRunner.runPerTestGroup(
              listeners,
              test,
              fixtureResolver,
              fixtureCleanups,
              async (hookResult, fn) => {
                if (hookResult.status === 'completed') {
                  if (typeof hookResult.cleanup === 'function') {
                    cleanups.push(inheritTimeout(fn, hookResult.cleanup));
                  }
                  return;
                }
                if (hookResult.status === 'skipped') {
                  return;
                }
                if (hookResult.error instanceof TestSkipError) {
                  skipped = true;
                  result ??= skipResult();
                } else {
                  const errors = await formatTestError(hookResult.error, test);
                  if (result?.status === 'failed') {
                    result.errors?.push(...errors);
                  } else {
                    result = {
                      testId: test.testId,
                      status: 'failed',
                      parentNames: test.parentNames,
                      name: test.name,
                      errors,
                      testPath,
                      project,
                      meta: test.meta,
                    };
                  }
                }
                return false;
              },
            );
            if (!completed) {
              break;
            }
          }
        }

        if (!result) {
          test.startTime = getRealNow();
          const runTest = test.fn
            ? wrapTimeout({
                name: 'test',
                fn: test.fn,
                timeout: test.timeout,
                stackTraceError: test.stackTraceError,
                onTimeout: (error) => this.abortContextSignal(context, error),
                getAssertionCalls: () => {
                  return this.getAssertionState(test).assertionCalls;
                },
              })
            : undefined;

          try {
            if (runTest) {
              await this.runWithActiveTimeout(test, runTest, () =>
                runTest(context),
              );
            }
            this.afterRunTest(test);
            result = {
              testId: test.testId,
              project,
              parentNames: test.parentNames,
              name: test.name,
              status: 'passed' as const,
              testPath,
              meta: test.meta,
            };
          } catch (error) {
            if (error instanceof TestSkipError) {
              skipped = true;
              result = skipResult();
            } else {
              result = {
                testId: test.testId,
                project,
                status: 'failed' as const,
                parentNames: test.parentNames,
                name: test.name,
                // `expect.soft` failures recorded before the test threw are
                // reported first, then the value it threw, as Vitest does.
                errors: await formatTestErrors(
                  error instanceof SoftAssertionErrors
                    ? error.errors
                    : [...(getSoftAssertionErrors(test) ?? []), error],
                  test,
                ),
                testPath,
                meta: test.meta,
              };
            }
          }
        }

        const testResult = result;
        let failureScreenshotCaptured = false;
        const captureFailedAttempt = async () => {
          if (failureScreenshotCaptured) return;
          const pending = hooks.onTestCaseFailure?.({
            testId: test.testId,
            testPath,
            name: test.name,
            parentNames: test.parentNames,
            project,
            type: 'case',
            runMode: test.runMode,
            meta: test.meta,
            ...(hasRetry && { retryCount }),
            ...(testResult.errors && { errors: [...testResult.errors] }),
          });
          if (pending === false) return;
          // Latch before awaiting so parallel teardown errors only invoke the hook once.
          failureScreenshotCaptured = true;
          await pending;
        };
        const shouldInvertFailure = () => Boolean(test.fails && !skipped);
        const recordAttemptFailure = async (
          error: unknown,
          allowFailureCapture: boolean,
        ) => {
          testResult.status = 'failed';
          testResult.errors ??= [];
          testResult.errors.push(...(await formatTestError(error)));
          context.task.result = testResult;
          if (allowFailureCapture) {
            await captureFailedAttempt();
          }
        };
        const recordTeardownFailure = async (error: unknown) => {
          if (error instanceof TestSkipError) {
            if (testResult.status !== 'failed') {
              skipped = true;
              testResult.status = 'skipped';
              context.task.result = testResult;
            }
            return;
          }
          await recordAttemptFailure(error, !shouldInvertFailure());
        };

        if (!shouldInvertFailure() && testResult.status === 'failed') {
          await captureFailedAttempt();
        }

        test.startTime = undefined;

        if (sequence.hooks === 'stack') {
          cleanups.reverse();
        }
        const afterEachGroups = parentHooks.afterEachListeners;

        testResult.repeatCount = repeatCount;
        context.task.result = testResult;
        // Run this attempt's cleanups as the final group.
        for (let i = 0; i <= afterEachGroups.length; i++) {
          const listeners =
            i === afterEachGroups.length ? cleanups : afterEachGroups[i]!;
          if (listeners.length === 0) {
            await resolvedPromise;
            continue;
          }
          const completed = await hookRunner.runPerTestGroup(
            listeners,
            test,
            fixtureResolver,
            fixtureCleanups,
            async (hookResult) => {
              if (
                hookResult.status === 'completed' ||
                hookResult.status === 'skipped'
              ) {
                return;
              }
              await recordTeardownFailure(hookResult.error);
              return hookResult.phase !== 'callback';
            },
          );
          if (!completed) {
            break;
          }
        }

        attemptHooks.tearingDown = true;
        try {
          for (const fn of fixtureCleanups) {
            try {
              await fn();
            } catch (error) {
              await recordTeardownFailure(error);
            }
          }
        } finally {
          attemptHooks.tearingDown = false;
        }

        for (const fn of [...attemptHooks.onFinished]) {
          try {
            await this.runWithActiveTimeout(test, fn, () => fn(context));
          } catch (error) {
            await recordTeardownFailure(error);
          }
        }

        const onFailedListeners = attemptHooks.onFailed;
        let onFailedRan = false;
        const runOnFailedHooks = async () => {
          if (onFailedRan) {
            return;
          }
          onFailedRan = true;
          for (const fn of [...onFailedListeners].reverse()) {
            try {
              await this.runWithActiveTimeout(test, fn, () => fn(context));
            } catch (error) {
              await recordTeardownFailure(error);
            }
          }
        };

        if (testResult.status === 'failed') {
          await runOnFailedHooks();
        }

        // Invert `test.fails` after teardown and `onTestFailed` so user hooks
        // observe consistent raw status before the final attempt outcome.
        if (shouldInvertFailure()) {
          if (testResult.status === 'failed') {
            testResult.status = 'passed';
            delete testResult.errors;
          } else {
            testResult.status = 'failed';
            testResult.errors = [{ message: 'Expect test to fail' }];
            await captureFailedAttempt();
          }
          context.task.result = testResult;
        }

        // Run post-verdict internal cleanup hooks in LIFO order so resource
        // teardown observes the final attempt status and errors.
        attemptHooks.finalizing = true;
        let finalizedFailed = false;
        for (const fn of [...attemptHooks.onFinalized].reverse()) {
          try {
            await this.runWithActiveTimeout(test, fn, () => fn(context));
          } catch (error) {
            finalizedFailed = true;
            await recordAttemptFailure(error, true);
          }
        }

        if (finalizedFailed && !shouldInvertFailure()) {
          await runOnFailedHooks();
        }

        if (skipped || testResult.status === 'failed') {
          // should not be updated for snapshots that have not been run when the test run fails or is skipped
          snapshotClient.skipTest(testPath, getTaskNameWithPrefix(test));
        }

        testResult.meta = test.meta;

        // Close before async task cleanup so late callbacks on this attempt's
        // context are ignored immediately rather than racing with retries.
        this.closeAttemptHooks(test, attemptHooks);

        const cleanup = hooks.onTaskCleanup?.();
        if (cleanup) await cleanup;

        return testResult;
      } finally {
        if (attemptHooks) {
          this.closeAttemptHooks(test, attemptHooks);
        }
        this.resetCurrentTest(test, attemptHooks);
      }
    };

    const limitMaxConcurrency = limitConcurrency(maxConcurrency);

    const runTests = async (
      allTest: Test[],
      parentHooks: ParentHooks,
    ): Promise<RawTestResult[]> => {
      const tests = [...allTest];
      const results: RawTestResult[] = [];
      let testIndex = 0;

      while (testIndex < tests.length) {
        const suite = tests[testIndex++]!;

        if (suite.concurrent) {
          const cases = [suite];
          while (tests[testIndex]?.concurrent) {
            cases.push(tests[testIndex++]!);
          }

          const result = await Promise.all(
            cases.map((test) => {
              if (test.type === 'suite') {
                return runTest(test, parentHooks);
              }
              return limitMaxConcurrency(() => runTest(test, parentHooks));
            }),
          );
          results.push(...result);

          continue;
        }

        const result = await runTest(suite, parentHooks);
        results.push(result);
      }
      return results;
    };

    const runTest = (
      test: Test,
      parentHooks: ParentHooks,
    ): Promise<RawTestResult> => {
      if (!test.concurrent && !test.inConcurrentScope) {
        return runTask(test, parentHooks);
      }
      this.concurrentTasks++;
      return runTask(test, parentHooks).finally(() => {
        this.concurrentTasks--;
      });
    };

    const runTask = async (
      test: Test,
      parentHooks: ParentHooks,
    ): Promise<RawTestResult> => {
      let result: RawTestResult = {
        testId: test.testId,
        status: 'skipped',
        parentNames: test.parentNames,
        name: test.name,
        testPath,
        project,
        duration: 0,
        errors: [],
        meta: test.meta,
      };

      if (bail && (await hooks.getCountOfFailedTests()) >= bail) {
        defaultStatus = 'skipped';
        return result;
      }

      if (test.type === 'suite') {
        const suiteHasRunnableTests =
          test.hasRunnableTests === true &&
          (allowOnly || (!test.only && hasAllowedRunnableTasks(test)));
        const suiteTask = {
          taskId: test.testId,
          taskName: test.name,
          taskParentNames: test.parentNames,
          taskType: 'suite' as const,
          testPath,
        };
        const runSuite = () =>
          this.taskContext.run(suiteTask, async () => {
            const start = monotonicNow();

            hooks.onTestSuiteStart?.({
              parentNames: test.parentNames,
              name: test.name,
              testPath,
              project: test.project,
              testId: test.testId,
              type: 'suite',
              location: test.location,
              runMode: test.runMode,
              meta: test.meta,
            });

            if (!allowOnly && test.only) {
              result.status = 'failed';
              result.errors?.push(
                ...(await formatTestError(createAllowOnlyError(test))),
              );
              markAllTestAsSkipped(test.tests);
              await runTests(test.tests, {
                beforeEachListeners: [],
                afterEachListeners: [],
              });
              result.duration = Math.round(monotonicNow() - start);
              hooks.onTestSuiteResult?.(result);
              return result;
            }

            if (test.tests.length === 0) {
              if (['todo', 'skip'].includes(test.runMode)) {
                defaultStatus = 'skipped';
              } else if (passWithNoTests) {
                result.status = 'passed';
              } else {
                result.status = 'failed';
                result.errors?.push({
                  message: `No test found in suite: ${test.name}`,
                  name: 'No tests',
                });
              }

              hooks.onTestSuiteResult?.(result);
              return result;
            }

            const shouldRunSuiteHooks =
              suiteHasRunnableTests && ['run', 'only'].includes(test.runMode);
            const cleanups: ((ctx: SuiteContext) => void)[] = [];
            let hasBeforeAllError = false;
            const suiteContext: SuiteContext = {
              // `ctx.filepath` is user-facing; expose the OS-native path
              // so it matches `__filename`/`import.meta.filename` (#1465).
              filepath: this.nativeTestPath,
              project: test.project,
              ...(test.name !== ROOT_SUITE_NAME && { name: test.name }),
              get meta() {
                return (test.meta ??= {});
              },
              set meta(value) {
                test.meta = cloneTaskMeta(value);
                result.meta = test.meta;
              },
            };

            if (shouldRunSuiteHooks && test.beforeAllListeners) {
              await hookRunner.runGroup(test.beforeAllListeners, async (fn) => {
                try {
                  const cleanupFn = await runSuiteHook(test, fn, () =>
                    fn(suiteContext),
                  );
                  if (typeof cleanupFn === 'function') {
                    cleanups.push(inheritTimeout(fn, cleanupFn));
                  }
                } catch (error) {
                  hasBeforeAllError = true;
                  result.errors?.push(...(await formatTestError(error)));
                  return false;
                }
                return true;
              });
            }

            if (hasBeforeAllError) {
              markAllTestAsSkipped(test.tests);
            }

            // Preserve suite boundaries so parallel hooks cannot cross parent/child phases.
            const afterEachListeners = [...(test.afterEachListeners || [])];
            if (sequence.hooks === 'stack') {
              afterEachListeners.reverse();
            }

            const results = await runTests(test.tests, {
              beforeEachListeners: [
                ...parentHooks.beforeEachListeners,
                test.beforeEachListeners || [],
              ],
              afterEachListeners: [
                afterEachListeners,
                ...parentHooks.afterEachListeners,
              ],
            });

            const afterAllListeners = [...(test.afterAllListeners || [])];
            if (sequence.hooks === 'stack') {
              afterAllListeners.reverse();
              cleanups.reverse();
            }
            if (shouldRunSuiteHooks) {
              for (const listeners of [afterAllListeners, cleanups]) {
                const completed = await hookRunner.runGroup(
                  listeners,
                  async (fn) => {
                    try {
                      await runSuiteHook(test, fn, () => fn(suiteContext));
                    } catch (error) {
                      result.errors?.push(...(await formatTestError(error)));
                      return false;
                    }
                    return true;
                  },
                );
                if (!completed) {
                  break;
                }
              }
            }

            result.duration = Math.round(monotonicNow() - start);
            result.status = result.errors?.length
              ? 'failed'
              : getTestStatus(results, defaultStatus);
            hooks.onTestSuiteResult?.(result);

            return result;
          });
        try {
          result = await runSuite();
        } finally {
          if (suiteHasRunnableTests) {
            const cleanup = hooks.onTaskCleanup?.();
            if (cleanup) await cleanup;
          }
        }

        errors.push(...(result.errors || []));
      } else {
        result = await this.taskContext.run(
          {
            taskId: test.testId,
            taskName: test.name,
            taskParentNames: test.parentNames,
            taskType: 'case',
            testPath,
          },
          async () => {
            const start = monotonicNow();
            // Whole-value override: per-test > enclosing suite > runtimeConfig.
            const {
              count: retryBudget,
              delay: retryDelay,
              condition: retryCondition,
            } = resolveRetryOptions(test.retry ?? state.runtimeConfig.retry);
            // Treat negative / NaN / fractional repeats as 0 so the outer
            // loop always runs at least once. Without this, an invalid
            // `repeats` value would silently report the case as skipped.
            const repeats = sanitizeAttemptCount(
              test.repeats ?? state.runtimeConfig.repeats,
            );
            let totalRetryCount = 0;
            // `retryErrors` aggregates every failed attempt across all
            // repeats so a final pass can surface the full flakiness picture
            // via `result.retryErrors`.
            const retryErrors: SerializedError[] = [];
            const allAttachments: RawTestAttachment[] = [];

            hooks.onTestCaseStart?.({
              testId: test.testId,
              startTime: getRealNow(),
              testPath: test.testPath,
              name: test.name,
              timeout: test.timeout,
              parentNames: test.parentNames,
              project: test.project,
              type: 'case',
              location: test.location,
              runMode: test.runMode,
              meta: test.meta,
            });

            if (!allowOnly && test.only) {
              snapshotClient.skipTest(testPath, getTaskNameWithPrefix(test));
              result.status = 'failed';
              result.duration = Math.round(monotonicNow() - start);
              result.errors = await formatTestError(createAllowOnlyError(test));
              hooks.onTestCaseResult?.(result);
              results.push(result);
              return result;
            }

            for (let repeat = 0; repeat <= repeats; repeat++) {
              let retryCount = 0;
              // Scoped per repeat so a terminal failure does not get
              // attributed errors from earlier repeats that already passed.
              const repeatRetryErrors: SerializedError[] = [];
              while (true) {
                const currentResult = await runTestsCase(
                  test,
                  parentHooks,
                  retryCount,
                  repeat,
                  retryBudget > 0,
                );

                if (currentResult.attachments?.length) {
                  allAttachments.push(
                    ...currentResult.attachments.map((attachment) =>
                      retryBudget > 0 && attachment.retryCount === undefined
                        ? { ...attachment, retryCount }
                        : attachment,
                    ),
                  );
                }

                if (currentResult.status === 'failed') {
                  repeatRetryErrors.push(
                    ...(currentResult.errors || []).map((error) => ({
                      ...error,
                      retryCount:
                        retryBudget > 0 ? retryCount : error.retryCount,
                    })),
                  );
                }

                result = {
                  ...currentResult,
                  errors:
                    currentResult.status === 'failed'
                      ? [...repeatRetryErrors]
                      : currentResult.errors,
                };

                if (
                  currentResult.status !== 'failed' ||
                  retryCount >= retryBudget
                ) {
                  break;
                }

                let shouldRetry: boolean;
                try {
                  shouldRetry = passesRetryCondition(
                    retryCondition,
                    currentResult.errors,
                  );
                } catch (conditionError) {
                  repeatRetryErrors.push(
                    ...(await formatTestError(conditionError, test)).map(
                      (error) => ({
                        ...error,
                        retryCount,
                      }),
                    ),
                  );
                  result.errors = [...repeatRetryErrors];
                  break;
                }

                if (!shouldRetry) {
                  break;
                }

                retryCount++;

                if (retryDelay > 0) {
                  await new Promise<void>((resolve) => {
                    getRealTimers().setTimeout(resolve, retryDelay);
                  });
                }
              }

              totalRetryCount += retryCount;
              retryErrors.push(...repeatRetryErrors);

              // `repeats` semantics: any failure short-circuits remaining
              // repeats. Pass/skip/todo continue to the next repeat.
              if (result.status === 'failed') {
                break;
              }
            }

            result.duration = Math.round(monotonicNow() - start);
            result.retryCount = totalRetryCount;
            if (result.status === 'skipped') {
              delete result.repeatCount;
            }
            if (result.status === 'passed' && retryErrors.length > 0) {
              result.retryErrors = retryErrors;
            }
            if (allAttachments.length > 0) {
              result.attachments = allAttachments;
            }
            result.heap = sampleHeapUsed(state.runtimeConfig.logHeapUsage);
            hooks.onTestCaseResult?.(result);
            results.push(result);
            return result;
          },
        );
      }
      return result;
    };

    const start = monotonicNow();

    if (tests.length === 0) {
      if (passWithNoTests) {
        return {
          testId: getFileTaskId(testPath),
          project,
          testPath,
          name: '',
          status: 'passed',
          results,
        };
      }

      return {
        testId: getFileTaskId(testPath),
        project,
        testPath,
        name: '',
        status: 'failed',
        results,
        heap: sampleHeapUsed(state.runtimeConfig.logHeapUsage),
        errors: [
          {
            message: `No test suites found in file: ${testPath}`,
            name: 'No tests',
          },
        ],
      };
    }

    await runTests(tests, {
      beforeEachListeners: [],
      afterEachListeners: [],
    });

    const fileMeta = tests.find(
      (test) => test.type === 'suite' && test.name === ROOT_SUITE_NAME,
    )?.meta;

    // saves files and returns SnapshotResult
    await hooks.onSnapshotFinishStart?.();
    let snapshotResult: SnapshotResult;
    try {
      snapshotResult = await snapshotClient.finish(testPath);
    } finally {
      await hooks.onSnapshotFinishEnd?.();
    }

    this.taskContext.setFallback({
      taskId: getFileTaskId(testPath),
      taskType: 'file',
      testPath,
    });

    try {
      return {
        testId: getFileTaskId(testPath),
        project,
        testPath,
        name: '',
        heap: sampleHeapUsed(state.runtimeConfig.logHeapUsage),
        status: errors.length
          ? 'failed'
          : getTestStatus(results, defaultStatus),
        results,
        snapshotResult,
        errors,
        duration: Math.round(monotonicNow() - start),
        meta: fileMeta,
      };
    } finally {
      this.taskContext.setFallback(undefined);
    }
  }

  private closeAttemptHooks(test: TestCase, attempt: AttemptHookState): void {
    if (attempt.closed) {
      return;
    }
    attempt.closed = true;
    attempt.onFinished.length = 0;
    attempt.onFailed.length = 0;
    attempt.onFinalized.length = 0;
    if (test.onFinished === attempt.onFinished) {
      test.onFinished = [];
    }
  }

  private resetCurrentTest(test: TestCase, attempt?: AttemptHookState): void {
    if (this._test === test) {
      this._test = undefined;
    }
    if (attempt && this._currentAttempt === attempt) {
      this._currentAttempt = undefined;
    }
  }

  private setCurrentTest(test: TestCase): void {
    this._test = test;
  }

  getCurrentTest(): TestCase | undefined {
    return this._test;
  }

  getCurrentTimeoutContext(): TestCase | TestSuite | undefined {
    const taskId = this.taskContext.getCurrent()?.taskId;
    return taskId ? this.activeTimeoutContexts.get(taskId)?.task : undefined;
  }

  private beforeEach(test: TestCase, state: WorkerState, api: Rstest) {
    const {
      runtimeConfig: {
        clearMocks,
        resetMocks,
        restoreMocks,
        unstubEnvs,
        unstubGlobals,
      },
    } = state;

    this.setCurrentTest(test);

    if (restoreMocks) {
      api.rstest.restoreAllMocks();
    }

    if (resetMocks) {
      api.rstest.resetAllMocks();
    } else if (clearMocks) {
      api.rstest.clearAllMocks();
    }

    if (unstubEnvs) {
      api.rstest.unstubAllEnvs();
    }

    if (unstubGlobals) {
      api.rstest.unstubAllGlobals();
    }
  }

  private createTestContext(
    test: TestCase,
    retryCount: number,
    repeatCount: number,
  ): { context: TestContext; attemptHooks: AttemptHookState } {
    const context = (() => {
      throw new Error('done() callback is deprecated, use promise instead');
    }) as unknown as TestContext;

    const attemptHooks: AttemptHookState = {
      context,
      onFinished: [],
      onFailed: [],
      onFinalized: [],
      tearingDown: false,
      finalizing: false,
      closed: false,
    };
    const abortController = new RealAbortController();
    this.abortControllers.set(context, abortController);

    Object.defineProperty(context, 'signal', {
      configurable: true,
      value: abortController.signal,
    });

    context.task = {
      id: test.testId,
      name: test.name,
      project: test.project,
      filepath: this.nativeTestPath,
      projectRoot: this.nativeProjectRoot,
      retryCount,
      repeatCount,
      get meta() {
        return (test.meta ??= {});
      },
      set meta(value) {
        test.meta = cloneTaskMeta(value);
      },
    };
    Object.defineProperty(context.task, ON_TEST_FINALIZED_SYMBOL, {
      value: (fn: OnTestFinishedHandler, timeout?: number) =>
        this.registerOnTestFinalized(attemptHooks, fn, timeout),
    });

    Object.defineProperty(context, 'expect', {
      get: () => {
        let expect = this.localExpects.get(context);
        if (!expect) {
          expect = createExpect({
            getWorkerState: () => this.workerState!,
            getCurrentTest: () => test,
            isTestScoped: true,
          });
          this.localExpects.set(context, expect);
        }
        return expect;
      },
    });

    Object.defineProperty(context, 'skip', {
      value: () => {
        throw new TestSkipError('Test skipped');
      },
    });

    Object.defineProperty(context, '_useLocalExpect', {
      get: () => this.localExpects.has(context),
    });

    Object.defineProperty(context, 'onTestFinished', {
      get: () => {
        return (fn: OnTestFinishedHandler, timeout?: number) => {
          this.registerOnTestFinished(attemptHooks, fn, timeout);
        };
      },
    });

    Object.defineProperty(context, 'onTestFailed', {
      get: () => {
        return (fn: OnTestFailedHandler, timeout?: number) => {
          this.registerOnTestFailed(attemptHooks, fn, timeout);
        };
      },
    });

    return { context, attemptHooks };
  }

  onTestFinished(fn: OnTestFinishedHandler, timeout?: number): void {
    this.registerOnTestFinished(this._currentAttempt, fn, timeout);
  }

  onTestFailed(fn: OnTestFailedHandler, timeout?: number): void {
    this.registerOnTestFailed(this._currentAttempt, fn, timeout);
  }

  private registerOnTestFinished(
    attempt: AttemptHookState | undefined,
    fn: OnTestFinishedHandler,
    timeout?: number,
  ): void {
    if (!attempt) {
      throw new Error('onTestFinished() can only be called inside a test');
    }
    if (attempt.closed) {
      return;
    }
    // `attempt.onFinished` is kept in run order. A test's callbacks go to the
    // front, so they run last to first, ahead of the "was not awaited" checks
    // that async assertions push onto `test.onFinished`. Callbacks from a
    // fixture's teardown go to the end, after everything that can still fail
    // the test: `@rstest/playwright` relies on it to close its context and to
    // keep or drop the trace.
    const add = attempt.tearingDown ? 'push' : 'unshift';
    attempt.onFinished[add](
      wrapTimeout({
        name: 'onTestFinished hook',
        fn,
        timeout: timeout ?? this.workerState!.runtimeConfig.hookTimeout,
        onTimeout: (error) => this.abortContextSignal(attempt.context, error),
        stackTraceError: new Error(SYNTHETIC_STACK_ERROR_MESSAGE),
      }),
    );
  }

  private registerOnTestFailed(
    attempt: AttemptHookState | undefined,
    fn: OnTestFailedHandler,
    timeout?: number,
  ): void {
    if (!attempt) {
      throw new Error('onTestFailed() can only be called inside a test');
    }
    if (attempt.closed) {
      return;
    }
    attempt.onFailed.push(
      wrapTimeout({
        name: 'onTestFailed hook',
        fn,
        timeout: timeout ?? this.workerState!.runtimeConfig.hookTimeout,
        onTimeout: (error) => this.abortContextSignal(attempt.context, error),
        stackTraceError: new Error(SYNTHETIC_STACK_ERROR_MESSAGE),
      }),
    );
  }

  private registerOnTestFinalized(
    attempt: AttemptHookState,
    fn: OnTestFinishedHandler,
    timeout?: number,
  ): boolean {
    if (attempt.closed || attempt.finalizing) {
      return false;
    }
    attempt.onFinalized.push(
      wrapTimeout({
        name: 'test cleanup hook',
        fn,
        timeout: timeout ?? this.workerState!.runtimeConfig.hookTimeout,
        onTimeout: (error) => this.abortContextSignal(attempt.context, error),
        stackTraceError: new Error(SYNTHETIC_STACK_ERROR_MESSAGE),
      }),
    );
    return true;
  }

  private beforeRunTest(
    test: TestCase,
    snapshotState: SnapshotState,
    fixtureCleanups: (() => Promise<void>)[],
    retryCount: number,
    repeatCount: number,
  ): { fixtureResolver: FixtureResolver; attemptHooks: AttemptHookState } {
    // @vitest/expect records soft failures on the test object; each attempt must
    // start clean because retry history is preserved separately in retryErrors.
    test.result = undefined;
    resetExpectState(getGlobalExpect(), {
      // `expect.getState().testPath` is user-facing; expose the OS-native
      // path (equal to `import.meta.filename`). Internal consumers
      // (snapshot, reporter, related) keep the POSIX `test.testPath` (#1465).
      testPath: this.nativeTestPath,
      snapshotState,
      currentTestName: getTaskNameWithPrefix(test),
      rstestCurrentTestConcurrent: test.concurrent || test.inConcurrentScope,
    });

    const { context, attemptHooks } = this.createTestContext(
      test,
      retryCount,
      repeatCount,
    );
    this._currentAttempt = attemptHooks;
    test.onFinished = attemptHooks.onFinished;

    // create test context
    Object.defineProperty(test, 'context', {
      value: context,
      enumerable: false,
    });

    const { fixtures } = test;
    if (!fixtures) {
      return { fixtureResolver: emptyFixtureResolver, attemptHooks };
    }

    return {
      fixtureResolver: createFixtureResolver(
        fixtures,
        context,
        fixtureCleanups,
        {
          fileFixtureManager: this.fileFixtureManager,
          workerFixtureManager,
          runNamedFixtureSetup: (setup, onTimeout) => {
            const wrappedSetup = wrapTimeout({
              name: 'fixture setup',
              fn: setup,
              timeout: test.timeout,
              onTimeout: (error) => {
                this.abortContextSignal(context, error);
                onTimeout();
              },
              stackTraceError: test.stackTraceError,
            });
            return this.runWithActiveTimeout(test, wrappedSetup, () =>
              wrappedSetup(),
            );
          },
          wrapNamedFixtureCleanup: (cleanup) => {
            const timeoutWrappedCleanup = wrapTimeout({
              name: 'fixture cleanup',
              fn: cleanup,
              timeout: test.timeout,
              onTimeout: (error) => this.abortContextSignal(context, error),
              stackTraceError: test.stackTraceError,
            });
            return () =>
              this.runWithActiveTimeout(
                test,
                timeoutWrappedCleanup,
                timeoutWrappedCleanup,
              );
          },
        },
      ),
      attemptHooks,
    };
  }

  private abortContextSignal(context: TestContext, error: Error): void {
    this.abortControllers.get(context)?.abort(error);
  }

  private getAssertionState(test: TestCase) {
    const globalExpect = getGlobalExpect();
    const globalState = getState(globalExpect);
    const localExpect = this.localExpects.get(test.context);
    if (!localExpect) {
      return globalState;
    }

    const localState = getState(localExpect);
    if (test.concurrent) {
      return localState;
    }

    const assertionCalls =
      globalState.assertionCalls + localState.assertionCalls;
    const hasLocalAssertionCount = localState.expectedAssertionsNumber !== null;
    const hasLocalAssertionRequirement = localState.isExpectingAssertions;

    return {
      ...localState,
      assertionCalls,
      expectedAssertionsNumber: hasLocalAssertionCount
        ? localState.expectedAssertionsNumber
        : globalState.expectedAssertionsNumber,
      expectedAssertionsNumberErrorGen: hasLocalAssertionCount
        ? localState.expectedAssertionsNumberErrorGen
        : globalState.expectedAssertionsNumberErrorGen,
      isExpectingAssertions:
        globalState.isExpectingAssertions || localState.isExpectingAssertions,
      isExpectingAssertionsError: hasLocalAssertionRequirement
        ? localState.isExpectingAssertionsError
        : globalState.isExpectingAssertionsError,
    };
  }

  private afterRunTest(test: TestCase): void {
    const {
      assertionCalls,
      expectedAssertionsNumber,
      expectedAssertionsNumberErrorGen,
      isExpectingAssertions,
      isExpectingAssertionsError,
    } = this.getAssertionState(test);

    const softAssertionErrors = getSoftAssertionErrors(test);
    if (softAssertionErrors) {
      throw new SoftAssertionErrors(softAssertionErrors);
    }

    const localExpect = this.localExpects.get(test.context);
    if (localExpect && !test.concurrent) {
      getGlobalExpect().setState({ assertionCalls });
      localExpect.setState({ assertionCalls });
    }

    if (
      expectedAssertionsNumber !== null &&
      assertionCalls !== expectedAssertionsNumber
    ) {
      throw expectedAssertionsNumberErrorGen!();
    }
    if (isExpectingAssertions === true && assertionCalls === 0) {
      throw isExpectingAssertionsError;
    }
  }
}
