import fs from 'node:fs/promises';
import path from 'node:path';
import { normalize } from 'pathe';
import stripAnsi from 'strip-ansi';
import type {
  Duration,
  GetSourcemap,
  GithubActionsReporterOptions,
  SerializedError,
  TestFileResult,
  TestResult,
  TestRunEndPayload,
} from '../types';
import { logger, prettyTime, TEST_DELIMITER } from '../utils';
import { formatStack } from '../utils/error';
import { walkErrorTree } from '../utils/errorTree';
import { detectPackageManagerAgent } from '../utils/packageInstaller';
import { isFlakyResult } from '../utils/testSummary';
import { formatInterruptedRun, formatStatusCounts } from './summary';
import {
  buildPackageManagerReproCommand,
  collectFailures,
  createUnknownFailure,
  escapeMarkdownTableCell,
  type FailureItem,
  formatBuildTime,
  getErrorType,
  getRetryErrorLabel,
  pushFencedBlock,
  pushHeading,
  truncateString,
} from './utils';
import { getFileSummary } from '../utils/testSummary';

export class GithubActionsReporter {
  readonly flushOutputStreams = true;

  private readonly onWritePath?: (path: string) => string;
  private readonly rootPath: string;
  private readonly stepSummaryPath?: string;
  private readonly enableAnnotations: boolean;
  private readonly enableSummary: boolean;
  private readonly summaryMaxCharsPerField: number;
  private readonly reportName?: string;

  constructor({
    options,
    rootPath,
    config,
  }: {
    rootPath: string;
    config?: {
      name?: string;
    };
    options: GithubActionsReporterOptions & {
      // `createReporters` never supplies this; only tests do. Optional is the truth.
      onWritePath?: (path: string) => string;
    };
  }) {
    this.onWritePath = options.onWritePath;
    this.rootPath = rootPath;
    this.stepSummaryPath = process.env.GITHUB_STEP_SUMMARY;
    this.enableAnnotations = options.annotations !== false;
    this.enableSummary = options.summary !== false;
    this.summaryMaxCharsPerField =
      typeof options.summary === 'object'
        ? Math.max(
            0,
            options.summary.maxCharsPerField ??
              STEP_SUMMARY_DEFAULT_MAX_CHARS_PER_FIELD,
          )
        : STEP_SUMMARY_DEFAULT_MAX_CHARS_PER_FIELD;
    this.reportName = config?.name;
  }

  private log(message: string): void {
    logger.log(`${message}\n`);
  }

  private async appendStepSummary(content: string): Promise<void> {
    if (!this.stepSummaryPath) {
      return;
    }

    try {
      await fs.mkdir(path.dirname(this.stepSummaryPath), { recursive: true });
      await fs.appendFile(this.stepSummaryPath, content, 'utf-8');
    } catch (error) {
      logger.stderr(
        `Failed to write GitHub step summary to ${this.stepSummaryPath}:`,
        error,
      );
    }
  }

  async onTestRunEnd({
    results,
    testResults,
    duration,
    getSourcemap,
    unhandledErrors,
    status,
    interruptedBy,
    summary,
  }: TestRunEndPayload): Promise<void> {
    const failures = collectFailures({
      results,
      testResults,
    });

    if (failures.length > 0 && this.enableAnnotations) {
      const { parseErrorStacktrace } = await import('../utils/error');

      const logs: string[] = [];

      for (const { test, errors } of failures) {
        const { testPath } = test;
        const nameStr = test.fullName;
        const shortPath = test.relativeTestPath;
        const title = `${shortPath} ${TEST_DELIMITER} ${nameStr}`;

        for (const error of errors) {
          let file = testPath;
          let line = 1;
          let column = 1;

          const message = Array.from(
            walkErrorTree(error),
            ({ error: item, indent, label }) =>
              item === error
                ? formatMessage(item)
                : `${indent}${label}${item.name || 'Error'}: ${formatMessage(item)}`,
          ).join('\n');
          const type = 'error';

          if (error.stack) {
            const stackFrames = await parseErrorStacktrace({
              stack: error.stack,
              fullStack: error.fullStack,
              getSourcemap,
            });
            if (stackFrames[0]) {
              file = stackFrames[0].file || test.testPath;
              line = stackFrames[0].lineNumber || 1;
              column = stackFrames[0].column || 1;
            }
          }

          logs.push(
            `::${type} file=${this.onWritePath?.(file) || file},line=${line},col=${column},title=${escapeProperty(title)}::${escapeData(message)}`,
          );
        }
      }

      this.log('::group::Error for GitHub Actions');

      for (const log of logs) {
        this.log(log);
      }

      this.log('::endgroup::');
    }

    if (this.enableSummary && this.stepSummaryPath) {
      await this.appendStepSummary(
        await renderStepSummary({
          results,
          testResults,
          duration,
          rootPath: this.rootPath,
          reportName: this.reportName,
          failures,
          getSourcemap,
          unhandledErrors,
          status,
          interruptedBy,
          summary,
          maxCharsPerField: this.summaryMaxCharsPerField,
        }),
      );
    }
  }
}

