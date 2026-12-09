import type { SnapshotClient } from '@vitest/snapshot';
import { createRunner } from '../../../src/runtime/runner';
import { runtimeAPI } from '../../../src/runtime/runner/runtime';
import type { TaskContext } from '../../../src/runtime/worker/taskContext';
import type {
  RawTestResult,
  Rstest,
  RunnerHooks,
  RuntimeConfig,
  WorkerState,
} from '../../../src/types';

const createTestRunner = (runtimeOverrides: Partial<RuntimeConfig> = {}) => {
  const snapshotClient = {
    setup: rs.fn(async () => {}),
    finish: rs.fn(async () => ({})),
    skipTest: rs.fn(),
  };
  const workerState = {
    project: 'test',
    projectRoot: process.cwd(),
    rootPath: process.cwd(),
    runtimeConfig: {
      allowOnly: false,
      passWithNoTests: false,
      retry: 0,
      repeats: 0,
      maxConcurrency: 5,
      testTimeout: 5000,
      hookTimeout: 10000,
      sequence: { hooks: 'stack' },
      ...runtimeOverrides,
    } as RuntimeConfig,
    taskId: 0,
    buildId: 0,
    outputModule: false,
    environment: 'node',
    testPath: __filename,
    distPath: __filename,
    snapshotClient: snapshotClient as unknown as SnapshotClient,
    snapshotOptions: {},
  } as WorkerState;
  const taskContext: TaskContext = {
    getCurrent: () => undefined,
    run: (_task, fn) => fn(),
    setFallback: () => {},
  };
  return { ...createRunner({ workerState, taskContext }), snapshotClient };
};

const api = {} as Rstest;

