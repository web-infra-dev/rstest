import vm from 'node:vm';
import type { SnapshotClient } from '@vitest/snapshot';
import { createRunner } from '../../../src/runtime/runner';
import { runtimeAPI } from '../../../src/runtime/runner/runtime';
import type { TaskContext } from '../../../src/runtime/worker/taskContext';
import type {
  RawTestResult,
  Rstest,
  RuntimeConfig,
  WorkerState,
} from '../../../src/types';

const TEST_PATH = '/virtual/structured-stack.test.ts';
const api = {} as Rstest;

const createTestRunner = (
  runtimeOverrides: Partial<RuntimeConfig> = {},
  testPath = TEST_PATH,
) => {
  const snapshotClient = {
    setup: rs.fn(async () => {}),
    finish: rs.fn(async () => ({})),
    skipTest: rs.fn(),
    getSnapshotState: rs.fn(() => ({})),
    clearTest: rs.fn(),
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
      includeTaskLocation: true,
      sequence: { hooks: 'stack' },
      ...runtimeOverrides,
    } as RuntimeConfig,
    taskId: 0,
    buildId: 0,
    outputModule: false,
    environment: 'node',
    testPath,
    distPath: testPath,
    snapshotClient: snapshotClient as unknown as SnapshotClient,
    snapshotOptions: {},
  } as WorkerState;
  const taskContext: TaskContext = {
    getCurrent: () => undefined,
    run: (_task, fn) => fn(),
    setFallback: () => {},
  };
  return createRunner({ workerState, taskContext });
};

const originalPrepareStackTrace = Error.prepareStackTrace;

afterEach(() => {
  Error.prepareStackTrace = originalPrepareStackTrace;
});

