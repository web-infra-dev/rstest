import type { SnapshotClient } from '@vitest/snapshot';
import { expect, it } from '@rstest/core';
import { normalize } from 'pathe';
import { createRstestUtilities } from '../../../src/runtime/api/utilities';
import { createRunner } from '../../../src/runtime/runner';
import { runtimeAPI } from '../../../src/runtime/runner/runtime';
import type { TaskContext } from '../../../src/runtime/worker/taskContext';
import type {
  Rstest,
  RuntimeConfig,
  SuiteContext,
  WorkerState,
} from '../../../src/types';

const runFixture = async (
  register: (rs: Awaited<ReturnType<typeof createRstestUtilities>>) => void,
  options?: { project?: string },
) => {
  const snapshotClient = {
    setup: async () => {},
    finish: async () => ({}),
    skipTest: () => {},
    clearTest: () => {},
    getSnapshotState: () => ({}),
  } as unknown as SnapshotClient;
  const workerState = {
    project: options?.project ?? 'custom-project',
    projectRoot: process.cwd(),
    rootPath: process.cwd(),
    runtimeConfig: {
      maxConcurrency: 5,
      testTimeout: 5000,
      hookTimeout: 5000,
      retry: 0,
      repeats: 0,
      expect: { poll: { interval: 50, timeout: 1000 } },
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
  const rs = await createRstestUtilities();
  register(rs);
  await runner.prepareTests(__filename);

  return runner.runTests(
    __filename,
    {
      getCountOfFailedTests: async () => 0,
    },
    { rstest: rs, rs } as Rstest,
  );
};

it('exposes the current test filepath on task context', ({ task }) => {
  expect(task.filepath).toBeDefined();
  if (task.filepath) {
    expect(normalize(task.filepath)).toBe(normalize(__filename));
  }
});

it('exposes task.project across beforeEach, test, and afterEach', async () => {
  const projects: Record<string, string | undefined> = {};

  const fileResult = await runFixture(
    () => {
      runtimeAPI.beforeEach(({ task }) => {
        projects.beforeEach = task.project;
      });
      runtimeAPI.afterEach(({ task }) => {
        projects.afterEach = task.project;
      });
      runtimeAPI.it('reads task.project', ({ task }) => {
        projects.test = task.project;
      });
    },
    { project: 'web-client' },
  );

  expect(fileResult.status).toBe('passed');
  expect(projects).toEqual({
    beforeEach: 'web-client',
    test: 'web-client',
    afterEach: 'web-client',
  });
});

it('exposes SuiteContext project and omits internal root suite name', async () => {
  const seen: Array<{
    hook: string;
    project: SuiteContext['project'];
    name: SuiteContext['name'];
    hasNameProp: boolean;
  }> = [];

  const record = (hook: string, ctx: SuiteContext) => {
    seen.push({
      hook,
      project: ctx.project,
      name: ctx.name,
      hasNameProp: Object.hasOwn(ctx, 'name'),
    });
  };

  const fileResult = await runFixture(
    () => {
      runtimeAPI.beforeAll((ctx) => {
        record('root:beforeAll', ctx);
        return (cleanupCtx) => record('root:cleanup', cleanupCtx);
      });
      runtimeAPI.afterAll((ctx) => {
        record('root:afterAll', ctx);
      });
      runtimeAPI.describe('my suite', () => {
        runtimeAPI.beforeAll((ctx) => {
          record('suite:beforeAll', ctx);
          return (cleanupCtx) => record('suite:cleanup', cleanupCtx);
        });
        runtimeAPI.afterAll((ctx) => {
          record('suite:afterAll', ctx);
        });
        runtimeAPI.it('runs inside suite', () => {});
      });
    },
    { project: 'api-tests' },
  );

  expect(fileResult.status).toBe('passed');
  expect(seen).toEqual([
    {
      hook: 'root:beforeAll',
      project: 'api-tests',
      name: undefined,
      hasNameProp: false,
    },
    {
      hook: 'suite:beforeAll',
      project: 'api-tests',
      name: 'my suite',
      hasNameProp: true,
    },
    {
      hook: 'suite:afterAll',
      project: 'api-tests',
      name: 'my suite',
      hasNameProp: true,
    },
    {
      hook: 'suite:cleanup',
      project: 'api-tests',
      name: 'my suite',
      hasNameProp: true,
    },
    {
      hook: 'root:afterAll',
      project: 'api-tests',
      name: undefined,
      hasNameProp: false,
    },
    {
      hook: 'root:cleanup',
      project: 'api-tests',
      name: undefined,
      hasNameProp: false,
    },
  ]);
});

it('applies rs.setConfig repeats and restores on rs.resetConfig', async () => {
  let firstRuns = 0;
  let secondRuns = 0;

  const fileResult = await runFixture((rs) => {
    rs.setConfig({ repeats: 2 });
    runtimeAPI.it('repeats three times', () => {
      firstRuns++;
      if (firstRuns === 3) {
        rs.resetConfig();
      }
    });
    runtimeAPI.it('runs once after resetConfig', () => {
      secondRuns++;
    });
  });

  expect(fileResult.status).toBe('passed');
  expect(firstRuns).toBe(3);
  expect(secondRuns).toBe(1);
});