function formatMessage(error: SerializedError): string {
  return `${error.message}${error.diff ? `\n${error.diff}` : ''}`;
}

function escapeData(s: string): string {
  return s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

// GitHub only unescapes `%3A` and `%2C` in properties, not in the message
function escapeProperty(s: string): string {
  return escapeData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
}

// Test names are plain text, but GitHub renders the step summary as Markdown:
// it drops `<Button />` as an unknown HTML tag and turns `*`, `_`, `~`,
// backticks or `[x](y)` into formatting. It also drops a `#` that ends a
// heading, as the heading's closing sequence.
function escapeMarkdown(s: string): string {
  return s.replace(/[\\`*_[\]<&~#]/g, '\\$&');
}

// A code span ends at the first backtick run as long as its fence, so the
// fence has to be longer than any run in the text.
function inlineCode(s: string): string {
  const longestRun = Math.max(
    0,
    ...Array.from(s.matchAll(/`+/g), ([run]) => run.length),
  );
  if (longestRun === 0) {
    return `\`${s}\``;
  }
  const fence = '`'.repeat(longestRun + 1);
  return `${fence} ${s} ${fence}`;
}

const STEP_SUMMARY_MAX_FAILURES = 20;
const STEP_SUMMARY_MAX_FLAKY_TESTS = 20;
const STEP_SUMMARY_DEFAULT_MAX_CHARS_PER_FIELD = 400;
const STEP_SUMMARY_MAX_FLAKY_MESSAGE_LENGTH = 160;
const ROOT_PATH_PLACEHOLDER = '<ROOT>';
const DEFAULT_PROJECT_NAME = 'rstest';

export function getStepSummaryDisplayPath(
  rootPath: string,
  githubWorkspace: string | undefined = process.env.GITHUB_WORKSPACE,
): string {
  const normalizedRootPath = normalize(rootPath);
  if (!githubWorkspace) {
    return normalizedRootPath;
  }

  const normalizedWorkspacePath = normalize(githubWorkspace);
  const comparableRootPath =
    normalizeForWorkspaceComparison(normalizedRootPath);
  const comparableWorkspacePath = normalizeForWorkspaceComparison(
    normalizedWorkspacePath,
  );

  if (comparableRootPath === comparableWorkspacePath) {
    return ROOT_PATH_PLACEHOLDER;
  }

  const comparableWorkspacePrefix = comparableWorkspacePath.endsWith('/')
    ? comparableWorkspacePath
    : `${comparableWorkspacePath}/`;

  if (comparableRootPath.startsWith(comparableWorkspacePrefix)) {
    const workspacePrefixLength = normalizedWorkspacePath.endsWith('/')
      ? normalizedWorkspacePath.length
      : normalizedWorkspacePath.length + 1;
    return `${ROOT_PATH_PLACEHOLDER}/${normalizedRootPath.slice(workspacePrefixLength)}`;
  }

  return normalizedRootPath;
}

function normalizeForWorkspaceComparison(value: string): string {
  return /^[A-Za-z]:\//.test(value) ? value.toLowerCase() : value;
}

function getStepSummaryProjectLabel({
  reportName,
  results,
  testResults,
  failures,
}: {
  reportName?: string;
  results: TestFileResult[];
  testResults: TestResult[];
  failures: FailureItem[];
}): string | undefined {
  if (reportName && reportName !== DEFAULT_PROJECT_NAME) {
    return reportName;
  }

  const projectNames = new Set<string>();

  const collectProjectName = (project?: string) => {
    if (!project || project === DEFAULT_PROJECT_NAME) {
      return;
    }
    projectNames.add(project);
  };

  for (const result of results) {
    collectProjectName(result.project);
  }

  for (const testResult of testResults) {
    collectProjectName(testResult.project);
  }

  for (const failure of failures) {
    collectProjectName(failure.test.project);
  }

  if (projectNames.size === 1) {
    return projectNames.values().next().value;
  }

  return undefined;
}