describe('structured and throwing Error.prepareStackTrace handling', () => {
  it('extracts the same { line, column } from V8 CallSite[] as from string stacks', async () => {
    const registerInVirtualFile = vm.runInThisContext(
      `(function register(api) {\n  api.describe('suite', () => {\n    api.it('case', () => {});\n  });\n})`,
      { filename: TEST_PATH },
    ) as (api: typeof runtimeAPI) => void;

    Reflect.deleteProperty(Error, 'prepareStackTrace');
    const stringRunner = createTestRunner().runner;
    registerInVirtualFile(runtimeAPI);
    const stringTests = await stringRunner.collectTests();

    Error.prepareStackTrace = (_, frames) => frames;
    const structuredRunner = createTestRunner().runner;
    registerInVirtualFile(runtimeAPI);
    const structuredTests = await structuredRunner.collectTests();

    const stringSuite = stringTests[0];
    const structuredSuite = structuredTests[0];
    expect(stringSuite?.type).toBe('suite');
    expect(structuredSuite?.type).toBe('suite');
    if (stringSuite?.type !== 'suite' || structuredSuite?.type !== 'suite') {
      throw new Error('Expected collected suite entries');
    }

    expect(stringSuite.location).toEqual({ line: 2, column: 7 });
    expect(stringSuite.tests[0]?.location).toEqual({ line: 3, column: 9 });
    expect(structuredSuite.location).toEqual(stringSuite.location);
    expect(structuredSuite.tests[0]?.location).toEqual(
      stringSuite.tests[0]?.location,
    );
  });

  it('prefers explicit //# sourceURL over script filename to match V8 string stacks', async () => {
    const registerWithSourceUrl = vm.runInThisContext(
      `(function register(api) {\n  api.it('sourceURL case', () => {});\n})\n//# sourceURL=file://${TEST_PATH}`,
      { filename: '/virtual/bundle.cjs' },
    ) as (api: typeof runtimeAPI) => void;

    Reflect.deleteProperty(Error, 'prepareStackTrace');
    const stringRunner = createTestRunner().runner;
    registerWithSourceUrl(runtimeAPI);
    const stringTests = await stringRunner.collectTests();

    Error.prepareStackTrace = (_, frames) => frames;
    const structuredRunner = createTestRunner().runner;
    registerWithSourceUrl(runtimeAPI);
    const structuredTests = await structuredRunner.collectTests();

    expect(stringTests[0]?.location).toEqual({ line: 2, column: 7 });
    expect(structuredTests[0]?.location).toEqual(stringTests[0]?.location);
  });

  it('supports file:// URLs and getScriptNameOrSourceURL on CallSite-like frames', async () => {
    Error.prepareStackTrace = () => [
      null,
      'ignored',
      {
        getFileName: () => `file://${TEST_PATH}`,
        getLineNumber: () => 12,
        getColumnNumber: () => 4,
      },
    ];
    const fileUrlRunner = createTestRunner().runner;
    runtimeAPI.it('file url frame', () => {});
    const fileUrlTests = await fileUrlRunner.collectTests();
    expect(fileUrlTests[0]?.location).toEqual({ line: 12, column: 4 });

    Error.prepareStackTrace = () => [
      {
        getFileName: () => null,
        getScriptNameOrSourceURL: () => TEST_PATH,
        getLineNumber: () => 27,
        getColumnNumber: () => 9,
      },
    ];
    const sourceUrlRunner = createTestRunner().runner;
    runtimeAPI.it('sourceURL frame', () => {});
    const sourceUrlTests = await sourceUrlRunner.collectTests();
    expect(sourceUrlTests[0]?.location).toEqual({ line: 27, column: 9 });
  });

  it('degrades to undefined location when Error.prepareStackTrace throws or returns non-string/non-array', async () => {
    Error.prepareStackTrace = () => {
      throw new Error('prepareStackTrace exploded');
    };
    const throwingRunner = createTestRunner().runner;
    runtimeAPI.it('throwing formatter', () => {});
    const throwingTests = await throwingRunner.collectTests();
    expect(throwingTests).toHaveLength(1);
    expect(throwingTests[0]?.location).toBeUndefined();

    for (const value of [42, { custom: true }, null]) {
      Error.prepareStackTrace = () => value;
      const customRunner = createTestRunner().runner;
      runtimeAPI.it('non-string formatter', () => {});
      const customTests = await customRunner.collectTests();
      expect(customTests).toHaveLength(1);
      expect(customTests[0]?.location).toBeUndefined();
    }
  });

  it('reports normal timeout errors when Error.prepareStackTrace returns CallSite[] or throws', async () => {
    for (const formatter of [
      (_: Error, frames: NodeJS.CallSite[]) => frames,
      () => {
        throw new Error('prepareStackTrace exploded');
      },
    ]) {
      Error.prepareStackTrace = formatter;
      const { runner } = createTestRunner({
        includeTaskLocation: false,
        testTimeout: 20,
      });
      runtimeAPI.it('slow test', () => new Promise(() => {}));
      await runner.prepareTests(TEST_PATH);

      const caseResults: RawTestResult[] = [];
      const fileResult = await runner.runTests(
        TEST_PATH,
        {
          getCountOfFailedTests: async () => 0,
          onTestCaseResult: async (result) => {
            caseResults.push(result);
          },
        },
        api,
      );

      expect(fileResult.status).toBe('failed');
      expect(caseResults[0]?.errors?.[0]?.message).toContain(
        'test timed out in 20ms',
      );
      expect(caseResults[0]?.errors?.[0]?.message).not.toContain('replace');
      expect(caseResults[0]?.errors?.[0]?.stack).toBeUndefined();
    }
  });

  it('replaces the synthetic placeholder message in timeout stacks for string formatters', async () => {
    Reflect.deleteProperty(Error, 'prepareStackTrace');
    const { runner } = createTestRunner({
      includeTaskLocation: false,
      testTimeout: 20,
    });
    runtimeAPI.it('slow test', () => new Promise(() => {}));
    await runner.prepareTests(TEST_PATH);

    const caseResults: RawTestResult[] = [];
    await runner.runTests(
      TEST_PATH,
      {
        getCountOfFailedTests: async () => 0,
        onTestCaseResult: async (result) => {
          caseResults.push(result);
        },
      },
      api,
    );

    const stack = caseResults[0]?.errors?.[0]?.stack;
    expect(stack).toContain('test timed out in 20ms');
    expect(stack).not.toContain('STACK_TRACE_ERROR');
  });

  it('reports allowOnly error cleanly under structured Error.prepareStackTrace', async () => {
    Error.prepareStackTrace = (_, frames) => frames;
    const { runner } = createTestRunner({
      allowOnly: false,
      includeTaskLocation: false,
    });
    runtimeAPI.it.only('focused test', () => {});
    await runner.prepareTests(TEST_PATH);

    const caseResults: RawTestResult[] = [];
    const fileResult = await runner.runTests(
      TEST_PATH,
      {
        getCountOfFailedTests: async () => 0,
        onTestCaseResult: async (result) => {
          caseResults.push(result);
        },
      },
      api,
    );

    expect(fileResult.status).toBe('failed');
    expect(caseResults[0]?.errors?.[0]?.message).toContain(
      'Unexpected .only modifier',
    );
  });
});
