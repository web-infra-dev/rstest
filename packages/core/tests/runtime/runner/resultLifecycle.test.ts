import type { SnapshotClient } from '@vitest/snapshot';
import { createRunner } from '../../../src/runtime/runner';
import { runtimeAPI } from '../../../src/runtime/runner/runtime';
import type { TaskContext } from '../../../src/runtime/worker/taskContext';
import { createBrowserTaskContext } from '../../../src/runtime/worker/taskContext.browser';
import type { Rstest, RuntimeConfig, WorkerState } from '../../../src/types';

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

it('attributes onUserTaskCleanup errors to the owning test and suite without aborting the file', async () => {
  const snapshotClient = {
    setup: async () => {},
    finish: async () => ({}),
    skipTest: () => {},
    getSnapshotState: () => ({}),
  } as unknown as SnapshotClient;
  const workerState = {
    project: 'test',
    projectRoot: process.cwd(),
    rootPath: process.cwd(),
    runtimeConfig: {
      maxConcurrency: 1,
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
  const events: string[] = [];

  runtimeAPI.describe('case cleanup suite', () => {
    runtimeAPI.afterAll(() => {
      events.push('case-suite-afterAll');
    });
    runtimeAPI.it('failing case cleanup', (ctx) => {
      events.push('test-1');
      ctx.onTestFailed((failedCtx) => {
        events.push(`test-1-onFailed:${failedCtx.task.result?.status}`);
      });
    });
    runtimeAPI.it('already failing test with failing cleanup', (ctx) => {
      events.push('test-1b');
      ctx.onTestFailed(() => {
        events.push('test-1b-onFailed');
      });
      throw new Error('body exploded');
    });
    runtimeAPI.it('subsequent test still runs', () => {
      events.push('test-2');
    });
  });

  runtimeAPI.describe('failing suite cleanup', () => {
    runtimeAPI.it('passes inside suite', () => {
      events.push('test-3');
    });
  });

  runtimeAPI.it('test after failing suite', () => {
    events.push('test-4');
  });

  await runner.prepareTests(__filename);
  const collected = await runner.collectTests();
  const caseSuite = collected.find(
    (t) => t.type === 'suite' && t.name === 'case cleanup suite',
  );
  if (!caseSuite || caseSuite.type !== 'suite') {
    throw new Error('Expected case cleanup suite to be collected.');
  }
  const failingCaseId = caseSuite.tests[0]!.testId;
  const bodyAndCleanupFailCaseId = caseSuite.tests[1]!.testId;
  const failingSuiteId = collected.find(
    (t) => t.type === 'suite' && t.name === 'failing suite cleanup',
  )!.testId;

  const cleanupCounts = new Map<string, number>();
  const suiteResults = new Map<string, string>();
  const fileResult = await runner.runTests(
    __filename,
    {
      onUserTaskCleanup: (taskId) => {
        const count = (cleanupCounts.get(taskId) ?? 0) + 1;
        cleanupCounts.set(taskId, count);
        if (taskId === failingCaseId && count === 1) {
          throw new Error('case cleanup exploded');
        }
        if (taskId === bodyAndCleanupFailCaseId && count === 1) {
          throw new Error('second cleanup exploded');
        }
        if (taskId === failingSuiteId) {
          throw new Error('suite cleanup exploded');
        }
      },
      onTestSuiteResult: async (suiteResult) => {
        suiteResults.set(suiteResult.name, suiteResult.status);
      },
      getCountOfFailedTests: async () => 0,
    },
    {} as Rstest,
  );

  expect(events).toEqual([
    'test-1',
    'test-1-onFailed:failed',
    'test-1b',
    'test-1b-onFailed',
    'test-2',
    'case-suite-afterAll',
    'test-3',
    'test-4',
  ]);
  expect(fileResult.status).toBe('failed');
  expect(fileResult.results.map((r) => [r.name, r.status])).toEqual([
    ['failing case cleanup', 'failed'],
    ['already failing test with failing cleanup', 'failed'],
    ['subsequent test still runs', 'passed'],
    ['passes inside suite', 'passed'],
    ['test after failing suite', 'passed'],
  ]);
  expect(fileResult.results[0]!.errors?.[0]?.message).toContain(
    'case cleanup exploded',
  );
  expect(fileResult.results[1]!.errors?.map((e) => e.message)).toEqual([
    'body exploded',
    'second cleanup exploded',
  ]);
  expect(suiteResults.get('failing suite cleanup')).toBe('failed');
  expect(fileResult.errors?.[0]?.message).toContain('suite cleanup exploded');
});

it('createBrowserTaskContext restores enclosing suite after out-of-order concurrent tasks', async () => {
  const taskContext = createBrowserTaskContext();
  const suiteTask = {
    taskId: 'suite-1',
    taskType: 'suite' as const,
    testPath: __filename,
  };
  const taskA = {
    taskId: 'case-a',
    taskType: 'case' as const,
    testPath: __filename,
  };
  const taskB = {
    taskId: 'case-b',
    taskType: 'case' as const,
    testPath: __filename,
  };

  let releaseA!: () => void;
  let releaseB!: () => void;
  const waitA = new Promise<void>((resolve) => {
    releaseA = resolve;
  });
  const waitB = new Promise<void>((resolve) => {
    releaseB = resolve;
  });

  await taskContext.run(suiteTask, async () => {
    const runA = taskContext.run(taskA, () => waitA);
    const runB = taskContext.run(taskB, () => waitB);

    // Finish A before B so the old single-slot `previous` restoration would
    // leave `case-a` active after `runB` finishes.
    releaseA();
    await runA;
    releaseB();
    await runB;

    expect(taskContext.getCurrent()).toEqual(suiteTask);
  });

  expect(taskContext.getCurrent()).toBeUndefined();
});
