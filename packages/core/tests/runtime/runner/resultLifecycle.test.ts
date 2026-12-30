import type { SnapshotClient } from '@vitest/snapshot';
import { createRunner } from '../../../src/runtime/runner';
import { runtimeAPI } from '../../../src/runtime/runner/runtime';
import type { TaskContext } from '../../../src/runtime/worker/taskContext';
import type {
  RawTestResult,
  Rstest,
  RunnerHooks,
  RuntimeConfig,
  TestContext,
  WorkerState,
} from '../../../src/types';

it('does not hold a case slot while its result hook is pending', async () => {
  const snapshotClient = {
    setup: async () => {},
    finish: async () => ({}),
    skipTest: () => {},
  } as unknown as SnapshotClient;
  const workerState = {
    project: 'test',
    projectRoot: process.cwd(),
    rootPath: process.cwd(),
    runtimeConfig: {
      maxConcurrency: 1,
    } as RuntimeConfig,
    taskId: 0,
    buildId: 0,
    outputModule: false,
    environment: 'node',
    testPath: __filename,
    distPath: __filename,
    snapshotClient,
    snapshotOptions: {},
  } as WorkerState;
  const taskContext: TaskContext = {
    getCurrent: () => undefined,
    run: (_task, fn) => fn(),
    setFallback: () => {},
  };
  const { runner } = createRunner({ workerState, taskContext });
  runtimeAPI.it.skip('first', () => {});
  runtimeAPI.it.skip('second', () => {});
  await runner.prepareTests(__filename);

  let releaseFirst!: () => void;
  const firstDelivery = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const delivered: string[] = [];
  const run = runner.runTests(
    __filename,
    {
      onTestCaseResult: (result) => {
        delivered.push(result.name);
        return result.name === 'first' ? firstDelivery : Promise.resolve();
      },
      getCountOfFailedTests: async () => 0,
    },
    {} as Rstest,
  );

  try {
    await expect
      .poll(() => delivered, { timeout: 500 })
      .toEqual(['first', 'second']);
  } finally {
    releaseFirst();
    await run;
  }
});

const runAttachmentFixture = async (
  register: () => void,
  options?: {
    onTestCaseFailure?: RunnerHooks['onTestCaseFailure'];
    hooksSequence?: RuntimeConfig['sequence']['hooks'];
    onSkipSnapshotTest?: (testPath: string, testName: string) => void;
  },
): Promise<RawTestResult[]> => {
  const snapshotClient = {
    setup: async () => {},
    finish: async () => ({}),
    skipTest: (testPath: string, testName: string) => {
      options?.onSkipSnapshotTest?.(testPath, testName);
    },
    clearTest: () => {},
    getSnapshotState: () => ({}),
  } as unknown as SnapshotClient;
  const workerState = {
    project: 'test',
    projectRoot: process.cwd(),
    rootPath: process.cwd(),
    runtimeConfig: {
      maxConcurrency: 5,
      testTimeout: 5000,
      hookTimeout: 5000,
      retry: 0,
      repeats: 0,
      sequence: { hooks: options?.hooksSequence ?? 'stack' },
    } as RuntimeConfig,
    taskId: 0,
    buildId: 0,
    outputModule: false,
    environment: 'node',
    testPath: __filename,
    distPath: __filename,
    snapshotClient,
    snapshotOptions: {},
  } as WorkerState;
  const taskContext: TaskContext = {
    getCurrent: () => undefined,
    run: (_task, fn) => fn(),
    setFallback: () => {},
  };

  const { runner } = createRunner({ workerState, taskContext });
  register();
  await runner.prepareTests(__filename);

  const results: RawTestResult[] = [];
  await runner.runTests(
    __filename,
    {
      onTestCaseFailure: options?.onTestCaseFailure,
      onTestCaseResult: async (result) => {
        results.push(result);
      },
      getCountOfFailedTests: async () => 0,
    },
    {} as Rstest,
  );
  return results;
};

