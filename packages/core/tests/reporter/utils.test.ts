import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'pathe';
import { describe, expect, it, onTestFinished, rs } from '@rstest/core';
import { stripVTControlCharacters } from 'node:util';
import {
  buildPackageManagerReproCommand,
  computeSummary,
  formatAttachmentLabel,
  formatInlineCode,
  formatPreviousFailureSummary,
  getWorkerReporterOptions,
  logCase,
  pushFencedBlock,
  resolveReproFlags,
  toReportAttachments,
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

describe('resolveReproFlags', () => {
  it('returns empty flags when no config file was loaded or when the default config is auto-discovered', () => {
    expect(resolveReproFlags({ cwd: '/repo' })).toEqual({});
    expect(
      resolveReproFlags({
        cwd: '/repo',
        configFilePath: '/repo/rstest.config.ts',
      }),
    ).toEqual({});
  });

  it('returns a relative configPath for non-default, nested, or parent configs', () => {
    expect(
      resolveReproFlags({
        cwd: '/repo',
        configFilePath: '/repo/rstest.e2e.config.mts',
      }),
    ).toEqual({ configPath: 'rstest.e2e.config.mts' });
    expect(
      resolveReproFlags({
        cwd: '/repo',
        configFilePath: '/repo/configs/rstest.config.ts',
      }),
    ).toEqual({ configPath: 'configs/rstest.config.ts' });
    expect(
      resolveReproFlags({
        cwd: '/repo/packages/web',
        configFilePath: '/repo/rstest.base.config.ts',
      }),
    ).toEqual({ configPath: '../../rstest.base.config.ts' });
  });

  it('resolves --root against cwd and --config against cliRoot when --root is passed', () => {
    expect(
      resolveReproFlags({
        cwd: '/repo',
        cliRoot: '/repo/packages/web',
        configFilePath: '/repo/packages/web/custom.config.mjs',
      }),
    ).toEqual({
      root: 'packages/web',
      configPath: 'custom.config.mjs',
    });
    expect(
      resolveReproFlags({
        cwd: '/repo',
        cliRoot: '/repo/packages/web',
        configFilePath: '/repo/packages/web/rstest.config.ts',
      }),
    ).toEqual({
      root: 'packages/web',
    });
    expect(
      resolveReproFlags({
        cwd: '/repo',
        cliRoot: '/repo',
        configFilePath: '/repo/custom.config.mjs',
      }),
    ).toEqual({
      root: '.',
      configPath: 'custom.config.mjs',
    });
    expect(
      resolveReproFlags({
        cwd: '/repo',
        cliRoot: '.',
        configFilePath: '/repo/rstest.config.ts',
      }),
    ).toEqual({
      root: '.',
    });
  });

  it('prefixes leading-dash relative paths with ./ so CLI option parsing keeps them as values', () => {
    expect(
      resolveReproFlags({
        cwd: '/repo',
        configFilePath: '/repo/-ci.mjs',
      }),
    ).toEqual({ configPath: './-ci.mjs' });
    expect(
      resolveReproFlags({
        cwd: '/repo',
        cliRoot: '/repo/-web',
        configFilePath: '/repo/-web/-ci.mjs',
      }),
    ).toEqual({ root: './-web', configPath: './-ci.mjs' });
  });

  it('keeps --config when an earlier default extension would shadow the selected default config', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rstest-repro-config-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));

    const mtsConfig = join(dir, 'rstest.config.mts');
    const tsConfig = join(dir, 'rstest.config.ts');
    writeFileSync(mtsConfig, 'export default {};');
    writeFileSync(tsConfig, 'export default {};');

    expect(resolveReproFlags({ cwd: dir, configFilePath: mtsConfig })).toEqual(
      {},
    );
    expect(resolveReproFlags({ cwd: dir, configFilePath: tsConfig })).toEqual({
      configPath: 'rstest.config.ts',
    });
  });

  it('omits cross-drive absolute paths', () => {
    expect(
      resolveReproFlags({
        cwd: 'D:/repo',
        configFilePath: 'C:/temp/rstest.config.ts',
      }),
    ).toEqual({});
    expect(
      resolveReproFlags({
        cwd: 'D:/repo',
        cliRoot: 'C:/other/web',
        configFilePath: 'C:/other/web/custom.config.mjs',
      }),
    ).toEqual({});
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

  it('includes --root and --config when provided across package managers', () => {
    expect(
      buildPackageManagerReproCommand('tests/foo.test.js', 'sample', 'pnpm', {
        root: 'packages/web',
        configPath: 'custom.config.mjs',
      }),
    ).toBe(
      "pnpm exec rstest 'tests/foo.test.js' --root 'packages/web' --config 'custom.config.mjs' --testNamePattern sample",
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

  it('escapes line breaks in the test name pattern to keep repro single-line', () => {
    const fullName = 'suite > line 1\r\nline 2\nline 3';
    const command = buildPackageManagerReproCommand(
      'src/index.test.ts',
      fullName,
      'pnpm',
    );
    expect(command).not.toMatch(/[\r\n]/);
    expect(command).toBe(
      "pnpm exec rstest 'src/index.test.ts' --testNamePattern 'suite > line 1\\r\\nline 2\\nline 3'",
    );
    const [, pattern = ''] = /--testNamePattern '([^']+)'/.exec(command) ?? [];
    expect(new RegExp(pattern).test(fullName)).toBe(true);
    expect(new RegExp(pattern).test('suite > line 1 line 2 line 3')).toBe(
      false,
    );
  });
});

describe('formatInlineCode', () => {
  it.each([
    [
      "pnpm exec rstest 'a.ts' --testNamePattern 'foo\\(bar\\)'",
      "`pnpm exec rstest 'a.ts' --testNamePattern 'foo\\(bar\\)'`",
    ],
    ['returns `undefined`', '`` returns `undefined` ``'],
    ['uses ``double`` ticks', '``` uses ``double`` ticks ```'],
    [' bounded ', '`  bounded  `'],
    [' leading', '` leading`'],
    [' ', '` `'],
  ])('wraps %j as a CommonMark code span', (input, expected) => {
    expect(formatInlineCode(input)).toBe(expected);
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
  it('skips file-ready and suite notifications when no reporter subscribes to them', () => {
    expect(getWorkerReporterOptions([])).toEqual({
      skipFileReady: true,
      skipSuiteEvents: true,
    });
    expect(
      getWorkerReporterOptions([
        { onTestFileStart() {}, onTestCaseResult() {}, onTestRunEnd() {} },
      ]),
    ).toEqual({
      skipFileReady: true,
      skipSuiteEvents: true,
    });
  });

  it('keeps file and suite subscriptions independent across plain objects and class reporters', () => {
    class FileReadyReporter {
      onTestFileReady() {}
    }
    class SuiteStartReporter {
      onTestSuiteStart() {}
    }

    const file = { onTestFileReady() {} };
    const suiteResult = { onTestSuiteResult() {} };
    const classFile = new FileReadyReporter();
    const classSuiteStart = new SuiteStartReporter();

    expect(getWorkerReporterOptions([file])).toEqual({
      skipFileReady: false,
      skipSuiteEvents: true,
    });
    expect(getWorkerReporterOptions([classFile])).toEqual({
      skipFileReady: false,
      skipSuiteEvents: true,
    });
    expect(getWorkerReporterOptions([suiteResult])).toEqual({
      skipFileReady: true,
      skipSuiteEvents: false,
    });
    expect(getWorkerReporterOptions([classSuiteStart])).toEqual({
      skipFileReady: true,
      skipSuiteEvents: false,
    });
    expect(getWorkerReporterOptions([file, suiteResult])).toEqual({
      skipFileReady: false,
      skipSuiteEvents: false,
    });
    expect(getWorkerReporterOptions([classFile, classSuiteStart])).toEqual({
      skipFileReady: false,
      skipSuiteEvents: false,
    });
  });

  it('ignores undefined hook properties on custom reporters', () => {
    expect(
      getWorkerReporterOptions([
        {
          onTestFileReady: undefined,
          onTestSuiteStart: undefined,
          onTestSuiteResult: undefined,
        },
      ]),
    ).toEqual({
      skipFileReady: true,
      skipSuiteEvents: true,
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

describe('attachments helpers', () => {
  it('formats attachment labels with retry suffixes only for retryCount > 0', () => {
    expect(formatAttachmentLabel({ name: 'screenshot' })).toBe('screenshot');
    expect(formatAttachmentLabel({ name: 'screenshot', retryCount: 0 })).toBe(
      'screenshot',
    );
    expect(formatAttachmentLabel({ name: 'screenshot', retryCount: 1 })).toBe(
      'screenshot (Retry x1)',
    );
  });

  it('normalizes report attachments to repo-relative paths and omits empty arrays', () => {
    expect(toReportAttachments(undefined)).toBeUndefined();
    expect(toReportAttachments([])).toBeUndefined();
    expect(
      toReportAttachments([
        {
          name: 'screenshot',
          path: '/repo/.rstest/screenshots/fail.png',
          relativePath: '.rstest/screenshots/fail.png',
          contentType: 'image/png',
          retryCount: 1,
        },
      ]),
    ).toEqual([
      {
        name: 'screenshot',
        path: '.rstest/screenshots/fail.png',
        contentType: 'image/png',
        retryCount: 1,
      },
    ]);
  });

  it('prints attachment paths in logCase for cases with attachments', () => {
    const logs: string[] = [];
    rs.spyOn(console, 'log').mockImplementation((...args) => {
      logs.push(stripVTControlCharacters(args.join(' ')));
    });
    onTestFinished(() => {
      rs.resetAllMocks();
    });

    logCase(
      {
        ...test('passed', 'flaky'),
        retryCount: 2,
        attachments: [
          {
            name: 'screenshot',
            path: '/root/.rstest/screenshots/first.png',
            relativePath: '.rstest/screenshots/first.png',
            contentType: 'image/png',
            retryCount: 0,
          },
          {
            name: 'screenshot',
            path: '/root/.rstest/screenshots/second.png',
            relativePath: '.rstest/screenshots/second.png',
            contentType: 'image/png',
            retryCount: 1,
          },
        ],
      },
      { slowTestThreshold: 300, hideSkippedTests: false },
    );

    expect(logs).toContain(
      '    Attachment [screenshot]: .rstest/screenshots/first.png',
    );
    expect(logs).toContain(
      '    Attachment [screenshot (Retry x1)]: .rstest/screenshots/second.png',
    );
  });
});
