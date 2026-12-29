import type { SnapshotClient } from '@vitest/snapshot';
import { createRunner, runnerAPI } from '../../../src/runtime/runner';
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
    onTaskCleanup?: () => Promise<void> | void;
    hooksSequence?: RuntimeConfig['sequence']['hooks'];
  },
): Promise<RawTestResult[]> => {
  const snapshotClient = {
    setup: async () => {},
    finish: async () => ({}),
    skipTest: () => {},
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
      onTaskCleanup: options?.onTaskCleanup,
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
  let staleFinishedRuns = 0;
  let staleFailedRuns = 0;
  let releaseAttempt0!: () => void;
  let markRegistered!: () => void;
  const registered = new Promise<void>((resolve) => {
    markRegistered = resolve;
  });

  const results = await runAttachmentFixture(() => {
    runtimeAPI.it(
      'isolates timed-out attempt context across retry',
      { timeout: 25, retry: 1 },
      async (ctx) => {
        if (attempt++ === 0) {
          await new Promise<void>((resolve) => {
            releaseAttempt0 = resolve;
          });
          ctx.onTestFinished(() => {
            staleFinishedRuns++;
            throw new Error('stale onTestFinished should be ignored');
          });
          ctx.onTestFailed(() => {
            staleFailedRuns++;
            throw new Error('stale onTestFailed should be ignored');
          });
          markRegistered();
          return;
        }

        releaseAttempt0();
        await registered;
      },
    );
  });

  expect(results[0]?.status).toBe('passed');
  expect(results[0]?.retryCount).toBe(1);
  expect(staleFinishedRuns).toBe(0);
  expect(staleFailedRuns).toBe(0);
});

it('ignores stale ctx.onTestFinished registered between attempts across retries and async task cleanup', async () => {
  let attempt = 0;
  let attempt0Context: TestContext | undefined;
  let cleanupCalls = 0;
  const staleRuns: number[] = [];

  const results = await runAttachmentFixture(
    () => {
      runtimeAPI.it(
        'microtask and cleanup boundary isolation',
        { retry: 2 },
        (ctx) => {
          const current = attempt++;
          if (current === 0) {
            attempt0Context = ctx;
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
    },
    {
      onTaskCleanup: async () => {
        if (cleanupCalls++ === 0) {
          // Both the closed context and active module forwarder must ignore
          // late registrations while task cleanup is still pending.
          attempt0Context?.onTestFinished(({ task }) => {
            staleRuns.push(task.retryCount);
          });
          runnerAPI.onTestFinished(({ task }) => {
            staleRuns.push(task.retryCount);
          });
          await Promise.resolve();
        }
      },
    },
  );

  expect(results[0]?.status).toBe('passed');
  expect(results[0]?.retryCount).toBe(2);
  expect(staleRuns).toEqual([]);
});

it('ignores stale TestContext hook registrations across repeats', async () => {
  let repeat = 0;
  let staleContext: TestContext | undefined;
  let staleRuns = 0;

  const results = await runAttachmentFixture(() => {
    runtimeAPI.it(
      'isolates context hooks across repeats',
      { repeats: 1 },
      (ctx) => {
        if (repeat++ === 0) {
          staleContext = ctx;
          return;
        }
        staleContext?.onTestFinished(() => {
          staleRuns++;
          throw new Error('stale repeat hook should be ignored');
        });
      },
    );
  });

  expect(results[0]?.status).toBe('passed');
  expect(repeat).toBe(2);
  expect(staleRuns).toBe(0);
});

it('preserves beforeEach, afterEach, and fixture teardown hook ordering per retry attempt', async () => {
  const events: string[] = [];
  let attempt = 0;

  const results = await runAttachmentFixture(() => {
    const withResource = runtimeAPI.test.extend<{ resource: string }>({
      resource: async ({ onTestFinished }, use) => {
        onTestFinished(({ task }) => {
          events.push(`attempt-${task.retryCount}:fixture-setup`);
        });
        await use('ready');
        onTestFinished(({ task }) => {
          events.push(`attempt-${task.retryCount}:fixture-teardown`);
        });
      },
    });

    runtimeAPI.describe('hook order per attempt', () => {
      runtimeAPI.beforeEach(({ onTestFinished }) => {
        onTestFinished(({ task }) => {
          events.push(`attempt-${task.retryCount}:beforeEach-ctx`);
        });
        runnerAPI.onTestFinished(({ task }) => {
          events.push(`attempt-${task.retryCount}:beforeEach-module`);
        });
      });

      runtimeAPI.afterEach(({ onTestFinished }) => {
        onTestFinished(({ task }) => {
          events.push(`attempt-${task.retryCount}:afterEach`);
        });
      });

      withResource(
        'runs attempt hooks in expected order',
        { retry: 1 },
        ({ resource, onTestFinished, onTestFailed }) => {
          expect(resource).toBe('ready');
          const current = attempt++;
          onTestFinished(({ task }) => {
            events.push(`attempt-${task.retryCount}:test-first`);
          });
          runnerAPI.onTestFinished(({ task }) => {
            events.push(`attempt-${task.retryCount}:test-second`);
          });
          onTestFailed(({ task }) => {
            events.push(`attempt-${task.retryCount}:failed-first`);
          });
          runnerAPI.onTestFailed(({ task }) => {
            events.push(`attempt-${task.retryCount}:failed-second`);
          });
          if (current === 0) {
            throw new Error('trigger retry');
          }
        },
      );
    });
  });

  expect(results[0]?.status).toBe('passed');
  expect(results[0]?.retryCount).toBe(1);
  expect(events).toEqual([
    'attempt-0:afterEach',
    'attempt-0:test-second',
    'attempt-0:test-first',
    'attempt-0:beforeEach-module',
    'attempt-0:beforeEach-ctx',
    'attempt-0:fixture-setup',
    'attempt-0:fixture-teardown',
    'attempt-0:failed-second',
    'attempt-0:failed-first',
    'attempt-1:afterEach',
    'attempt-1:test-second',
    'attempt-1:test-first',
    'attempt-1:beforeEach-module',
    'attempt-1:beforeEach-ctx',
    'attempt-1:fixture-setup',
    'attempt-1:fixture-teardown',
  ]);
});