it('aggregates task.result.attachments across retries with retryCount', async () => {
  let attempt = 0;

  const results = await runAttachmentFixture(() => {
    const withTrace = runtimeAPI.test.extend<{ trace: string }>({
      trace: async ({ task }, use) => {
        await use('ok');
        if (task.result?.status === 'failed') {
          (task.result.attachments ??= []).push({
            name: 'trace',
            path: `/tmp/attempt-${task.retryCount}.zip`,
            contentType: 'application/zip',
          });
        }
      },
    });

    withTrace('flaky test', { retry: 1 }, ({ trace }) => {
      expect(trace).toBe('ok');
      attempt++;
      if (attempt === 1) {
        throw new Error('transient failure');
      }
    });

    withTrace('always fails', { retry: 1 }, ({ trace }) => {
      expect(trace).toBe('ok');
      throw new Error('persistent failure');
    });
  });

  expect(results[0]?.status).toBe('passed');
  expect(results[0]?.retryCount).toBe(1);
  expect(results[0]?.attachments).toEqual([
    {
      name: 'trace',
      path: '/tmp/attempt-0.zip',
      contentType: 'application/zip',
      retryCount: 0,
    },
  ]);

  expect(results[1]?.status).toBe('failed');
  expect(results[1]?.attachments).toEqual([
    {
      name: 'trace',
      path: '/tmp/attempt-0.zip',
      contentType: 'application/zip',
      retryCount: 0,
    },
    {
      name: 'trace',
      path: '/tmp/attempt-1.zip',
      contentType: 'application/zip',
      retryCount: 1,
    },
  ]);
});

it('preserves task.result.attachments without retryCount when retry is disabled', async () => {
  const results = await runAttachmentFixture(() => {
    runtimeAPI.it(
      'records attachment on single attempt',
      ({ onTestFinished }) => {
        onTestFinished(({ task }) => {
          (task.result!.attachments ??= []).push({
            name: 'trace',
            path: '/tmp/single.zip',
            contentType: 'application/zip',
          });
        });
      },
    );

    runtimeAPI.it('omits attachments when none recorded', () => {});
  });

  expect(results[0]?.attachments).toEqual([
    {
      name: 'trace',
      path: '/tmp/single.zip',
      contentType: 'application/zip',
    },
  ]);
  expect(results[1]).not.toHaveProperty('attachments');
});

const createMismatchError = () => {
  const error = new Error('mismatch');
  error.name = 'ScreenshotMismatchError';
  return error;
};

it('passes formatted attempt errors to onTestCaseFailure', async () => {
  const failedErrors: Array<Array<{ name?: string; message: string }>> = [];
  await runAttachmentFixture(
    () => {
      runtimeAPI.it('throws named error', () => {
        throw createMismatchError();
      });
    },
    {
      onTestCaseFailure: async (info) => {
        failedErrors.push(
          (info.errors ?? []).map(({ name, message }) => ({ name, message })),
        );
      },
    },
  );

  expect(failedErrors).toEqual([
    [{ name: 'ScreenshotMismatchError', message: 'mismatch' }],
  ]);
});

it.each([
  {
    phase: 'afterEach',
    register: () => {
      runtimeAPI.describe('afterEach suite', () => {
        runtimeAPI.afterEach(() => {
          throw new Error('afterEach boom');
        });
        runtimeAPI.it('fails after mismatch', ({ onTestFinished }) => {
          onTestFinished(() => {
            throw new Error('later teardown should not re-capture');
          });
          throw createMismatchError();
        });
      });
    },
    expectedTeardownMessage: 'afterEach boom',
  },
  {
    phase: 'fixture teardown',
    register: () => {
      const withFixture = runtimeAPI.test.extend<{ resource: string }>({
        resource: async (_ctx, use) => {
          await use('ready');
          throw new Error('fixture boom');
        },
      });
      withFixture('fails after mismatch', ({ resource, onTestFinished }) => {
        expect(resource).toBe('ready');
        onTestFinished(() => {
          throw new Error('later teardown should not re-capture');
        });
        throw createMismatchError();
      });
    },
    expectedTeardownMessage: 'fixture boom',
  },
  {
    phase: 'onTestFinished',
    register: () => {
      runtimeAPI.it(
        'fails after mismatch',
        ({ onTestFinished, onTestFailed }) => {
          onTestFinished(() => {
            throw new Error('onTestFinished boom');
          });
          onTestFailed(() => {
            throw new Error('later onTestFailed should not re-capture');
          });
          throw createMismatchError();
        },
      );
    },
    expectedTeardownMessage: 'onTestFinished boom',
  },
  {
    phase: 'onTestFailed',
    register: () => {
      runtimeAPI.it('fails after mismatch', ({ onTestFailed }) => {
        onTestFailed(() => {
          throw new Error('second onTestFailed should not re-capture');
        });
        onTestFailed(() => {
          throw new Error('onTestFailed boom');
        });
        throw createMismatchError();
      });
    },
    expectedTeardownMessage: 'onTestFailed boom',
  },
])(
  're-invokes onTestCaseFailure once on $phase error after synchronous false defer',
  async ({ register, expectedTeardownMessage }) => {
    const calls: Array<{
      captured: boolean;
      errors: Array<{ name?: string; message: string }>;
    }> = [];
    await runAttachmentFixture(register, {
      onTestCaseFailure: (info) => {
        const errors = (info.errors ?? []).map(({ name, message }) => ({
          name,
          message,
        }));
        const mismatchOnly =
          errors.length > 0 &&
          errors.every((error) => error.name === 'ScreenshotMismatchError');
        calls.push({ captured: !mismatchOnly, errors });
        return mismatchOnly ? false : Promise.resolve();
      },
    });

    expect(calls).toEqual([
      {
        captured: false,
        errors: [{ name: 'ScreenshotMismatchError', message: 'mismatch' }],
      },
      {
        captured: true,
        errors: [
          { name: 'ScreenshotMismatchError', message: 'mismatch' },
          { name: 'Error', message: expectedTeardownMessage },
        ],
      },
    ]);
  },
);