async function renderStepSummary({
  results,
  testResults,
  duration,
  rootPath,
  reportName,
  failures,
  getSourcemap,
  unhandledErrors,
  maxCharsPerField,
  status,
  interruptedBy,
  summary,
}: {
  results: TestFileResult[];
  testResults: TestResult[];
  duration: Duration;
  rootPath: string;
  reportName?: string;
  failures: FailureItem[];
  getSourcemap: GetSourcemap;
  unhandledErrors: SerializedError[];
  maxCharsPerField: number;
  status: TestRunEndPayload['status'];
  interruptedBy?: NodeJS.Signals;
  summary: TestRunEndPayload['summary'];
}): Promise<string> {
  const { parseErrorStacktrace } = await import('../utils/error');
  const trim = (value: string) => truncateString(value, maxCharsPerField, '…');
  const packageManagerAgent = await detectPackageManagerAgent(rootPath);
  const displayPath = getStepSummaryDisplayPath(rootPath);
  const flakyTests = collectFlakyTests(testResults);
  const hasFlakyTests = summary.tests.flaky > 0;
  const isSuccess = status === 'passed';
  const reportIcon = interruptedBy
    ? '⏹️'
    : isSuccess
      ? hasFlakyTests
        ? '⚠️'
        : '✅'
      : '❌';
  const projectLabel = getStepSummaryProjectLabel({
    reportName,
    results,
    testResults,
    failures,
  });
  const reportTitle = projectLabel
    ? `Rstest Test Reporter (${projectLabel}) ${reportIcon}`
    : `Rstest Test Reporter ${reportIcon}`;

  const lines: string[] = [];
  lines.push(isSuccess && !hasFlakyTests ? '<details>' : '<details open>');
  lines.push(`<summary>${reportTitle}</summary>`);
  lines.push('');
  lines.push(`# ${reportTitle}`);
  lines.push(`> Under path: \`${displayPath || ROOT_PATH_PLACEHOLDER}\``);
  lines.push('');
  if (interruptedBy) {
    lines.push(formatInterruptedRun(interruptedBy), '');
  }
  if (!interruptedBy || results.length || summary.tests.total) {
    pushHeading(lines, 2, interruptedBy ? 'Partial results' : 'Summary');
    lines.push('| | Result |', '| :-- | :-- |');
    if (!interruptedBy || results.length) {
      lines.push(
        `| **Test Files** | ${escapeMarkdownTableCell(formatStatusCounts(getFileSummary(results), 'plain'))} |`,
      );
    }
    if (!interruptedBy || summary.tests.total) {
      lines.push(
        `| **Tests** | ${escapeMarkdownTableCell(formatStatusCounts(summary.tests, 'plain'))} |`,
      );
    }
    lines.push(
      interruptedBy
        ? `| **Elapsed** | ${prettyTime(duration.totalTime)} |`
        : `| **Duration** | ${prettyTime(duration.totalTime)} (build ${formatBuildTime(duration)}, tests ${prettyTime(duration.testTime)}) |`,
    );
    if (hasFlakyTests) {
      lines.push(
        `| **Flaky Tests** | ${formatFlakyTestCount(summary.tests.flaky)} |`,
      );
    }
    lines.push('');
  }

  if (flakyTests.length > 0) {
    pushHeading(lines, 2, 'Flaky Tests');

    if (flakyTests.length > STEP_SUMMARY_MAX_FLAKY_TESTS) {
      lines.push(
        `Showing first ${STEP_SUMMARY_MAX_FLAKY_TESTS} of ${flakyTests.length} flaky tests.`,
      );
      lines.push('');
    }

    for (const flakyTest of flakyTests.slice(0, STEP_SUMMARY_MAX_FLAKY_TESTS)) {
      const relativePath = flakyTest.relativeTestPath;
      const fullName = flakyTest.fullName;
      const title = fullName ? `${relativePath} > ${fullName}` : relativePath;
      lines.push(
        `- ${inlineCode(title)} (passed after retry x${flakyTest.retryCount})`,
      );

      const previousFailureSummary = getPreviousFailureSummary(flakyTest);
      if (previousFailureSummary) {
        lines.push(`  Previous failure: ${previousFailureSummary}`);
      }
    }

    lines.push('');
  }

  if (failures.length || unhandledErrors.length) {
    pushHeading(lines, 2, 'Failures');

    for (let index = 0; index < (unhandledErrors?.length ?? 0); index += 1) {
      const error = unhandledErrors?.[index];
      if (!error) continue;

      pushHeading(lines, 3, `❌ FAIL Unhandled Error ${index + 1}`);
      for (const { error: current, label } of walkErrorTree(error)) {
        lines.push(`**${label}${current.name || 'Error'}**:`);
        pushFencedBlock(lines, 'text', stripAnsi(trim(current.message)));

        if (current.stack) {
          pushFencedBlock(lines, '', stripAnsi(trim(current.stack)));
        }
      }
    }

    const displayedFailures = failures.slice(0, STEP_SUMMARY_MAX_FAILURES);

    if (failures.length > STEP_SUMMARY_MAX_FAILURES) {
      lines.push(
        `Showing first ${STEP_SUMMARY_MAX_FAILURES} of ${failures.length} failures.`,
      );
      lines.push('');
    }

    for (let index = 0; index < displayedFailures.length; index += 1) {
      const failure = displayedFailures[index];
      if (!failure) continue;

      const { test, errors } = failure;
      const relativePath = test.relativeTestPath;
      const fullName = test.fullName;
      const title = fullName ? `${relativePath} > ${fullName}` : relativePath;
      const retrySuffix = test.retryCount ? ` (retry x${test.retryCount})` : '';
      pushHeading(lines, 3, `❌ FAIL ${escapeMarkdown(title)}${retrySuffix}`);

      const reportedErrors: SerializedError[] = errors.length
        ? errors
        : [createUnknownFailure()];
      for (const error of reportedErrors) {
        const retryLabel = getRetryErrorLabel(error);
        for (const { error: current, label } of walkErrorTree(
          error,
          retryLabel ? `${retryLabel} - ` : '',
        )) {
          lines.push(`**${label}${getErrorType(current)}**:`);
          pushFencedBlock(lines, 'text', stripAnsi(trim(current.message)));

          if (current.diff) {
            pushFencedBlock(lines, 'diff', stripAnsi(trim(current.diff)));
          }

          if (current.stack) {
            const stackFrames = await parseErrorStacktrace({
              stack: current.stack,
              fullStack: current.fullStack,
              getSourcemap,
            });
            if (stackFrames.length > 0) {
              const stackLines = stackFrames.map((frame) =>
                stripAnsi(formatStack(frame, rootPath)),
              );
              pushFencedBlock(lines, '', stackLines.join('\n'));
            }
          }
        }
      }

      lines.push('<details>');
      lines.push(
        '<summary>Repro command (or via your package manager)</summary>',
      );
      lines.push('');
      pushFencedBlock(
        lines,
        'bash',
        buildPackageManagerReproCommand(
          relativePath,
          fullName,
          packageManagerAgent,
        ),
      );
      lines.push('</details>');
      lines.push('');
    }
  }

  lines.push('</details>');
  lines.push('');

  return `${lines.join('\n')}\n`;
}

function collectFlakyTests(testResults: TestResult[]): TestResult[] {
  return testResults.filter(isFlakyResult);
}

function getPreviousFailureSummary(testResult: TestResult): string | undefined {
  const parts = (testResult.retryErrors || testResult.errors || [])
    .map((error) => {
      const message = stripAnsi(error.message).replace(/\s+/g, ' ').trim();
      if (!message) {
        return undefined;
      }

      return `${getErrorType(error)}: ${message}`;
    })
    .filter((part, index, items): part is string => {
      return Boolean(part) && items.indexOf(part) === index;
    });

  if (parts.length === 0) {
    return undefined;
  }

  const summary = parts.join('; ');
  if (summary.length <= STEP_SUMMARY_MAX_FLAKY_MESSAGE_LENGTH) {
    return summary;
  }

  return `${summary.slice(0, STEP_SUMMARY_MAX_FLAKY_MESSAGE_LENGTH - 1)}…`;
}

function formatFlakyTestCount(count: number): string {
  return count === 1 ? '1 passed after retry' : `${count} passed after retry`;
}
