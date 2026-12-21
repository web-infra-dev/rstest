import { describe, expect, it } from '@rstest/core';
import {
  buildPackageManagerReproCommand,
  computeSummary,
  getWorkerReporterOptions,
  markInternalReporter,
  pushFencedBlock,
} from '../../src/reporter/utils';
import type { TestFileResult, TestResult } from '../../src/types';
import { emptyFileSummary } from './helpers';

const test = (status: TestResult['status'], id: string): TestResult => ({
  status,
  name: `test-${id}`,
  fullName: `test-${id}`,
  testPath: '/root/file.test.ts',
  relativeTestPath: 'file.test.ts',
  project: 'default',
  testId: id,
});

const file = (
  status: TestFileResult['status'],
  id: string,
): TestFileResult => ({
  status,
  name: `file-${id}`,
  fullName: `file-${id}`,
  testPath: `/root/file-${id}.test.ts`,
  relativeTestPath: `file-${id}.test.ts`,
  results: [],
  summary: emptyFileSummary,
  project: 'default',
  testId: id,
});

describe('computeSummary', () => {
  it('counts file and nested test results by status', () => {
    const testResults = [
      test('passed', '1'),
      test('passed', '2'),
      test('failed', '3'),
      test('skipped', '4'),
      test('todo', '5'),
    ];
    const passedFile = file('passed', 'a');
    passedFile.results = testResults;
    passedFile.summary = {
      total: 5,
      passed: 2,
      failed: 1,
      skipped: 1,
      todo: 1,
      flaky: 0,
    };

    expect(computeSummary([passedFile, file('failed', 'b')])).toEqual({
      tests: {
        total: 5,
        passed: 2,
        failed: 1,
        skipped: 1,
        todo: 1,
        flaky: 0,
      },
      files: { total: 2, failed: 1 },
    });
  });

  it('counts only passed tests that retried as flaky', () => {
    const passedAfterRetry = test('passed', 'passed-after-retry');
    passedAfterRetry.retryCount = 1;
    const failedAfterRetry = test('failed', 'failed-after-retry');
    failedAfterRetry.retryCount = 2;
    const passedWithoutRetry = test('passed', 'passed-without-retry');
    passedWithoutRetry.retryCount = 0;
    const resultFile = file('failed', 'retries');
    resultFile.results = [
      passedAfterRetry,
      failedAfterRetry,
      passedWithoutRetry,
    ];
    resultFile.summary = {
      total: 3,
      passed: 2,
      failed: 1,
      skipped: 0,
      todo: 0,
      flaky: 1,
    };

    expect(computeSummary([resultFile])).toEqual({
      tests: {
        total: 3,
        passed: 2,
        failed: 1,
        skipped: 0,
        todo: 0,
        flaky: 1,
      },
      files: { total: 1, failed: 1 },
    });
  });
});

describe('buildPackageManagerReproCommand', () => {
  it('escapes RegExp characters in the test name pattern', () => {
    expect(
      buildPackageManagerReproCommand(
        'src/index.test.ts',
        'parser > parses foo(bar) [a] + $1',
        'pnpm',
      ),
    ).toBe(
      "pnpm exec rstest 'src/index.test.ts' --testNamePattern 'parser > parses foo\\(bar\\) \\[a\\] \\+ \\$1'",
    );
  });
});

describe('pushFencedBlock', () => {
  it.each([
    ['plain text', '```'],
    ['```text\nunclosed log', '````'],
    ['```\n</details>\n````\n~~~', '`````'],
  ])('keeps content inside a code block (%#)', (content, fence) => {
    const lines: string[] = [];
    pushFencedBlock(lines, 'text', content);
    expect(lines.join('\n')).toBe(`${fence}text\n${content}\n${fence}\n`);
  });
});

describe('getWorkerReporterOptions', () => {
  it('keeps file and suite subscriptions independent across reporters', () => {
    const file = { onTestFileReady() {} };
    const suite = { onTestSuiteResult() {} };
    markInternalReporter(file);
    markInternalReporter(suite);

    expect(getWorkerReporterOptions([file])).toEqual({
      skipFileReady: false,
      skipSuiteEvents: true,
    });
    expect(getWorkerReporterOptions([suite])).toEqual({
      skipFileReady: true,
      skipSuiteEvents: false,
    });
    expect(getWorkerReporterOptions([file, suite])).toEqual({
      skipFileReady: false,
      skipSuiteEvents: false,
    });
  });

  it('keeps both notifications for custom reporters that can add hooks later', () => {
    const reporter = { onTestFileStart() {} };
    expect(getWorkerReporterOptions([reporter])).toEqual({
      skipFileReady: false,
      skipSuiteEvents: false,
    });
  });
});