it('latches onTestCaseFailure before await when parallel afterEach hooks fail together', async () => {
  let afterEachRan = 0;
  let captureCalls = 0;
  let releaseCapture!: () => void;
  const capturePending = new Promise<void>((resolve) => {
    releaseCapture = resolve;
  });

  const run = runAttachmentFixture(
    () => {
      runtimeAPI.describe('parallel afterEach suite', () => {
        runtimeAPI.afterEach(async () => {
          afterEachRan++;
          throw new Error('first parallel afterEach');
        });
        runtimeAPI.afterEach(async () => {
          afterEachRan++;
          throw new Error('second parallel afterEach');
        });
        runtimeAPI.it('fails after mismatch', () => {
          throw createMismatchError();
        });
      });
    },
    {
      hooksSequence: 'parallel',
      onTestCaseFailure: (info) => {
        if (
          info.errors?.length &&
          info.errors.every((error) => error.name === 'ScreenshotMismatchError')
        ) {
          return false;
        }
        captureCalls++;
        return capturePending;
      },
    },
  );

  try {
    await expect.poll(() => afterEachRan, { timeout: 500 }).toBe(2);
    await expect.poll(() => captureCalls, { timeout: 500 }).toBe(1);
  } finally {
    releaseCapture();
    await run;
  }
  expect(captureCalls).toBe(1);
});

it('ignores stale TestContext hook registrations after a timed-out attempt', async () => {
  let attempt = 0;
  let staleRuns = 0;
  let staleContext: TestContext | undefined;
  let releaseAttempt0!: () => void;
  let markRegistered!: () => void;
  const registered = new Promise<void>((resolve) => {
    markRegistered = resolve;
  });

  const results = await runAttachmentFixture(() => {
    runtimeAPI.it(
      'isolates timed-out attempt context across retries',
      { timeout: 25, retry: 2 },
      async (ctx) => {
        const current = attempt++;
        if (current === 0) {
          staleContext = ctx;
          await new Promise<void>((resolve) => {
            releaseAttempt0 = resolve;
          });
          ctx.onTestFinished(() => {
            staleRuns++;
            throw new Error('stale onTestFinished should be ignored');
          });
          ctx.onTestFailed(() => {
            staleRuns++;
            throw new Error('stale onTestFailed should be ignored');
          });
          markRegistered();
          return;
        }
        if (current === 1) {
          releaseAttempt0();
          await registered;
          throw new Error('fail attempt 1');
        }
        staleContext?.onTestFinished(() => {
          staleRuns++;
          throw new Error('stale onTestFinished should be ignored on pass');
        });
      },
    );
  });

  expect(results[0]?.status).toBe('passed');
  expect(results[0]?.retryCount).toBe(2);
  expect(results[0]?.retryErrors?.map((error) => error.message)).toEqual([
    expect.stringContaining('timed out'),
    'fail attempt 1',
  ]);
  expect(staleRuns).toBe(0);
});