describe('runner allowOnly enforcement', () => {
  it('short-circuits hooks, body, retry/repeats, .fails, and skips snapshots for disallowed it.only', async () => {
    const { runner, snapshotClient } = createTestRunner();
    const hookCalls: string[] = [];
    const bodyCalls: string[] = [];
    const onTaskCleanup = rs.fn();

    runtimeAPI.describe('suite', () => {
      runtimeAPI.beforeAll(() => {
        hookCalls.push('beforeAll');
      });
      runtimeAPI.afterAll(() => {
        hookCalls.push('afterAll');
      });
      runtimeAPI.beforeEach(() => {
        hookCalls.push('beforeEach');
      });
      runtimeAPI.afterEach(() => {
        hookCalls.push('afterEach');
      });

      runtimeAPI.it.only(
        'focused with retry and repeats',
        { retry: 2, repeats: 2 },
        () => {
          bodyCalls.push('focused');
        },
      );
      runtimeAPI.it.only.fails('focused fails', () => {
        bodyCalls.push('fails');
        throw new Error('boom');
      });
      runtimeAPI.it('other', () => {
        bodyCalls.push('other');
      });
    });

    await runner.prepareTests(__filename);
    const caseResults: RawTestResult[] = [];
    const hooks: RunnerHooks & { onTaskCleanup: () => void } = {
      getCountOfFailedTests: async () => 0,
      onTestCaseResult: async (result) => {
        caseResults.push(result);
      },
      onTaskCleanup,
    };

    const fileResult = await runner.runTests(__filename, hooks, api);

    expect(fileResult.status).toBe('failed');
    expect(hookCalls).toEqual([]);
    expect(bodyCalls).toEqual([]);
    expect(onTaskCleanup).not.toHaveBeenCalled();

    const byName = new Map(caseResults.map((result) => [result.name, result]));
    const focused = byName.get('focused with retry and repeats');
    expect(focused).toMatchObject({
      status: 'failed',
      errors: [
        expect.objectContaining({
          message: expect.stringContaining('Unexpected .only modifier'),
        }),
      ],
    });
    expect(focused?.retryCount).toBeUndefined();
    expect(byName.get('focused fails')).toMatchObject({
      status: 'failed',
      errors: [
        expect.objectContaining({
          message: expect.stringContaining('Unexpected .only modifier'),
        }),
      ],
    });
    expect(byName.get('other')?.status).toBe('skipped');
    expect(snapshotClient.skipTest).toHaveBeenCalledWith(
      __filename,
      'suite > focused with retry and repeats',
    );
    expect(snapshotClient.skipTest).toHaveBeenCalledWith(
      __filename,
      'suite > focused fails',
    );
  });

  it('rejects empty and non-empty describe.only without running hooks or child tests', async () => {
    const { runner, snapshotClient } = createTestRunner();
    const calls: string[] = [];

    runtimeAPI.describe.only('empty suite', () => {});
    runtimeAPI.describe.only('focused suite', () => {
      runtimeAPI.beforeAll(() => {
        calls.push('beforeAll');
      });
      runtimeAPI.it('child test', () => {
        calls.push('child');
      });
    });

    await runner.prepareTests(__filename);
    const suiteResults: RawTestResult[] = [];
    const caseResults: RawTestResult[] = [];
    const fileResult = await runner.runTests(
      __filename,
      {
        getCountOfFailedTests: async () => 0,
        onTestSuiteResult: async (result) => {
          suiteResults.push(result);
        },
        onTestCaseResult: async (result) => {
          caseResults.push(result);
        },
      },
      api,
    );

    expect(fileResult.status).toBe('failed');
    expect(calls).toEqual([]);

    const emptySuite = suiteResults.find((s) => s.name === 'empty suite');
    expect(emptySuite?.status).toBe('failed');
    expect(emptySuite?.errors?.[0]?.message).toContain(
      'Unexpected .only modifier in suite "empty suite"',
    );
    expect(emptySuite?.errors?.[0]?.message).not.toContain(
      'No test found in suite',
    );

    const focusedSuite = suiteResults.find((s) => s.name === 'focused suite');
    expect(focusedSuite?.status).toBe('failed');
    expect(focusedSuite?.errors?.[0]?.message).toContain(
      'Unexpected .only modifier in suite "focused suite"',
    );
    expect(caseResults).toMatchObject([
      { name: 'child test', status: 'skipped' },
    ]);
    expect(snapshotClient.skipTest).toHaveBeenCalledWith(
      __filename,
      'focused suite > child test',
    );
  });

  it('still rejects .only cases and suites inside skipped suites or excluded by testNamePattern', async () => {
    const { runner } = createTestRunner({ testNamePattern: /unrelated/ });

    runtimeAPI.describe.skip('skipped', () => {
      runtimeAPI.it.only('only case in skip', () => {});
      runtimeAPI.describe.only('only suite in skip', () => {
        runtimeAPI.it('child', () => {});
      });
    });
    runtimeAPI.it.only('filtered out only case', () => {});

    await runner.prepareTests(__filename);
    const rejectedNames: string[] = [];
    const collectRejected = async (result: RawTestResult) => {
      if (
        result.errors?.some((err) =>
          err.message.includes('Unexpected .only modifier'),
        )
      ) {
        rejectedNames.push(result.name);
      }
    };
    const fileResult = await runner.runTests(
      __filename,
      {
        getCountOfFailedTests: async () => 0,
        onTestCaseResult: collectRejected,
        onTestSuiteResult: collectRejected,
      },
      api,
    );

    expect(fileResult.status).toBe('failed');
    expect(rejectedNames.sort()).toEqual([
      'filtered out only case',
      'only case in skip',
      'only suite in skip',
    ]);
  });

  it('does not block collectTests when allowOnly is false', async () => {
    const { runner } = createTestRunner();
    runtimeAPI.describe.only('focused suite', () => {
      runtimeAPI.it.only('focused case', () => {});
    });

    const tests = await runner.collectTests();
    expect(tests).toMatchObject([
      {
        type: 'suite',
        name: 'focused suite',
        tests: [{ type: 'case', name: 'focused case' }],
      },
    ]);
  });
});
