import { describe, expect, it, onTestFinished, rs } from '@rstest/core';
import { MdReporter, resolveOptions } from '../../src/reporter/md';
import { computeSummary, type ReproFlags } from '../../src/reporter/utils';
import { getFileSummary } from '../../src/utils/testSummary';
import type {
  MdReporterOptions,
  NormalizedConfig,
  Reporter,
  RstestTestState,
  TestFileResult,
  TestResult,
  UserConsoleLog,
} from '../../src/types';
import { emptyDuration, emptySnapshotSummary } from './helpers';

describe('resolveOptions', () => {
  describe('defaults', () => {
    it('returns default options when no input provided', () => {
      const result = resolveOptions();

      expect(result).toEqual({
        preset: 'normal',
        header: { env: true },
        reproduction: 'file+name',
        testLists: 'auto',
        failures: { max: 50 },
        flaky: { enabled: true, max: 20 },
        codeFrame: { enabled: true, linesAbove: 2, linesBelow: 2 },
        stack: 'top',
        candidateFiles: { enabled: true, max: 5 },
        console: {
          enabled: true,
          maxLogsPerTestPath: 10,
          maxCharsPerEntry: 500,
        },
        errors: { unhandled: true },
      });
    });
  });

  describe('preset: compact', () => {
    it('applies compact preset defaults', () => {
      const result = resolveOptions({ preset: 'compact' });

      expect(result.preset).toBe('compact');
      expect(result.console.enabled).toBe(false);
      expect(result.codeFrame.enabled).toBe(false);
      expect(result.failures.max).toBe(20);
      expect(result.stack).toBe('top');
    });
  });

  describe('preset: full', () => {
    it('applies full preset defaults', () => {
      const result = resolveOptions({ preset: 'full' });

      expect(result.preset).toBe('full');
      expect(result.stack).toBe('full');
      expect(result.console.maxLogsPerTestPath).toBe(200);
      expect(result.console.maxCharsPerEntry).toBe(5000);
      expect(result.failures.max).toBe(200);
      expect(result.codeFrame.linesAbove).toBe(3);
      expect(result.codeFrame.linesBelow).toBe(3);
    });
  });

  describe('header', () => {
    it('disables env when header is false', () => {
      const result = resolveOptions({ header: false });
      expect(result.header.env).toBe(false);
    });

    it('uses default when header is true', () => {
      const result = resolveOptions({ header: true });
      expect(result.header.env).toBe(true);
    });

    it('allows partial override', () => {
      const result = resolveOptions({ header: { env: false } });
      expect(result.header.env).toBe(false);
    });
  });

  describe('reproduction', () => {
    it('disables reproduction when false', () => {
      const result = resolveOptions({ reproduction: false });
      expect(result.reproduction).toBe(false);
    });

    it('uses file mode', () => {
      const result = resolveOptions({ reproduction: 'file' });
      expect(result.reproduction).toBe('file');
    });

    it('uses file+name mode by default', () => {
      const result = resolveOptions({});
      expect(result.reproduction).toBe('file+name');
    });
  });

  describe('failures', () => {
    it('uses preset max when not specified', () => {
      const result = resolveOptions({ preset: 'compact' });
      expect(result.failures.max).toBe(20);
    });

    it('overrides preset max with user value', () => {
      const result = resolveOptions({
        preset: 'compact',
        failures: { max: 100 },
      });
      expect(result.failures.max).toBe(100);
    });
  });

  describe('flaky', () => {
    it('disables flaky section when false', () => {
      const result = resolveOptions({ flaky: false });
      expect(result.flaky.enabled).toBe(false);
    });

    it('uses default when flaky is true', () => {
      const result = resolveOptions({ flaky: true });
      expect(result.flaky).toEqual({ enabled: true, max: 20 });
    });

    it('allows max override', () => {
      const result = resolveOptions({ flaky: { max: 5 } });
      expect(result.flaky).toEqual({ enabled: true, max: 5 });
    });

    it('falls back to default max when max is undefined', () => {
      const result = resolveOptions({ flaky: { max: undefined } });
      expect(result.flaky).toEqual({ enabled: true, max: 20 });
    });
  });

  describe('codeFrame', () => {
    it('disables codeFrame when false', () => {
      const result = resolveOptions({ codeFrame: false });
      expect(result.codeFrame.enabled).toBe(false);
    });

    it('allows partial override', () => {
      const result = resolveOptions({ codeFrame: { linesAbove: 5 } });
      expect(result.codeFrame.enabled).toBe(true);
      expect(result.codeFrame.linesAbove).toBe(5);
      expect(result.codeFrame.linesBelow).toBe(2);
    });

    it('uses preset values', () => {
      const result = resolveOptions({ preset: 'full' });
      expect(result.codeFrame.linesAbove).toBe(3);
      expect(result.codeFrame.linesBelow).toBe(3);
    });
  });

  describe('stack', () => {
    it('uses preset stack mode', () => {
      const result = resolveOptions({ preset: 'full' });
      expect(result.stack).toBe('full');
    });

    it('overrides preset with user value', () => {
      const result = resolveOptions({ preset: 'full', stack: 'top' });
      expect(result.stack).toBe('top');
    });

    it('allows numeric limit', () => {
      const result = resolveOptions({ stack: 10 });
      expect(result.stack).toBe(10);
    });

    it('allows disabling stack', () => {
      const result = resolveOptions({ stack: false });
      expect(result.stack).toBe(false);
    });
  });

  describe('candidateFiles', () => {
    it('disables when false', () => {
      const result = resolveOptions({ candidateFiles: false });
      expect(result.candidateFiles.enabled).toBe(false);
    });

    it('allows max override', () => {
      const result = resolveOptions({ candidateFiles: { max: 10 } });
      expect(result.candidateFiles.enabled).toBe(true);
      expect(result.candidateFiles.max).toBe(10);
    });
  });

  describe('console', () => {
    it('disables when false', () => {
      const result = resolveOptions({ console: false });
      expect(result.console.enabled).toBe(false);
    });

    it('uses preset values', () => {
      const result = resolveOptions({ preset: 'full' });
      expect(result.console.maxLogsPerTestPath).toBe(200);
    });

    it('allows partial override', () => {
      const result = resolveOptions({ console: { maxCharsPerEntry: 1000 } });
      expect(result.console.enabled).toBe(true);
      expect(result.console.maxCharsPerEntry).toBe(1000);
      expect(result.console.maxLogsPerTestPath).toBe(10);
    });
  });

  describe('errors', () => {
    it('disables unhandled when false', () => {
      const result = resolveOptions({ errors: false });
      expect(result.errors.unhandled).toBe(false);
    });

    it('allows partial override', () => {
      const result = resolveOptions({ errors: { unhandled: false } });
      expect(result.errors.unhandled).toBe(false);
    });
  });
});