it('ignores stale ctx.onTestFinished registered in a microtask between retries', async () => {
  let attempt = 0;
  const staleRuns: number[] = [];

  const results = await runAttachmentFixture(() => {
    runtimeAPI.it(
      'does not retain microtask-registered stale hook across retries',
      { retry: 2 },
      (ctx) => {
        const current = attempt++;
        if (current === 0) {
          ctx.onTestFinished(() => {
            queueMicrotask(() => {
              queueMicrotask(() => {
                ctx.onTestFinished(({ task }) => {
                  staleRuns.push(task.retryCount);
                });
              });
            });
          }, 0);
          throw new Error('fail attempt 0');
        }
        if (current === 1) {
          throw new Error('fail attempt 1');
        }
      },
    );
  });

  expect(results[0]?.status).toBe('passed');
  expect(results[0]?.retryCount).toBe(2);
  expect(staleRuns).toEqual([]);
});

it('exposes repeatCount 0 by default and omits it for static skipped and todo tests', async () => {
  const observed: Array<{
    phase: string;
    repeatCount: number;
    resultRepeatCount?: number;
  }> = [];

  const results = await runAttachmentFixture(() => {
    runtimeAPI.describe('default repeats', () => {
      runtimeAPI.beforeEach(({ task }) => {
        observed.push({
          phase: 'beforeEach',
          repeatCount: task.repeatCount,
          resultRepeatCount: task.result?.repeatCount,
        });
      });
      runtimeAPI.afterEach(({ task }) => {
        observed.push({
          phase: 'afterEach',
          repeatCount: task.repeatCount,
          resultRepeatCount: task.result?.repeatCount,
        });
      });
      runtimeAPI.it('runs once', ({ task, onTestFinished }) => {
        observed.push({
          phase: 'test',
          repeatCount: task.repeatCount,
          resultRepeatCount: task.result?.repeatCount,
        });
        onTestFinished((ctx) => {
          observed.push({
            phase: 'onTestFinished',
            repeatCount: ctx.task.repeatCount,
            resultRepeatCount: ctx.task.result?.repeatCount,
          });
        });
      });
      runtimeAPI.it.skip('static skip', { repeats: 2 }, () => {});
      runtimeAPI.it.todo('static todo');
    });
  });

  expect(observed).toEqual([
    { phase: 'beforeEach', repeatCount: 0, resultRepeatCount: undefined },
    { phase: 'test', repeatCount: 0, resultRepeatCount: undefined },
    { phase: 'afterEach', repeatCount: 0, resultRepeatCount: 0 },
    { phase: 'onTestFinished', repeatCount: 0, resultRepeatCount: 0 },
  ]);
  expect(results).toHaveLength(3);
  expect(results[0]?.status).toBe('passed');
  expect(results[0]?.repeatCount).toBe(0);
  expect(results[1]?.status).toBe('skipped');
  expect(results[1]).not.toHaveProperty('repeatCount');
  expect(results[2]?.status).toBe('todo');
  expect(results[2]).not.toHaveProperty('repeatCount');
});

it('increments repeatCount across all passing repeats', async () => {
  const phases: {
    fixtureSetup: number[];
    beforeEach: number[];
    test: number[];
    afterEach: number[];
    afterEachResult: Array<number | undefined>;
    fixtureCleanup: number[];
    fixtureCleanupResult: Array<number | undefined>;
    onTestFinished: number[];
    onTestFinishedResult: Array<number | undefined>;
  } = {
    fixtureSetup: [],
    beforeEach: [],
    test: [],
    afterEach: [],
    afterEachResult: [],
    fixtureCleanup: [],
    fixtureCleanupResult: [],
    onTestFinished: [],
    onTestFinishedResult: [],
  };

  const results = await runAttachmentFixture(() => {
    const withFixture = runtimeAPI.test.extend<{ repeat: number }>({
      repeat: async ({ task }, use) => {
        phases.fixtureSetup.push(task.repeatCount);
        await use(task.repeatCount);
        phases.fixtureCleanup.push(task.repeatCount);
        phases.fixtureCleanupResult.push(task.result?.repeatCount);
      },
    });

    runtimeAPI.describe('passing repeats', () => {
      runtimeAPI.beforeEach(({ task }) => {
        phases.beforeEach.push(task.repeatCount);
      });
      runtimeAPI.afterEach(({ task }) => {
        phases.afterEach.push(task.repeatCount);
        phases.afterEachResult.push(task.result?.repeatCount);
      });
      withFixture(
        'passes three times',
        { repeats: 2 },
        ({ repeat, task, onTestFinished }) => {
          expect(repeat).toBe(task.repeatCount);
          phases.test.push(task.repeatCount);
          onTestFinished((ctx) => {
            phases.onTestFinished.push(ctx.task.repeatCount);
            phases.onTestFinishedResult.push(ctx.task.result?.repeatCount);
          });
        },
      );
    });
  });

  expect(phases).toEqual({
    fixtureSetup: [0, 1, 2],
    beforeEach: [0, 1, 2],
    test: [0, 1, 2],
    afterEach: [0, 1, 2],
    afterEachResult: [0, 1, 2],
    fixtureCleanup: [0, 1, 2],
    fixtureCleanupResult: [0, 1, 2],
    onTestFinished: [0, 1, 2],
    onTestFinishedResult: [0, 1, 2],
  });
  expect(results[0]?.status).toBe('passed');
  expect(results[0]?.repeatCount).toBe(2);
  expect(results[0]?.retryCount).toBe(0);
});

