import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'pathe';
import { describe, expect, it, onTestFinished } from '@rstest/core';
import {
  buildPackageManagerReproCommand,
  computeSummary,
  formatPreviousFailureSummary,
  getWorkerReporterOptions,
  markInternalReporter,
  pushFencedBlock,
  resolveReproConfigPath,
  toReportCounts,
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

describe('resolveReproConfigPath', () => {
  it('returns undefined when no config file was loaded or when the default config is auto-discovered', () => {
    expect(resolveReproConfigPath({ cwd: '/repo' })).toBeUndefined();
    expect(
      resolveReproConfigPath({
        cwd: '/repo',
        configFilePath: '/repo/rstest.config.ts',
      }),
    ).toBeUndefined();
  });

  it('returns a relative path for non-default, nested, or parent configs', () => {
    expect(
      resolveReproConfigPath({
        cwd: '/repo',
        configFilePath: '/repo/rstest.e2e.config.mts',
      }),
    ).toBe('rstest.e2e.config.mts');
    expect(
      resolveReproConfigPath({
        cwd: '/repo',
        configFilePath: '/repo/configs/rstest.config.ts',
      }),
    ).toBe('configs/rstest.config.ts');
    expect(
      resolveReproConfigPath({
        cwd: '/repo/packages/web',
        configFilePath: '/repo/rstest.base.config.ts',
      }),
    ).toBe('../../rstest.base.config.ts');
  });

  it('keeps --config when an earlier default extension would shadow the selected default config', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rstest-repro-config-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));

    const mtsConfig = join(dir, 'rstest.config.mts');
    const tsConfig = join(dir, 'rstest.config.ts');
    writeFileSync(mtsConfig, 'export default {};');
    writeFileSync(tsConfig, 'export default {};');

    expect(
      resolveReproConfigPath({ cwd: dir, configFilePath: mtsConfig }),
    ).toBeUndefined();
    expect(resolveReproConfigPath({ cwd: dir, configFilePath: tsConfig })).toBe(
      'rstest.config.ts',
    );
  });

  it('omits cross-drive absolute paths', () => {
    expect(
      resolveReproConfigPath({
        cwd: 'D:/repo',
        configFilePath: 'C:/temp/rstest.config.ts',
      }),
    ).toBeUndefined();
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

  it('includes --config when a custom config path is provided across package managers', () => {
    expect(
      buildPackageManagerReproCommand(
        'e2e/foo.test.ts',
        'suite > runs',
        'pnpm',
        { configPath: 'rstest.e2e.config.mts' },
      ),
    ).toBe(
      "pnpm exec rstest 'e2e/foo.test.ts' --config 'rstest.e2e.config.mts' --testNamePattern 'suite > runs'",
    );
    expect(
      buildPackageManagerReproCommand(
        'e2e/foo.test.ts',
        'suite > runs',
        'yarn',
        { configPath: 'my configs/rstest.e2e.config.mts' },
      ),
    ).toBe(
      "yarn exec rstest -- 'e2e/foo.test.ts' --config 'my configs/rstest.e2e.config.mts' --testNamePattern 'suite > runs'",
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

  it('indents fences and non-empty lines when indent is provided', () => {
    const lines: string[] = ['  - repro:'];
    pushFencedBlock(lines, 'bash', "cmd 'a'\n\ncmd 'b'", '    ');
    expect(lines.join('\n')).toBe(
      "  - repro:\n\n    ```bash\n    cmd 'a'\n\n    cmd 'b'\n    ```\n",
    );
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

describe('toReportCounts', () => {
  it('projects every summary counter into report counts including flakyTests', () => {
    expect(
      toReportCounts({
        files: { total: 3, failed: 1 },
        tests: {
          total: 10,
          passed: 6,
          failed: 1,
          skipped: 2,
          todo: 1,
          flaky: 2,
        },
      }),
    ).toEqual({
      testFiles: 3,
      failedFiles: 1,
      tests: 10,
      failedTests: 1,
      passedTests: 6,
      skippedTests: 2,
      todoTests: 1,
      flakyTests: 2,
    });
  });
});

describe('formatPreviousFailureSummary', () => {
  it('strips ANSI, deduplicates retry errors, and truncates long summaries', () => {
    expect(
      formatPreviousFailureSummary(
        {
          retryErrors: [
            {
              name: 'AssertionError',
              message: `${'\u001b[31m'}expected 1\nto be 2${'\u001b[39m'}`,
            },
            { name: 'AssertionError', message: 'expected 1 to be 2' },
            { name: 'Error', message: 'network timeout' },
          ],
        },
        200,
        '... [truncated]',
      ),
    ).toBe('AssertionError: expected 1 to be 2; Error: network timeout');

    expect(
      formatPreviousFailureSummary(
        {
          retryErrors: [{ name: 'Error', message: 'a'.repeat(50) }],
        },
        30,
        '... [truncated]',
      ),
    ).toBe('Error: aaaaaaaa... [truncated]');

    expect(
      formatPreviousFailureSummary({ retryErrors: [] }, 200, '... [truncated]'),
    ).toBeUndefined();
  });
});
