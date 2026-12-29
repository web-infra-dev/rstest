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

const createTestRunner = (runtimeOverrides: Partial<RuntimeConfig> = {}) => {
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
    testPath: TEST_PATH,
    distPath: TEST_PATH,
    snapshotClient: snapshotClient as unknown as SnapshotClient,
    snapshotOptions: {},
  } as WorkerState;
  const taskContext: TaskContext = {
    getCurrent: () => undefined,
    run: (_task, fn) => fn(),
    setFallback: () => {},
  };
  return createRunner({ workerState, taskContext }).runner;
};

const runCase = async (
  runtimeOverrides: Partial<RuntimeConfig>,
  register: () => void,
) => {
  const runner = createTestRunner(runtimeOverrides);
  register();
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
  return { fileResult, caseResult: caseResults[0] };
};

const originalPrepareStackTrace = Error.prepareStackTrace;

afterEach(() => {
  Error.prepareStackTrace = originalPrepareStackTrace;
});

describe('structured and throwing Error.prepareStackTrace handling', () => {
  it('extracts { line, column } from V8 CallSite[] with //# sourceURL and getFileName fallback', async () => {
    const registerWithSourceUrl = vm.runInThisContext(
      `(function register(api) {\n  api.it('case', () => {});\n})\n//# sourceURL=file://${TEST_PATH}`,
      { filename: '/virtual/bundle.cjs' },
    ) as (api: typeof runtimeAPI) => void;

    Reflect.deleteProperty(Error, 'prepareStackTrace');
    const stringRunner = createTestRunner();
    registerWithSourceUrl(runtimeAPI);
    const stringTests = await stringRunner.collectTests();

    Error.prepareStackTrace = (_, frames) => frames;
    const structuredRunner = createTestRunner();
    registerWithSourceUrl(runtimeAPI);
    const structuredTests = await structuredRunner.collectTests();

    expect(stringTests[0]?.location).toEqual({ line: 2, column: 7 });
    expect(structuredTests[0]?.location).toEqual(stringTests[0]?.location);

    Error.prepareStackTrace = () => [
      null,
      {
        getFileName: () => TEST_PATH,
        getLineNumber: () => 12,
        getColumnNumber: () => 4,
      },
    ];
    const fallbackRunner = createTestRunner();
    runtimeAPI.it('fallback', () => {});
    expect((await fallbackRunner.collectTests())[0]?.location).toEqual({
      line: 12,
      column: 4,
    });
  });

  it('degrades to undefined location when Error.prepareStackTrace throws or returns non-string/non-array', async () => {
    for (const formatter of [
      () => {
        throw new Error('prepareStackTrace exploded');
      },
      () => 42,
    ]) {
      Error.prepareStackTrace = formatter;
      const runner = createTestRunner();
      runtimeAPI.it('case', () => {});
      const tests = await runner.collectTests();
      expect(tests).toHaveLength(1);
      expect(tests[0]?.location).toBeUndefined();
    }
  });

  it('handles timeout errors under structured, throwing, and string Error.prepareStackTrace', async () => {
    for (const formatter of [
      (_: Error, frames: NodeJS.CallSite[]) => frames,
      () => {
        throw new Error('prepareStackTrace exploded');
      },
    ]) {
      Error.prepareStackTrace = formatter;
      const { fileResult, caseResult } = await runCase(
        { includeTaskLocation: false, testTimeout: 20 },
        () => runtimeAPI.it('slow', () => new Promise(() => {})),
      );
      expect(fileResult.status).toBe('failed');
      expect(caseResult?.errors?.[0]?.message).toContain(
        'test timed out in 20ms',
      );
      expect(caseResult?.errors?.[0]?.stack).toBeUndefined();
    }

    Reflect.deleteProperty(Error, 'prepareStackTrace');
    const { caseResult } = await runCase(
      { includeTaskLocation: false, testTimeout: 20 },
      () => runtimeAPI.it('slow', () => new Promise(() => {})),
    );
    expect(caseResult?.errors?.[0]?.stack).toContain('test timed out in 20ms');
    expect(caseResult?.errors?.[0]?.stack).not.toContain('STACK_TRACE_ERROR');
  });

  it('reports allowOnly error cleanly under structured Error.prepareStackTrace', async () => {
    Error.prepareStackTrace = (_, frames) => frames;
    const { fileResult, caseResult } = await runCase(
      { allowOnly: false, includeTaskLocation: false },
      () => runtimeAPI.it.only('focused', () => {}),
    );
    expect(fileResult.status).toBe('failed');
    expect(caseResult?.errors?.[0]?.message).toContain(
      'Unexpected .only modifier',
    );
  });
});