it('tracks repeatCount and retryCount when a repeat fails after retry and short-circuits', async () => {
  const beforeEachPairs: Array<[number, number]> = [];
  const testPairs: Array<[number, number]> = [];
  const afterEachPairs: Array<[number, number, number | undefined]> = [];
  const finishedPairs: Array<[number, number, number | undefined]> = [];
  const failedPairs: Array<[number, number, number | undefined]> = [];

  const results = await runAttachmentFixture(() => {
    runtimeAPI.describe('repeat failure short-circuit', () => {
      runtimeAPI.beforeEach(({ task }) => {
        beforeEachPairs.push([task.repeatCount, task.retryCount]);
      });
      runtimeAPI.afterEach(({ task }) => {
        afterEachPairs.push([
          task.repeatCount,
          task.retryCount,
          task.result?.repeatCount,
        ]);
      });
      runtimeAPI.it(
        'fails on repeat 1 after retry',
        { repeats: 2, retry: 1 },
        ({ task, onTestFinished, onTestFailed }) => {
          testPairs.push([task.repeatCount, task.retryCount]);
          onTestFinished((ctx) => {
            finishedPairs.push([
              ctx.task.repeatCount,
              ctx.task.retryCount,
              ctx.task.result?.repeatCount,
            ]);
          });
          onTestFailed((ctx) => {
            failedPairs.push([
              ctx.task.repeatCount,
              ctx.task.retryCount,
              ctx.task.result?.repeatCount,
            ]);
          });
          if (task.repeatCount === 1) {
            throw new Error(`repeat 1 retry ${task.retryCount} failed`);
          }
        },
      );
    });
  });

  expect(beforeEachPairs).toEqual([
    [0, 0],
    [1, 0],
    [1, 1],
  ]);
  expect(testPairs).toEqual([
    [0, 0],
    [1, 0],
    [1, 1],
  ]);
  expect(afterEachPairs).toEqual([
    [0, 0, 0],
    [1, 0, 1],
    [1, 1, 1],
  ]);
  expect(finishedPairs).toEqual([
    [0, 0, 0],
    [1, 0, 1],
    [1, 1, 1],
  ]);
  expect(failedPairs).toEqual([
    [1, 0, 1],
    [1, 1, 1],
  ]);
  expect(results[0]?.status).toBe('failed');
  expect(results[0]?.repeatCount).toBe(1);
  expect(results[0]?.retryCount).toBe(1);
});

it('tracks repeatCount and retryCount when every repeat passes after retry', async () => {
  const expectedRepeatCounts = [0, 0, 1, 1, 2, 2];
  const expectedRetryCounts = [0, 1, 0, 1, 0, 1];
  const fixtureRepeatCounts: number[] = [];
  const hookRepeatCounts: number[] = [];
  const testRepeatCounts: number[] = [];
  const testRetryCounts: number[] = [];
  const finishedRepeatCounts: Array<number | undefined> = [];

  const results = await runAttachmentFixture(() => {
    const withFixture = runtimeAPI.test.extend<{ attempt: number }>({
      attempt: async ({ task }, use) => {
        fixtureRepeatCounts.push(task.repeatCount);
        await use(task.retryCount);
      },
    });

    runtimeAPI.describe('retry per repeat', () => {
      runtimeAPI.beforeEach(({ task }) => {
        hookRepeatCounts.push(task.repeatCount);
      });
      withFixture(
        'passes on retry for each repeat',
        { repeats: 2, retry: 1 },
        ({ attempt, task, onTestFinished }) => {
          expect(attempt).toBe(task.retryCount);
          testRepeatCounts.push(task.repeatCount);
          testRetryCounts.push(task.retryCount);
          onTestFinished((ctx) => {
            finishedRepeatCounts.push(ctx.task.result?.repeatCount);
          });
          if (task.retryCount === 0) {
            throw new Error(`repeat ${task.repeatCount} first attempt failed`);
          }
        },
      );
    });
  });

  expect(fixtureRepeatCounts).toEqual(expectedRepeatCounts);
  expect(hookRepeatCounts).toEqual(expectedRepeatCounts);
  expect(testRepeatCounts).toEqual(expectedRepeatCounts);
  expect(testRetryCounts).toEqual(expectedRetryCounts);
  expect(finishedRepeatCounts).toEqual(expectedRepeatCounts);
  expect(results[0]?.status).toBe('passed');
  expect(results[0]?.repeatCount).toBe(2);
  expect(results[0]?.retryCount).toBe(3);
});