const ROOT_PATH = '/test/root';
const PATH_A = `${ROOT_PATH}/a.test.ts`;
const PATH_B = `${ROOT_PATH}/b.test.ts`;

const createConsoleLog = (
  testPath: string,
  content: string,
  project = 'default',
): UserConsoleLog => ({
  content,
  name: 'log',
  testPath,
  relativeTestPath: testPath.slice(`${ROOT_PATH}/`.length),
  project,
  type: 'stdout',
});

const createFailedTest = (
  testPath: string,
  name: string,
  project = 'default',
): TestResult => ({
  testId: `${project}:${testPath}#${name}`,
  status: 'failed',
  name,
  fullName: name,
  testPath,
  relativeTestPath: testPath.slice(`${ROOT_PATH}/`.length),
  project,
  errors: [{ name: 'Error', message: `${name} failed` }],
});

const createFailedFile = (
  testPath: string,
  results: TestResult[],
  project = 'default',
): TestFileResult => ({
  testId: `${project}:${testPath}`,
  status: 'failed',
  name: testPath,
  fullName: testPath,
  testPath,
  relativeTestPath: testPath.slice(`${ROOT_PATH}/`.length),
  project,
  results,
  summary: {
    total: results.length,
    passed: 0,
    failed: results.length,
    skipped: 0,
    todo: 0,
    flaky: 0,
  },
});

