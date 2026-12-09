import { describe, expect, it, onTestFinished, rs } from '@rstest/core';
import { JUnitReporter } from '../../src/reporter/junit';
import { emptyRunEndPayload, emptyRunSummary } from './helpers';
import type {
  Duration,
  SerializedError,
  TestFileResult,
  TestResult,
} from '../../src/types';

describe('JUnitReporter', () => {
  it('should create JUnit XML report correctly', async () => {
    const reporter = new JUnitReporter({
      rootPath: '/test/root',
      options: {},
    });

    const mockTestResults: TestResult[] = [
      {
        testId: 'test-1',
        status: 'passed',
        name: 'should pass',
        fullName: 'should pass',
        testPath: '/test/root/test1.test.ts',
        relativeTestPath: 'test1.test.ts',
        duration: 100,
        project: 'default',
      },
      {
        testId: 'test-2',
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
            stack:
              'Error: Test failed\n    at test (/test/root/test1.test.ts:10:5)',
          },
        ],
        project: 'default',
      },
      {
        testId: 'test-3',
        status: 'skipped',
        name: 'should skip',
        fullName: 'should skip',
        testPath: '/test/root/test1.test.ts',
        relativeTestPath: 'test1.test.ts',
        duration: 0,
        project: 'default',
      },
    ];

    const mockFileResults: TestFileResult[] = [
      {
        testId: 'test-4',
        status: 'failed',
        name: 'test1.test.ts',
        fullName: 'test1.test.ts',
        testPath: '/test/root/test1.test.ts',
        relativeTestPath: 'test1.test.ts',
        duration: 300,
        results: mockTestResults,
        project: 'default',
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

    // Mock console.log to capture output
    const logs: string[] = [];

    rs.spyOn(console, 'log').mockImplementation((...args) => {
      logs.push(args.join(' '));
    });

    onTestFinished(() => {
      rs.resetAllMocks();
    });

    await reporter.onTestRunEnd({
      ...emptyRunEndPayload,
      results: mockFileResults,
      testResults: mockTestResults,
      duration: mockDuration,
    });

    // Verify that XML was generated
    expect(
      logs.some((log) =>
        log.includes('<?xml version="1.0" encoding="UTF-8"?>'),
      ),
    ).toBe(true);
    expect(logs.some((log) => log.includes('<testsuites'))).toBe(true);
    expect(logs.some((log) => log.includes('<testsuite'))).toBe(true);
    expect(logs.some((log) => log.includes('<testcase'))).toBe(true);
    expect(logs.some((log) => log.includes('should pass'))).toBe(true);
    expect(logs.some((log) => log.includes('should fail'))).toBe(true);
    expect(logs.some((log) => log.includes('should skip'))).toBe(true);
    expect(logs.some((log) => log.includes('<failure'))).toBe(true);
    expect(logs.some((log) => log.includes('<skipped'))).toBe(true);
  });

  it('should handle empty test results', async () => {
    // Mock console.log to capture output
    const logs: string[] = [];

    rs.spyOn(console, 'log').mockImplementation((...args) => {
      logs.push(args.join(' '));
    });

    onTestFinished(() => {
      rs.resetAllMocks();
    });

    const reporter = new JUnitReporter({
      rootPath: '/test/root',
      options: {},
    });

    const mockDuration: Duration = {
      totalTime: 0,
      buildTime: 0,
      testTime: 0,
    };

    await reporter.onTestRunEnd({
      ...emptyRunEndPayload,
      duration: mockDuration,
    });

    expect(logs.some((log) => log.includes('tests="0"'))).toBe(true);
    expect(logs.some((log) => log.includes('failures="0"'))).toBe(true);
  });

  it('uses authoritative summaries and durations', async () => {
    const logs: string[] = [];
    rs.spyOn(console, 'log').mockImplementation((...args) => {
      logs.push(args.join(' '));
    });

    const reporter = new JUnitReporter({ rootPath: '/test/root' });
    const testResult: TestResult = {
      testId: 'case-1',
      status: 'passed',
      name: 'short name',
      fullName: 'suite > authoritative name',
      testPath: '/different/root/test.test.ts',
      relativeTestPath: 'payload/test.test.ts',
      duration: 10,
      project: 'default',
    };
    const fileResult: TestFileResult = {
      ...testResult,
      testId: 'file-1',
      fullName: 'ignored file name',
      duration: 4200,
      results: [testResult],
      summary: {
        total: 9,
        passed: 2,
        failed: 3,
        skipped: 1,
        todo: 3,
        flaky: 0,
      },
    };

    await reporter.onTestRunEnd({
      ...emptyRunEndPayload,
      results: [fileResult],
      testResults: [testResult],
      summary: {
        tests: {
          total: 20,
          passed: 8,
          failed: 4,
          skipped: 2,
          todo: 5,
          flaky: 1,
        },
        files: { total: 1, failed: 1 },
      },
      duration: { totalTime: 9900, buildTime: 700, testTime: 8700 },
    });

    const xml = logs.join('\n');
    expect(xml).toContain(
      '<testsuites name="rstest tests" tests="20" failures="4" errors="0" skipped="7" time="8.7"',
    );
    expect(xml).toContain(
      '<testsuite name="payload/test.test.ts" tests="9" failures="3" errors="0" skipped="4" time="4.2"',
    );
    expect(xml).toContain(
      '<testcase name="suite &gt; authoritative name" classname="payload/test.test.ts" time="0.01">',
    );
  });

  it('keeps completed and interrupted suites separate when projects share a file', async () => {
    const log = rs.spyOn(console, 'log').mockImplementation(() => {});
    const reporter = new JUnitReporter({ rootPath: '/root' });
    const passed: TestResult = {
      project: 'node',
      testPath: '/root/shared.test.ts',
      relativeTestPath: 'shared.test.ts',
      testId: 'case-1',
      name: 'shared case',
      fullName: 'shared case',
      status: 'passed',
    };
    const failed: TestResult = {
      ...passed,
      project: 'web',
      status: 'failed',
      errors: [{ message: 'failed in web' }],
    };
    await reporter.onTestRunEnd({
      ...emptyRunEndPayload,
      interruptedBy: 'SIGTERM',
      results: [
        {
          ...passed,
          testId: 'file-1',
          summary: { ...emptyRunSummary.tests, total: 1, passed: 1 },
          results: [passed],
        },
      ],
      testResults: [passed, failed],
      summary: {
        files: { total: 1, failed: 0 },
        tests: { ...emptyRunSummary.tests, total: 2, passed: 1, failed: 1 },
      },
    });
    const xml = log.mock.calls.flat().join('\n');
    expect(xml).toContain(
      '<testsuite name="shared.test.ts" tests="1" failures="0"',
    );
    expect(xml).toContain(
      '<testsuite name="shared.test.ts" tests="1" failures="1"',
    );
    expect(xml.match(/<testcase name="shared case"/g)).toHaveLength(2);
    expect(xml).toContain('<failure message="failed in web"');
  });

  it('reports a file-level failure as an errored test case', async () => {
    const logs: string[] = [];
    rs.spyOn(console, 'log').mockImplementation((...args) => {
      logs.push(args.join(' '));
    });

    const skippedTest: TestResult = {
      testId: 'hook-1',
      status: 'skipped',
      name: 'never runs',
      fullName: 'never runs',
      testPath: '/test/root/hook.test.ts',
      relativeTestPath: 'hook.test.ts',
      project: 'default',
    };
    const fileResult = (
      relativeTestPath: string,
      results: TestResult[],
      message: string,
      name = 'Error',
    ): TestFileResult => ({
      testId: `file:${relativeTestPath}`,
      status: 'failed',
      name: '',
      fullName: '',
      testPath: `/test/root/${relativeTestPath}`,
      relativeTestPath,
      results,
      project: 'default',
      errors: [{ name, message }],
      summary: {
        ...emptyRunSummary.tests,
        total: results.length,
        skipped: results.length,
      },
    });

    const reporter = new JUnitReporter({ rootPath: '/test/root' });
    await reporter.onTestRunEnd({
      ...emptyRunEndPayload,
      status: 'failed',
      results: [
        fileResult('load.test.ts', [], 'failed <while> loading', 'Load&Error'),
        fileResult('hook.test.ts', [skippedTest], 'beforeAll failed'),
      ],
      testResults: [skippedTest],
      summary: {
        tests: { ...emptyRunSummary.tests, total: 1, skipped: 1 },
        files: { total: 2, failed: 2 },
      },
    });

    const xml = logs.join('\n');
    expect(xml).toContain(
      '<testsuites name="rstest tests" tests="3" failures="0" errors="2" skipped="1"',
    );
    expect(xml).toContain(
      '<testsuite name="load.test.ts" tests="1" failures="0" errors="1" skipped="0"',
    );
    expect(xml).toContain(
      '<testcase name="load.test.ts" classname="load.test.ts" time="0">',
    );
    expect(xml).toContain(
      '<error message="failed &lt;while&gt; loading" type="Load&amp;Error">failed &lt;while&gt; loading</error>',
    );
    expect(xml).toContain(
      '<testsuite name="hook.test.ts" tests="2" failures="0" errors="1" skipped="1"',
    );
    expect(xml).toContain(
      '<error message="beforeAll failed" type="Error">beforeAll failed</error>',
    );
    expect(xml).not.toContain('<failure');
  });

  it('reports escaped unhandled errors as suite stderr', async () => {
    const logs: string[] = [];
    rs.spyOn(console, 'log').mockImplementation((...args) => {
      logs.push(args.join(' '));
    });

    const reporter = new JUnitReporter({ rootPath: '/test/root' });
    await reporter.onTestRunEnd({
      ...emptyRunEndPayload,
      unhandledErrors: [
        {
          name: 'UnhandledError',
          message: 'crashed <before> & after',
          stack:
            'UnhandledError: crashed <before> & after\n    at setup.ts:1:1',
        },
      ],
    });

    const xml = logs.join('\n');
    expect(xml).toContain('errors="1"');
    expect(xml).toContain('<testsuite name="rstest unhandled errors"');
    expect(xml).toContain('<system-err>crashed &lt;before&gt; &amp; after');
    expect(xml).toContain('at setup.ts:1:1');
    expect(xml).not.toContain('crashed <before> & after');
  });

  it('reports the cause chain of an error', async () => {
    const logs: string[] = [];
    rs.spyOn(console, 'log').mockImplementation((...args) => {
      logs.push(args.join(' '));
    });

    const error: SerializedError = {
      name: 'Error',
      message: 'Failed to load user',
      stack:
        'Error: Failed to load user\n    at loadUser (/test/root/user.test.ts:19:11)',
      cause: {
        name: 'TypeError',
        message: 'fetch failed',
        stack:
          'TypeError: fetch failed\n    at request (/test/root/user.test.ts:11:11)',
        cause: {
          message: 'Database <connection> refused',
          stack:
            'Error: Database <connection> refused\n    at connect (/test/root/user.test.ts:4:9)',
        },
      },
    };
    const failedTest: TestResult = {
      testId: 'cause-1',
      status: 'failed',
      name: 'loads the user',
      fullName: 'loads the user',
      testPath: '/test/root/user.test.ts',
      relativeTestPath: 'user.test.ts',
      project: 'default',
      errors: [error],
    };

    const reporter = new JUnitReporter({ rootPath: '/test/root' });
    await reporter.onTestRunEnd({
      ...emptyRunEndPayload,
      status: 'failed',
      results: [
        {
          testId: 'file:user.test.ts',
          status: 'failed',
          name: '',
          fullName: '',
          testPath: '/test/root/user.test.ts',
          relativeTestPath: 'user.test.ts',
          results: [failedTest],
          project: 'default',
          summary: { ...emptyRunSummary.tests, total: 1, failed: 1 },
        },
      ],
      testResults: [failedTest],
      unhandledErrors: [error],
    });

    const details = [
      'Failed to load user',
      'at loadUser (user.test.ts:19:11)',
      'Caused by: TypeError: fetch failed',
      'at request (user.test.ts:11:11)',
      'Caused by: Error: Database &lt;connection&gt; refused',
      'at connect (user.test.ts:4:9)',
    ].join('\n');
    const xml = logs.join('\n');
    expect(xml).toContain(
      `<failure message="Failed to load user" type="Error">${details}</failure>`,
    );
    expect(xml).toContain(`<system-err>${details}</system-err>`);
  });

  it('should escape XML special characters', async () => {
    // Mock console.log to capture output
    const logs: string[] = [];

    rs.spyOn(console, 'log').mockImplementation((...args) => {
      logs.push(args.join(' '));
    });

    const reporter = new JUnitReporter({
      rootPath: '/test/root',
    });

    const mockTestResults: TestResult[] = [
      {
        testId: 'test-5',
        status: 'failed',
        name: 'test with <xml> & "quotes" & \'apos\'',
        fullName:
          'test 🧪\u0000/\uD800/\uDFFF/\uFFFE with <xml> & "quotes" & \'apos\'',
        testPath: '/test/root/test.test.ts',
        relativeTestPath: 'test.test.ts',
        duration: 100,
        errors: [
          {
            message: 'Error with <xml> & "quotes" & \'apos\'',
            name: 'TestError',
            stack: 'Error: <xml> & "quotes" & \'apos\'',
          },
        ],
        project: 'default',
      },
    ];

    const mockFileResults: TestFileResult[] = [
      {
        testId: 'test-6',
        status: 'failed',
        name: 'test.test.ts',
        fullName: 'test.test.ts',
        testPath: '/test/root/test.test.ts',
        relativeTestPath: 'test.test.ts',
        duration: 100,
        results: mockTestResults,
        project: 'default',
        summary: {
          total: 1,
          passed: 0,
          failed: 1,
          skipped: 0,
          todo: 0,
          flaky: 0,
        },
      },
    ];

    const mockDuration: Duration = {
      totalTime: 100,
      buildTime: 0,
      testTime: 100,
    };

    await reporter.onTestRunEnd({
      ...emptyRunEndPayload,
      results: mockFileResults,
      testResults: mockTestResults,
      duration: mockDuration,
    });

    expect(logs.join('\n')).toContain('test 🧪/// with &lt;xml&gt;');

    // Verify XML is properly escaped
    expect(logs.some((log) => log.includes('&lt;xml&gt;'))).toBe(true);
    expect(logs.some((log) => log.includes('&amp;'))).toBe(true);
    expect(logs.some((log) => log.includes('&quot;'))).toBe(true);
    expect(logs.some((log) => log.includes('&apos;'))).toBe(true);
    expect(logs.some((log) => log.includes('<xml>'))).toBe(false); // Should not contain unescaped XML
  });
});
