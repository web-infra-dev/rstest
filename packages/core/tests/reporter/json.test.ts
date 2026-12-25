import { describe, expect, it, onTestFinished, rs } from '@rstest/core';
import { JsonReporter } from '../../src/reporter/json';
import type { Duration, TestFileResult, TestResult } from '../../src/types';
import {
  emptyFileSummary,
  emptyRunEndPayload,
  emptySnapshotSummary,
} from './helpers';

describe('JsonReporter', () => {
  it('should create JSON report correctly', async () => {
    const reporter = new JsonReporter({
      options: {},
    });

    const mockTestResults: TestResult[] = [
      {
        status: 'passed',
        name: 'should pass',
        fullName: 'should pass',
        testPath: '/test/root/test1.test.ts',
        relativeTestPath: 'test1.test.ts',
        duration: 100,
        project: 'default',
        testId: '1',
      },
      {
        status: 'failed',
        name: 'should fail',
        fullName: 'should fail',
        testPath: '/test/root/test1.test.ts',
        relativeTestPath: 'test1.test.ts',
        duration: 200,
        errors: [
          {
            message: 'Test failed',
            name: 'AssertionError',
            stack: 'Error: Test failed',
          },
        ],
        project: 'default',
        testId: '2',
      },
      {
        status: 'skipped',
        name: 'should skip',
        fullName: 'should skip',
        testPath: '/test/root/test1.test.ts',
        relativeTestPath: 'test1.test.ts',
        duration: 0,
        project: 'default',
        testId: '3',
      },
    ];

    const mockFileResults: TestFileResult[] = [
      {
        status: 'failed',
        name: 'test1.test.ts',
        fullName: 'test1.test.ts',
        testPath: '/test/root/test1.test.ts',
        relativeTestPath: 'test1.test.ts',
        duration: 300,
        results: mockTestResults.map((test) =>
          test.status === 'failed' ? { ...test, duration: 150 } : test,
        ),
        project: 'default',
        testId: 'file-1',
        summary: {
          total: 3,
          passed: 1,
          failed: 1,
          skipped: 1,
          todo: 0,
          flaky: 0,
        },
      },
    ];

    const mockDuration: Duration = {
      totalTime: 500,
      buildTime: 100,
      testTime: 300,
    };

    const logs: string[] = [];

    rs.spyOn(console, 'log').mockImplementation((...args) => {
      logs.push(args.join(' '));
    });

    onTestFinished(() => {
      rs.resetAllMocks();
    });

    await reporter.onTestRunEnd({
      status: 'failed',
      results: mockFileResults,
      testResults: mockTestResults,
      duration: mockDuration,
      snapshotSummary: emptySnapshotSummary,
      summary: {
        tests: {
          total: 3,
          passed: 1,
          failed: 1,
          skipped: 1,
          todo: 0,
          flaky: 0,
        },
        files: { total: 1, failed: 1 },
      },
      unhandledErrors: [],
      getSourcemap: async () => null,
    });

    const report = JSON.parse(logs.join('\n'));

    expect(report.tool).toBe('rstest');
    expect(report.status).toBe('failed');
    expect(report.summary).toEqual({
      testFiles: 1,
      failedFiles: 1,
      tests: 3,
      failedTests: 1,
      passedTests: 1,
      skippedTests: 1,
      todoTests: 0,
      flakyTests: 0,
    });
    expect(report.files[0].testPath).toBe('test1.test.ts');
    expect(report.tests[0].testPath).toBe('test1.test.ts');
    // Entries keep the pre-1.0 shape: `testPath` is the only path field, and
    // per-file counts stay out of the report.
    expect(report.files[0].relativeTestPath).toBeUndefined();
    expect(report.files[0].summary).toBeUndefined();
    expect(report.tests[0].relativeTestPath).toBeUndefined();
    expect(report.files[0].results[1].duration).toBe(150);
    expect(report.tests[1].duration).toBe(200);
    expect(report.tests[1].errors[0].message).toBe('Test failed');
  });

  it('includes flakyTests in report summary when tests pass after retry', async () => {
    const reporter = new JsonReporter({
      options: {},
    });

    const flakyTest: TestResult = {
      status: 'passed',
      name: 'passes on retry',
      fullName: 'passes on retry',
      testPath: '/test/root/flaky.test.ts',
      relativeTestPath: 'flaky.test.ts',
      duration: 50,
      retryCount: 1,
      retryErrors: [{ name: 'AssertionError', message: 'expected 1 to be 2' }],
      project: 'default',
      testId: 'flaky-1',
    };

    const logs: string[] = [];
    rs.spyOn(console, 'log').mockImplementation((...args) => {
      logs.push(args.join(' '));
    });
    onTestFinished(() => {
      rs.resetAllMocks();
    });

    await reporter.onTestRunEnd({
      ...emptyRunEndPayload,
      status: 'passed',
      results: [
        {
          status: 'passed',
          name: 'flaky.test.ts',
          fullName: 'flaky.test.ts',
          testPath: '/test/root/flaky.test.ts',
          relativeTestPath: 'flaky.test.ts',
          results: [flakyTest],
          project: 'default',
          testId: 'file-flaky',
          summary: {
            total: 1,
            passed: 1,
            failed: 0,
            skipped: 0,
            todo: 0,
            flaky: 1,
          },
        },
      ],
      testResults: [flakyTest],
      summary: {
        tests: {
          total: 1,
          passed: 1,
          failed: 0,
          skipped: 0,
          todo: 0,
          flaky: 1,
        },
        files: { total: 1, failed: 0 },
      },
    });

    const report = JSON.parse(logs.join('\n'));
    expect(report.status).toBe('passed');
    expect(report.summary.flakyTests).toBe(1);
    expect(report.summary.passedTests).toBe(1);
    expect(report.tests[0].retryCount).toBe(1);
  });

  it.for(['failed', 'error'] as const)(
    'preserves the host status %s for empty runs',
    async (status) => {
      const reporter = new JsonReporter({
        options: {},
      });

      const logs: string[] = [];

      rs.spyOn(console, 'log').mockImplementation((...args) => {
        logs.push(args.join(' '));
      });

      onTestFinished(() => {
        rs.resetAllMocks();
      });

      await reporter.onTestRunEnd({
        ...emptyRunEndPayload,
        status,
      });

      const report = JSON.parse(logs.join('\n'));

      expect(report.status).toBe(status);
      expect(report.summary.tests).toBe(0);
    },
  );

  it('keeps the cause chain of unhandled errors', async () => {
    const reporter = new JsonReporter({
      options: {},
    });

    const logs: string[] = [];
    rs.spyOn(console, 'log').mockImplementation((...args) => {
      logs.push(args.join(' '));
    });
    onTestFinished(() => {
      rs.resetAllMocks();
    });

    const unhandledError = {
      name: 'Error',
      message: 'Failed to start the test database',
      stack: 'Error: Failed to start the test database\n    at globalSetup',
      cause: {
        name: 'Error',
        message: 'connect ECONNREFUSED 127.0.0.1:5432',
        stack: 'Error: connect ECONNREFUSED 127.0.0.1:5432\n    at connect',
        cause: { message: 'socket closed' },
      },
    };

    await reporter.onTestRunEnd({
      ...emptyRunEndPayload,
      status: 'error',
      unhandledErrors: [unhandledError],
    });

    const report = JSON.parse(logs.join('\n'));

    expect(report.unhandledErrors).toEqual([unhandledError]);
  });

  it('includes interruptedBy and keeps logs for in-flight files with partial test results', async () => {
    const reporter = new JsonReporter({
      options: {},
    });

    const logs: string[] = [];
    rs.spyOn(console, 'log').mockImplementation((...args) => {
      logs.push(args.join(' '));
    });
    onTestFinished(() => {
      rs.resetAllMocks();
    });

    const inFlightPath = '/test/root/interrupted.test.ts';
    const partialTest: TestResult = {
      status: 'failed',
      name: 'fails before signal',
      fullName: 'fails before signal',
      testPath: inFlightPath,
      relativeTestPath: 'interrupted.test.ts',
      errors: [{ name: 'Error', message: 'failure before interruption' }],
      project: 'default',
      testId: 'case-1',
    };

    reporter.onUserConsoleLog({
      content: 'partial log',
      name: 'log',
      testPath: inFlightPath,
      relativeTestPath: 'interrupted.test.ts',
      project: 'default',
      type: 'stdout',
    });

    await reporter.onTestRunEnd({
      ...emptyRunEndPayload,
      status: 'failed',
      interruptedBy: 'SIGTERM',
      results: [],
      testResults: [partialTest],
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

    const report = JSON.parse(logs.join('\n'));

    expect(report.status).toBe('failed');
    expect(report.interruptedBy).toBe('SIGTERM');
    expect(report.files).toEqual([]);
    expect(report.tests).toHaveLength(1);
    expect(report.consoleLogs).toEqual([
      expect.objectContaining({
        testPath: 'interrupted.test.ts',
        content: 'partial log',
      }),
    ]);
  });

  it('keeps logs for an in-flight file interrupted before any test finishes', async () => {
    const reporter = new JsonReporter({
      options: {},
    });

    const logs: string[] = [];
    rs.spyOn(console, 'log').mockImplementation((...args) => {
      logs.push(args.join(' '));
    });
    onTestFinished(() => {
      rs.resetAllMocks();
    });

    reporter.onUserConsoleLog({
      content: 'hanging before first result',
      name: 'log',
      testPath: '/test/root/hanging.test.ts',
      relativeTestPath: 'hanging.test.ts',
      project: 'default',
      type: 'stdout',
    });

    await reporter.onTestRunEnd({
      ...emptyRunEndPayload,
      status: 'failed',
      interruptedBy: 'SIGTERM',
      results: [],
      testResults: [],
    });

    const report = JSON.parse(logs.join('\n'));

    expect(report.status).toBe('failed');
    expect(report.interruptedBy).toBe('SIGTERM');
    expect(report.files).toEqual([]);
    expect(report.tests).toEqual([]);
    expect(report.consoleLogs).toEqual([
      expect.objectContaining({
        testPath: 'hanging.test.ts',
        content: 'hanging before first result',
      }),
    ]);
  });

  describe('console logs', () => {
    const PATH_A = '/test/root/a.test.ts';
    const PATH_B = '/test/root/b.test.ts';

    const passedFile = (testPath: string, project: string): TestFileResult => ({
      testId: `${project}:${testPath}`,
      status: 'passed',
      name: testPath,
      fullName: testPath,
      testPath,
      relativeTestPath: testPath.slice('/test/root/'.length),
      project,
      results: [],
      summary: emptyFileSummary,
    });

    const setup = () => {
      const reporter = new JsonReporter({
        options: {},
      });

      const stdout: string[] = [];
      rs.spyOn(console, 'log').mockImplementation((...args) => {
        stdout.push(args.join(' '));
      });
      onTestFinished(() => {
        rs.resetAllMocks();
      });

      return {
        fileStart: (testPath: string, project = 'default') =>
          reporter.onTestFileStart({
            testId: `${project}:${testPath}`,
            testPath,
            relativeTestPath: testPath.slice('/test/root/'.length),
            project,
            tests: [],
          }),
        consoleLog: (testPath: string, content: string, project = 'default') =>
          reporter.onUserConsoleLog({
            content,
            name: 'log',
            testPath,
            relativeTestPath: testPath.slice('/test/root/'.length),
            project,
            type: 'stdout',
          }),
        runEnd: async (results: TestFileResult[]) => {
          await reporter.onTestRunEnd({
            ...emptyRunEndPayload,
            results,
          });
          const report = JSON.parse(stdout.join('\n'));
          return (
            report.consoleLogs?.map(
              (log: { testPath: string; content: string }) =>
                `${log.testPath}: ${log.content}`,
            ) ?? []
          );
        },
      };
    };

    it('should keep only the latest logs of a rerun file, in arrival order', async () => {
      const { fileStart, consoleLog, runEnd } = setup();

      fileStart(PATH_A);
      consoleLog(PATH_A, 'a first cycle');
      fileStart(PATH_B);
      consoleLog(PATH_B, 'b only cycle');

      // Watch rerun of file A only.
      fileStart(PATH_A);
      consoleLog(PATH_A, 'a second cycle');

      expect(
        await runEnd([
          passedFile(PATH_A, 'default'),
          passedFile(PATH_B, 'default'),
        ]),
      ).toEqual(['b.test.ts: b only cycle', 'a.test.ts: a second cycle']);
    });

    it('should keep logs of other projects running the same file', async () => {
      const { fileStart, consoleLog, runEnd } = setup();

      fileStart(PATH_A, 'node');
      consoleLog(PATH_A, 'from node', 'node');
      fileStart(PATH_A, 'jsdom');
      consoleLog(PATH_A, 'from jsdom', 'jsdom');

      expect(
        await runEnd([passedFile(PATH_A, 'node'), passedFile(PATH_A, 'jsdom')]),
      ).toEqual(['a.test.ts: from node', 'a.test.ts: from jsdom']);
    });

    it('should drop logs of files that left the result snapshot', async () => {
      const { fileStart, consoleLog, runEnd } = setup();

      fileStart(PATH_A);
      consoleLog(PATH_A, 'a only cycle');
      fileStart(PATH_B);
      consoleLog(PATH_B, 'b only cycle');

      // File A was deleted, so the watch snapshot no longer lists it.
      expect(await runEnd([passedFile(PATH_B, 'default')])).toEqual([
        'b.test.ts: b only cycle',
      ]);
    });
  });

  it('normalizes attachment paths relative to root and omits empty attachments', async () => {
    const reporter = new JsonReporter({ options: {} });
    const logs: string[] = [];
    rs.spyOn(console, 'log').mockImplementation((...args) => {
      logs.push(args.join(' '));
    });
    onTestFinished(() => {
      rs.resetAllMocks();
    });

    const failedTest: TestResult = {
      status: 'failed',
      name: 'fails with screenshot',
      fullName: 'fails with screenshot',
      testPath: '/test/root/a.test.ts',
      relativeTestPath: 'a.test.ts',
      errors: [{ name: 'Error', message: 'boom' }],
      project: 'default',
      testId: 'case-1',
      attachments: [
        {
          name: 'screenshot',
          path: '/test/root/.rstest/screenshots/a.png',
          relativePath: '.rstest/screenshots/a.png',
          contentType: 'image/png',
          retryCount: 1,
        },
      ],
    };
    const passedTest: TestResult = {
      status: 'passed',
      name: 'passes cleanly',
      fullName: 'passes cleanly',
      testPath: '/test/root/a.test.ts',
      relativeTestPath: 'a.test.ts',
      project: 'default',
      testId: 'case-2',
      attachments: [],
    };
    const fileResult: TestFileResult = {
      status: 'failed',
      name: 'a.test.ts',
      fullName: 'a.test.ts',
      testPath: '/test/root/a.test.ts',
      relativeTestPath: 'a.test.ts',
      results: [failedTest, passedTest],
      project: 'default',
      testId: 'file-1',
      summary: {
        ...emptyFileSummary,
        total: 2,
        passed: 1,
        failed: 1,
      },
    };

    await reporter.onTestRunEnd({
      ...emptyRunEndPayload,
      status: 'failed',
      results: [fileResult],
      testResults: [failedTest, passedTest],
    });

    const report = JSON.parse(logs.join('\n'));
    const expected = [
      {
        name: 'screenshot',
        path: '.rstest/screenshots/a.png',
        contentType: 'image/png',
        retryCount: 1,
      },
    ];
    expect(report.files[0].results[0].attachments).toEqual(expected);
    expect(report.tests[0].attachments).toEqual(expected);
    expect(report.tests[1].attachments).toBeUndefined();
  });
});