const setupMdReporter = (
  options: MdReporterOptions = {
    header: false,
    reproduction: false,
    codeFrame: false,
  },
  reproFlags?: ReproFlags,
) => {
  const reporter = new MdReporter({
    rootPath: ROOT_PATH,
    config: {} as NormalizedConfig,
    options,
    testState: {} as RstestTestState,
    reproFlags,
  });

  const output: string[] = [];
  rs.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    output.push(String(chunk));
    return true;
  });

  onTestFinished(() => {
    rs.restoreAllMocks();
  });

  return {
    fileStart: (testPath: string, project = 'default') =>
      reporter.onTestFileStart({
        testId: `${project}:${testPath}`,
        testPath,
        relativeTestPath: testPath.slice(`${ROOT_PATH}/`.length),
        project,
        tests: [],
      }),
    log: (testPath: string, content: string, project = 'default') =>
      reporter.onUserConsoleLog(createConsoleLog(testPath, content, project)),
    // Typed through the `Reporter` contract so the payload keeps the fields the
    // md reporter deliberately ignores.
    runEnd: async (
      payload: Omit<
        Parameters<NonNullable<Reporter['onTestRunEnd']>>[0],
        | 'duration'
        | 'getSourcemap'
        | 'snapshotSummary'
        | 'summary'
        | 'unhandledErrors'
        | 'status'
      > & {
        status?: Parameters<NonNullable<Reporter['onTestRunEnd']>>[0]['status'];
        summary?: Parameters<
          NonNullable<Reporter['onTestRunEnd']>
        >[0]['summary'];
      },
    ) => {
      await reporter.onTestRunEnd({
        ...payload,
        status: payload.status ?? 'failed',
        duration: emptyDuration,
        getSourcemap: async () => null,
        snapshotSummary: emptySnapshotSummary,
        summary: payload.summary ?? computeSummary(payload.results),
        unhandledErrors: [],
      });
      return output.join('');
    },
  };
};

describe('MdReporter watch reruns', () => {
  it('keeps only the latest console logs per file and reports session-wide failures', async () => {
    const { fileStart, log, runEnd } = setupMdReporter();

    fileStart(PATH_A);
    log(PATH_A, 'a first cycle');
    fileStart(PATH_B);
    log(PATH_B, 'b only cycle');

    // Watch rerun of file A only.
    fileStart(PATH_A);
    log(PATH_A, 'a second cycle');

    const testA = createFailedTest(PATH_A, 'fails in a');
    const testB = createFailedTest(PATH_B, 'fails in b');

    const report = await runEnd({
      results: [
        createFailedFile(PATH_A, [testA]),
        createFailedFile(PATH_B, [testB]),
      ],
      testResults: [testA, testB],
      rerunTestPaths: [PATH_A],
    });

    expect(report).toContain('[stdout] log: a second cycle');
    expect(report).not.toContain('[stdout] log: a first cycle');
    expect(report).toContain('[stdout] log: b only cycle');

    expect(report).toContain('### [F01] a.test.ts :: fails in a');
    expect(report).toContain('### [F02] b.test.ts :: fails in b');
  });

  it('keeps the logs of each project running the same file', async () => {
    const { fileStart, log, runEnd } = setupMdReporter();

    fileStart(PATH_A, 'node');
    log(PATH_A, 'from node', 'node');
    fileStart(PATH_A, 'jsdom');
    log(PATH_A, 'from jsdom', 'jsdom');

    const nodeTest = createFailedTest(PATH_A, 'fails in a', 'node');
    const jsdomTest = createFailedTest(PATH_A, 'fails in a', 'jsdom');

    const report = await runEnd({
      results: [
        createFailedFile(PATH_A, [nodeTest], 'node'),
        createFailedFile(PATH_A, [jsdomTest], 'jsdom'),
      ],
      testResults: [nodeTest, jsdomTest],
    });

    expect(report).toContain('[stdout] log: from node');
    expect(report).toContain('[stdout] log: from jsdom');
  });

  it('drops the logs of files that left the result snapshot', async () => {
    const { fileStart, log, runEnd } = setupMdReporter();

    fileStart(PATH_A);
    log(PATH_A, 'a only cycle');
    fileStart(PATH_B);
    log(PATH_B, 'b only cycle');

    const testB = createFailedTest(PATH_B, 'fails in b');

    // File A was deleted, so the watch snapshot no longer lists it.
    const report = await runEnd({
      results: [createFailedFile(PATH_B, [testB])],
      testResults: [testB],
    });

    expect(report).toContain('[stdout] log: b only cycle');
    expect(report).not.toContain('[stdout] log: a only cycle');
  });
});