it('omits repeatCount on final skipped result for dynamic ctx.skip while keeping teardown values', async () => {
  const repeatedTeardown: Array<{
    phase: string;
    repeatCount: number;
    resultRepeatCount?: number;
  }> = [];
  const singleTeardown: Array<{
    phase: string;
    repeatCount: number;
    resultRepeatCount?: number;
  }> = [];

  const results = await runAttachmentFixture(() => {
    runtimeAPI.describe('dynamic skip', () => {
      runtimeAPI.afterEach(({ task }) => {
        const target =
          task.name === 'skips every repeat'
            ? repeatedTeardown
            : singleTeardown;
        target.push({
          phase: 'afterEach',
          repeatCount: task.repeatCount,
          resultRepeatCount: task.result?.repeatCount,
        });
      });
      runtimeAPI.it('skips every repeat', { repeats: 2 }, (ctx) => {
        ctx.onTestFinished((finishedCtx) => {
          repeatedTeardown.push({
            phase: 'onTestFinished',
            repeatCount: finishedCtx.task.repeatCount,
            resultRepeatCount: finishedCtx.task.result?.repeatCount,
          });
        });
        ctx.skip();
      });
      runtimeAPI.it('skips single run', (ctx) => {
        ctx.onTestFinished((finishedCtx) => {
          singleTeardown.push({
            phase: 'onTestFinished',
            repeatCount: finishedCtx.task.repeatCount,
            resultRepeatCount: finishedCtx.task.result?.repeatCount,
          });
        });
        ctx.skip();
      });
    });
  });

  expect(repeatedTeardown).toEqual([
    { phase: 'afterEach', repeatCount: 0, resultRepeatCount: 0 },
    { phase: 'onTestFinished', repeatCount: 0, resultRepeatCount: 0 },
    { phase: 'afterEach', repeatCount: 1, resultRepeatCount: 1 },
    { phase: 'onTestFinished', repeatCount: 1, resultRepeatCount: 1 },
    { phase: 'afterEach', repeatCount: 2, resultRepeatCount: 2 },
    { phase: 'onTestFinished', repeatCount: 2, resultRepeatCount: 2 },
  ]);
  expect(singleTeardown).toEqual([
    { phase: 'afterEach', repeatCount: 0, resultRepeatCount: 0 },
    { phase: 'onTestFinished', repeatCount: 0, resultRepeatCount: 0 },
  ]);
  expect(results).toHaveLength(2);
  expect(results[0]?.status).toBe('skipped');
  expect(results[0]).not.toHaveProperty('repeatCount');
  expect(results[1]?.status).toBe('skipped');
  expect(results[1]).not.toHaveProperty('repeatCount');
});

