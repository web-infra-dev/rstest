import type { SnapshotClient } from '@vitest/snapshot';
import { createRunner } from '../../../src/runtime/runner';
import { runtimeAPI } from '../../../src/runtime/runner/runtime';
import type { TaskContext } from '../../../src/runtime/worker/taskContext';
import type {
  RawTestCaseFailureInfo,
  RawTestResult,
  Rstest,
  RuntimeConfig,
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
  hooks?: {
    onTestCaseFailure?: (info: RawTestCaseFailureInfo) => Promise<void>;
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
      sequence: { hooks: 'stack' },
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
      onTestCaseFailure: hooks?.onTestCaseFailure,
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

it('passes formatted attempt errors to onTestCaseFailure', async () => {
  const failedErrors: Array<Array<{ name?: string; message: string }>> = [];
  await runAttachmentFixture(
    () => {
      runtimeAPI.it('throws named error', () => {
        const error = new Error('mismatch');
        error.name = 'ScreenshotMismatchError';
        throw error;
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