describe('MdReporter error causes', () => {
  it('reports the whole cause chain of an error', async () => {
    const { runEnd } = setupMdReporter();
    const test: TestResult = {
      ...createFailedTest(PATH_A, 'loads the user'),
      errors: [
        {
          name: 'Error',
          message: 'Failed to load user',
          stack:
            'Error: Failed to load user\n    at loadUser (/test/root/src/user.ts:8:11)',
          cause: {
            name: 'TypeError',
            message: 'fetch failed',
            stack:
              'TypeError: fetch failed\n    at request (/test/root/src/api.ts:3:9)',
            cause: {
              name: 'Error',
              message: 'connect ECONNREFUSED 127.0.0.1:5432',
            },
          },
        },
      ],
    };

    const report = await runEnd({
      results: [createFailedFile(PATH_A, [test])],
      testResults: [test],
    });
    const [, details = ''] =
      /details:\n\n```json\n([\s\S]*?)\n```/.exec(report) ?? [];

    expect(JSON.parse(details).errors[0].cause).toEqual({
      type: 'TypeError',
      message: 'fetch failed',
      topFrame: { file: 'src/api.ts', line: 3, column: 9, method: 'request' },
      stackFrames: [],
      cause: {
        type: 'Error',
        message: 'connect ECONNREFUSED 127.0.0.1:5432',
        topFrame: null,
        stackFrames: [],
      },
    });
  });
});

const parseSummary = (report: string) => {
  const [, summaryJson = ''] =
    /## Summary\n\n```json\n([\s\S]*?)\n```/.exec(report) ?? [];
  return JSON.parse(summaryJson);
};

describe('MdReporter interrupted runs', () => {
  it('reports interruptedBy and keeps console logs for in-flight partial failures', async () => {
    const { log, runEnd } = setupMdReporter();
    const partialFailure = createFailedTest(PATH_A, 'fails before signal');
    log(PATH_A, 'output before signal');

    const report = await runEnd({
      status: 'failed',
      interruptedBy: 'SIGTERM',
      results: [],
      testResults: [partialFailure],
      summary: {
        tests: {
          total: 1,
          passed: 0,
          failed: 1,
          skipped: 0,
          todo: 0,
          flaky: 0,
        },
        files: { total: 0, failed: 0 },
      },
    });

    expect(parseSummary(report)).toMatchObject({
      status: 'failed',
      interruptedBy: 'SIGTERM',
    });
    expect(report).toContain(
      '# Rstest Test Execution Report\n\nTest run interrupted (SIGTERM).\n\n## Summary',
    );
    expect(report).toContain('### [F01] a.test.ts :: fails before signal');
    expect(report).toContain('[stdout] log: output before signal');
  });

  it('reports interruptedBy without partial results and omits the all-passed note', async () => {
    const { runEnd } = setupMdReporter();

    const report = await runEnd({
      status: 'error',
      interruptedBy: 'SIGINT',
      results: [],
      testResults: [],
    });

    expect(parseSummary(report)).toMatchObject({
      status: 'error',
      interruptedBy: 'SIGINT',
    });
    expect(report).toContain('Test run interrupted (SIGINT).');
    expect(report).toContain('No test failures reported.');
    expect(report).not.toContain('all tests passed');
  });
});

describe('MdReporter failure list repro', () => {
  it('wraps truncated Failure List repro commands in CommonMark inline code spans', async () => {
    const { runEnd } = setupMdReporter({
      header: false,
      reproduction: 'file+name',
      failures: { max: 1 },
      codeFrame: false,
      stack: false,
      candidateFiles: false,
    });
    const failedTests = [
      createFailedTest(PATH_A, 'parses foo(bar)'),
      createFailedTest(PATH_A, 'handles `ticks`\nnext line'),
    ];

    const report = await runEnd({
      status: 'failed',
      results: [createFailedFile(PATH_A, failedTests)],
      testResults: failedTests,
    });

    const failureList = report.slice(
      report.indexOf('### Failure List'),
      report.indexOf('### Failure Details'),
    );
    expect(failureList).toContain(
      "  - repro: `npx rstest 'a.test.ts' --testNamePattern 'parses foo\\(bar\\)'`",
    );
    expect(failureList).toContain(
      "  - repro: `` npx rstest 'a.test.ts' --testNamePattern 'handles `ticks`\\nnext line' ``",
    );
  });
});