describe('test.fails attempt lifecycle', () => {
  it('evaluates test.fails across setup, body, teardown, retry, and repeats', async () => {
    const captures: string[] = [];
    const skippedSnapshots: string[] = [];

    const results = await runAttachmentFixture(
      () => {
        runtimeAPI.describe('beforeEach', () => {
          runtimeAPI.beforeEach(() => {
            throw new Error('beforeEach failed');
          });
          runtimeAPI.it.fails('beforeEach throws', () => {});
        });
        runtimeAPI.describe('beforeEach cleanup', () => {
          runtimeAPI.beforeEach(() => () => {
            throw new Error('beforeEach cleanup failed');
          });
          runtimeAPI.it.fails('beforeEach cleanup throws', () => {});
        });
        runtimeAPI.describe('afterEach', () => {
          runtimeAPI.afterEach(() => {
            throw new Error('afterEach failed');
          });
          runtimeAPI.it.fails('afterEach throws', () => {});
          runtimeAPI.it.fails('body and afterEach throw', () => {
            throw new Error('body failed');
          });
        });

        const withFailingCleanup = runtimeAPI.test.extend<{ resource: string }>(
          {
            resource: async (_ctx, use) => {
              await use('ready');
              throw new Error('fixture cleanup failed');
            },
          },
        );
        withFailingCleanup.fails('fixture cleanup throws', ({ resource }) => {
          expect(resource).toBe('ready');
        });
        runtimeAPI.it.fails('onTestFinished throws', ({ onTestFinished }) => {
          onTestFinished(() => {
            throw new Error('onTestFinished failed');
          });
        });
        runtimeAPI.it.fails('unexpected pass', () => {});

        runtimeAPI.describe('retry teardown', () => {
          runtimeAPI.afterEach(({ task }) => {
            if (task.retryCount === 1) {
              throw new Error('retry 1 afterEach failed');
            }
          });
          runtimeAPI.it.fails('retry passes', { retry: 1 }, () => {});
        });
        runtimeAPI.it.fails(
          'repeat fails',
          { repeats: 1 },
          ({ task, onTestFinished }) => {
            if (task.repeatCount === 0) {
              onTestFinished(() => {
                throw new Error('repeat 0 expected failure');
              });
            }
          },
        );
      },
      {
        onTestCaseFailure: async (info) => {
          captures.push(
            `${info.name}#${info.retryCount ?? '-'}:${(info.errors ?? []).map((e) => e.message).join(',')}`,
          );
        },
        onSkipSnapshotTest: (_testPath, testName) => {
          skippedSnapshots.push(testName);
        },
      },
    );

    const byName = new Map(results.map((result) => [result.name, result]));
    expect(
      Object.fromEntries(results.map((result) => [result.name, result.status])),
    ).toEqual({
      'beforeEach throws': 'passed',
      'beforeEach cleanup throws': 'passed',
      'afterEach throws': 'passed',
      'body and afterEach throw': 'passed',
      'fixture cleanup throws': 'passed',
      'onTestFinished throws': 'passed',
      'unexpected pass': 'failed',
      'retry passes': 'passed',
      'repeat fails': 'failed',
    });
    expect(byName.get('afterEach throws')?.errors).toBeUndefined();
    expect(byName.get('unexpected pass')?.errors).toEqual([
      { message: 'Expect test to fail' },
    ]);
    expect(byName.get('retry passes')).toMatchObject({
      retryCount: 1,
      retryErrors: [{ message: 'Expect test to fail', retryCount: 0 }],
    });
    expect(byName.get('repeat fails')?.repeatCount).toBe(1);
    expect(captures).toEqual([
      'unexpected pass#-:Expect test to fail',
      'retry passes#0:Expect test to fail',
      'repeat fails#-:Expect test to fail',
    ]);
    expect(skippedSnapshots).toEqual([
      'unexpected pass',
      'retry teardown > retry passes',
      'repeat fails',
    ]);
  });

  it('handles teardown ctx.skip() without inverting test.fails and preserves failure priority', async () => {
    const captures: string[] = [];
    const skippedSnapshots: string[] = [];

    const results = await runAttachmentFixture(
      () => {
        runtimeAPI.describe('afterEach skip', () => {
          runtimeAPI.afterEach((ctx) => ctx.skip());
          runtimeAPI.it.fails('skips in afterEach', () => {});
          runtimeAPI.it.fails('body fail beats afterEach skip', () => {
            throw new Error('expected body error');
          });
          runtimeAPI.it.fails(
            'cleanup error beats afterEach skip',
            ({ onTestFinished }) => {
              onTestFinished(() => {
                throw new Error('cleanup boom after skip');
              });
            },
          );
        });
        const withSkipCleanup = runtimeAPI.test.extend<{ resource: string }>({
          resource: async ({ skip }, use) => {
            await use('ready');
            skip();
          },
        });
        withSkipCleanup.fails('skips in fixture cleanup', ({ resource }) => {
          expect(resource).toBe('ready');
        });
        runtimeAPI.it.fails('skips in onTestFinished', (ctx) => {
          ctx.onTestFinished((finishedCtx) => finishedCtx.skip());
        });
      },
      {
        onTestCaseFailure: async (info) => {
          captures.push(
            `${info.name}:${(info.errors ?? []).map((e) => e.message).join(',')}`,
          );
        },
        onSkipSnapshotTest: (_testPath, testName) => {
          skippedSnapshots.push(testName);
        },
      },
    );

    expect(
      Object.fromEntries(results.map((result) => [result.name, result.status])),
    ).toEqual({
      'skips in afterEach': 'skipped',
      'body fail beats afterEach skip': 'passed',
      'cleanup error beats afterEach skip': 'failed',
      'skips in fixture cleanup': 'skipped',
      'skips in onTestFinished': 'skipped',
    });
    expect(captures).toEqual([
      'cleanup error beats afterEach skip:cleanup boom after skip',
    ]);
    expect(skippedSnapshots).toEqual([
      'afterEach skip > skips in afterEach',
      'afterEach skip > cleanup error beats afterEach skip',
      'skips in fixture cleanup',
      'skips in onTestFinished',
    ]);
  });

  it('orders onTestFailed and internal onTestFinalized hooks around test.fails inversion', async () => {
    const getOnTestFinalized = (task: TestContext['task']) =>
      Reflect.get(task, Symbol.for('rstest.test.onFinalized')) as (
        fn: Parameters<TestContext['onTestFinished']>[0],
        timeout?: number,
      ) => boolean;

    const events: Record<string, string[]> = {
      expectedBodyFail: [],
      unexpectedPass: [],
      finalizedOnlyFail: [],
      bodyAndFinalizedFail: [],
    };
    let registeredActive = false;
    let registeredFinalizing = true;
    let lateRegister!: () => boolean;

    const results = await runAttachmentFixture(() => {
      runtimeAPI.it.fails('expectedBodyFail', ({ onTestFailed, task }) => {
        const onFinalized = getOnTestFinalized(task);
        registeredActive = onFinalized(() => {
          registeredFinalizing = onFinalized(() => {});
          events.expectedBodyFail!.push(
            `finalized:${task.result?.status}:${task.result?.errors?.length ?? 0}`,
          );
        });
        lateRegister = () => onFinalized(() => {});
        onTestFailed(() => {
          events.expectedBodyFail!.push(`onTestFailed:${task.result?.status}`);
        });
        throw new Error('expected');
      });
      runtimeAPI.it.fails('unexpectedPass', ({ onTestFailed, task }) => {
        getOnTestFinalized(task)(() => {
          events.unexpectedPass!.push(
            `finalized:${task.result?.status}:${task.result?.errors?.[0]?.message ?? ''}`,
          );
        });
        onTestFailed(() => {
          events.unexpectedPass!.push('onTestFailed');
        });
      });
      runtimeAPI.it('finalizedOnlyFail', ({ onTestFailed, task }) => {
        const onFinalized = getOnTestFinalized(task);
        onTestFailed(() => {
          events.finalizedOnlyFail!.push(
            `onTestFailed:${task.result?.status}:${task.result?.errors?.[0]?.message ?? ''}`,
          );
        });
        onFinalized(() => {
          events.finalizedOnlyFail!.push(
            `compensate:${task.result?.status}:${task.result?.errors?.[0]?.message ?? ''}`,
          );
        });
        onFinalized(() => {
          events.finalizedOnlyFail!.push(`primary:${task.result?.status}`);
          throw new Error('finalized cleanup boom');
        });
      });
      runtimeAPI.it('bodyAndFinalizedFail', ({ onTestFailed, task }) => {
        onTestFailed(() => {
          events.bodyAndFinalizedFail!.push('onTestFailed');
        });
        getOnTestFinalized(task)(() => {
          throw new Error('secondary finalized boom');
        });
        throw new Error('body boom');
      });
    });

    expect(
      Object.fromEntries(results.map((result) => [result.name, result.status])),
    ).toEqual({
      expectedBodyFail: 'passed',
      unexpectedPass: 'failed',
      finalizedOnlyFail: 'failed',
      bodyAndFinalizedFail: 'failed',
    });
    expect([registeredActive, registeredFinalizing, lateRegister()]).toEqual([
      true,
      false,
      false,
    ]);
    expect(events).toEqual({
      expectedBodyFail: ['onTestFailed:failed', 'finalized:passed:0'],
      unexpectedPass: ['finalized:failed:Expect test to fail'],
      finalizedOnlyFail: [
        'primary:passed',
        'compensate:failed:finalized cleanup boom',
        'onTestFailed:failed:finalized cleanup boom',
      ],
      bodyAndFinalizedFail: ['onTestFailed'],
    });
  });
});