describe('MdReporter flaky tests', () => {
  const createFlakyTest = (
    testPath: string,
    name: string,
    retryCount = 1,
    retryErrors: TestResult['retryErrors'] = [
      { name: 'AssertionError', message: 'expected 1 to be 2' },
    ],
  ): TestResult => ({
    testId: `default:${testPath}#${name}`,
    status: 'passed',
    name,
    fullName: name,
    testPath,
    relativeTestPath: testPath.slice(`${ROOT_PATH}/`.length),
    project: 'default',
    retryCount,
    retryErrors,
  });

  const createPassedFile = (
    testPath: string,
    results: TestResult[],
  ): TestFileResult => ({
    testId: `default:${testPath}`,
    status: 'passed',
    name: testPath,
    fullName: testPath,
    testPath,
    relativeTestPath: testPath.slice(`${ROOT_PATH}/`.length),
    project: 'default',
    results,
    summary: getFileSummary(results),
  });

  it('reports flakyTests count and ## Flaky Tests section with retry summary and repro', async () => {
    const { runEnd } = setupMdReporter({
      header: false,
      reproduction: 'file+name',
      codeFrame: false,
    });
    const flakyTest = createFlakyTest(PATH_A, 'retries foo(bar)', 2, [
      {
        name: 'AssertionError',
        message: `${'\u001b[31m'}expected 1 to be 2${'\u001b[39m'}`,
      },
      { name: 'Error', message: 'temporary timeout' },
    ]);

    const report = await runEnd({
      status: 'passed',
      results: [createPassedFile(PATH_A, [flakyTest])],
      testResults: [flakyTest],
    });

    expect(parseSummary(report).counts.flakyTests).toBe(1);
    expect(report).toContain('## Flaky Tests');
    expect(report).toContain('- a.test.ts :: retries foo(bar) (retry x2)');
    expect(report).toContain(
      '  - previousFailure: AssertionError: expected 1 to be 2; Error: temporary timeout',
    );
    expect(report).toContain(
      "  - repro: `npx rstest 'a.test.ts' --testNamePattern 'retries foo\\(bar\\)'`",
    );
  });

  it('includes --root and --config in repro commands when reproFlags are provided', async () => {
    const { runEnd } = setupMdReporter(
      {
        header: false,
        reproduction: 'file+name',
        codeFrame: false,
        stack: false,
        candidateFiles: false,
      },
      { root: 'packages/web', configPath: 'rstest.e2e.config.mts' },
    );
    const failedTest = createFailedTest(PATH_A, 'fails with custom config');
    const flakyTest = createFlakyTest(PATH_A, 'retries with custom config');

    const report = await runEnd({
      status: 'failed',
      results: [createFailedFile(PATH_A, [failedTest, flakyTest])],
      testResults: [failedTest, flakyTest],
    });

    expect(report).toContain(
      "npx rstest 'a.test.ts' --root 'packages/web' --config 'rstest.e2e.config.mts' --testNamePattern 'fails with custom config'",
    );
    expect(report).toContain(
      "npx rstest 'a.test.ts' --root 'packages/web' --config 'rstest.e2e.config.mts' --testNamePattern 'retries with custom config'",
    );
  });

  it('still prints ## Flaky Tests on non-focused passing runs when test lists are omitted', async () => {
    const { runEnd } = setupMdReporter({
      header: false,
      reproduction: false,
      codeFrame: false,
    });
    const tests: TestResult[] = Array.from({ length: 12 }, (_, index) =>
      index === 0
        ? createFlakyTest(PATH_A, 'flaky case')
        : {
            testId: `default:${PATH_A}#pass-${index}`,
            status: 'passed',
            name: `pass-${index}`,
            fullName: `pass-${index}`,
            testPath: PATH_A,
            relativeTestPath: 'a.test.ts',
            project: 'default',
          },
    );

    const report = await runEnd({
      status: 'passed',
      results: [createPassedFile(PATH_A, tests)],
      testResults: tests,
    });

    expect(report).toContain(
      'Note: all tests passed. Lists omitted for brevity.',
    );
    expect(report).toContain('## Flaky Tests');
    expect(report).toContain('- a.test.ts :: flaky case (retry x1)');
    expect(report).not.toContain('  - repro:');
  });

  it('omits ## Flaky Tests when flaky is false or max is 0 while keeping counts.flakyTests', async () => {
    const flakyTest = createFlakyTest(PATH_A, 'flaky case');

    for (const flakyOption of [false, { max: 0 }] as const) {
      const { runEnd } = setupMdReporter({
        header: false,
        reproduction: false,
        codeFrame: false,
        flaky: flakyOption,
      });

      const report = await runEnd({
        status: 'passed',
        results: [createPassedFile(PATH_A, [flakyTest])],
        testResults: [flakyTest],
      });

      expect(parseSummary(report).counts.flakyTests).toBe(1);
      expect(report).not.toContain('## Flaky Tests');
    }
  });

  it('truncates ## Flaky Tests beyond flaky.max', async () => {
    const { runEnd } = setupMdReporter({
      header: false,
      reproduction: false,
      codeFrame: false,
      flaky: { max: 2 },
    });
    const flakyTests = [
      createFlakyTest(PATH_A, 'flaky 1'),
      createFlakyTest(PATH_A, 'flaky 2'),
      createFlakyTest(PATH_A, 'flaky 3'),
    ];

    const report = await runEnd({
      status: 'passed',
      results: [createPassedFile(PATH_A, flakyTests)],
      testResults: flakyTests,
    });

    const flakySection = report.slice(report.indexOf('## Flaky Tests'));
    expect(flakySection).toContain('- a.test.ts :: flaky 1 (retry x1)');
    expect(flakySection).toContain('- a.test.ts :: flaky 2 (retry x1)');
    expect(flakySection).not.toContain('flaky 3');
    expect(flakySection).toContain('Note: list truncated (showing 2 of 3).');
  });

  it('does not treat failed tests with retries as flaky', async () => {
    const { runEnd } = setupMdReporter();
    const failedRetriedTest: TestResult = {
      ...createFailedTest(PATH_A, 'still fails'),
      retryCount: 2,
    };

    const report = await runEnd({
      results: [createFailedFile(PATH_A, [failedRetriedTest])],
      testResults: [failedRetriedTest],
    });

    expect(parseSummary(report).counts.flakyTests).toBe(0);
    expect(report).not.toContain('## Flaky Tests');
  });

  it('includes failure attachments in details JSON even in compact preset and omits them when absent', async () => {
    const { runEnd } = setupMdReporter({
      preset: 'compact',
      header: false,
      reproduction: false,
    });
    const failedWithAttachment: TestResult = {
      ...createFailedTest(PATH_A, 'with screenshot'),
      attachments: [
        {
          name: 'screenshot',
          path: `${ROOT_PATH}/.rstest/screenshots/fail.png`,
          relativePath: '.rstest/screenshots/fail.png',
          contentType: 'image/png',
        },
      ],
    };
    const failedWithoutAttachment = createFailedTest(PATH_A, 'no screenshot');

    const report = await runEnd({
      results: [
        createFailedFile(PATH_A, [
          failedWithAttachment,
          failedWithoutAttachment,
        ]),
      ],
      testResults: [failedWithAttachment, failedWithoutAttachment],
    });

    const detailsBlocks = Array.from(
      report.matchAll(/details:\n\n```json\n([\s\S]*?)\n```/g),
      (match) => JSON.parse(match[1]!),
    );
    expect(detailsBlocks).toHaveLength(2);
    expect(detailsBlocks[0].attachments).toEqual([
      {
        name: 'screenshot',
        path: '.rstest/screenshots/fail.png',
        contentType: 'image/png',
      },
    ]);
    expect(detailsBlocks[1]).not.toHaveProperty('attachments');
  });

  it('lists attachments with inline-code paths in ## Flaky Tests', async () => {
    const { runEnd } = setupMdReporter({
      header: false,
      reproduction: false,
      codeFrame: false,
    });
    const flakyTest: TestResult = {
      ...createFlakyTest(PATH_A, 'recovers after retries', 2),
      attachments: [
        {
          name: 'screenshot',
          path: `${ROOT_PATH}/.rstest/screenshots/attempt-0.png`,
          relativePath: '.rstest/screenshots/attempt-0.png',
          contentType: 'image/png',
          retryCount: 0,
        },
        {
          name: 'screenshot',
          path: `${ROOT_PATH}/.rstest/screenshots/attempt (1).png`,
          relativePath: '.rstest/screenshots/attempt (1).png',
          contentType: 'image/png',
          retryCount: 1,
        },
      ],
    };

    const report = await runEnd({
      status: 'passed',
      results: [createPassedFile(PATH_A, [flakyTest])],
      testResults: [flakyTest],
    });

    expect(report).toContain(
      '  - attachments: screenshot: `.rstest/screenshots/attempt-0.png`, screenshot (Retry x1): `.rstest/screenshots/attempt (1).png`',
    );
  });
});
