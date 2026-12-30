import { existsSync } from 'node:fs';
import type { Agent } from 'package-manager-detector';
import { resolveCommand } from 'package-manager-detector/commands';
import { isAbsolute, relative, resolve } from 'pathe';
import { parse as stackTraceParse } from 'stacktrace-parser';
import stripAnsi from 'strip-ansi';
import type {
  Duration,
  RawTestAttachment,
  Reporter,
  SerializedError,
  TestAttachment,
  TestFileResult,
  TestFileSummary,
  TestResult,
  TestResultStatus,
  TestRunSummary,
  UserConsoleLog,
} from '../types';
import {
  color,
  DEFAULT_CONFIG_EXTENSIONS,
  DEFAULT_CONFIG_NAME,
  escapeRegExp,
  formatErrorText,
  logger,
  prettyTestPath,
  prettyTime,
} from '../utils';
import { walkErrorTree } from '../utils/errorTree';

export const computeSummary = (
  results: readonly TestFileResult[],
): TestRunSummary => {
  const summary: TestRunSummary = {
    tests: {
      total: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      todo: 0,
      flaky: 0,
    },
    files: { total: results.length, failed: 0 },
  };

  const counters = Object.keys(summary.tests) as (keyof TestFileSummary)[];
  for (const file of results) {
    if (file.status === 'failed') {
      summary.files.failed++;
    }
    for (const counter of counters) {
      summary.tests[counter] += file.summary[counter];
    }
  }
  return summary;
};

export type ReportCounts = {
  [
    K in keyof TestRunSummary['files'] as K extends 'total'
      ? 'testFiles'
      : `${K}Files`
  ]: TestRunSummary['files'][K];
} & {
  [
    K in keyof TestFileSummary as K extends 'total' ? 'tests' : `${K}Tests`
  ]: TestFileSummary[K];
};

export const toReportCounts = (summary: TestRunSummary): ReportCounts => ({
  testFiles: summary.files.total,
  failedFiles: summary.files.failed,
  tests: summary.tests.total,
  failedTests: summary.tests.failed,
  passedTests: summary.tests.passed,
  skippedTests: summary.tests.skipped,
  todoTests: summary.tests.todo,
  flakyTests: summary.tests.flaky,
});

export const formatBuildTime = ({
  buildTime,
  prebundleTime,
}: Duration): string => {
  const detail = Object.entries(prebundleTime ?? {}).map(
    ([name, elapsed]) => `${name} prebundle ${prettyTime(elapsed)}`,
  );
  return detail.length
    ? `${prettyTime(buildTime)} including ${detail.join(', ')}`
    : prettyTime(buildTime);
};

type ReportDuration = {
  total: number;
  build: number;
  prebundle?: Record<string, number>;
  tests: number;
};

export const toReportDuration = (duration: Duration): ReportDuration => ({
  total: duration.totalTime,
  build: duration.buildTime,
  ...(duration.prebundleTime && { prebundle: duration.prebundleTime }),
  tests: duration.testTime,
});

/**
 * Keys reporter-internal per-file state (buffered console logs). A test path
 * alone is ambiguous once several projects run the same file, and the emitter
 * is only recoverable from the payload's `project`. Deliberately not
 * `blobFileKey`: that one is a persisted wire format whose encoding cannot
 * change without a blob version bump, while this key is process-local and free
 * to stay cheap.
 */
export const reporterFileKey = (project: string, testPath: string): string =>
  `${project}\u0000${testPath}`;

// Only built-ins and the API result collector have fixed hooks. A custom
// reporter can register more hooks after a worker has started.
const internalReporters = new WeakSet<Reporter>();

export function markInternalReporter(reporter: Reporter): void {
  internalReporters.add(reporter);
}

export function getWorkerReporterOptions(reporters: readonly Reporter[]): {
  skipFileReady: boolean;
  skipSuiteEvents: boolean;
} {
  let skipFileReady = true;
  let skipSuiteEvents = true;
  for (const reporter of reporters) {
    if (!internalReporters.has(reporter)) {
      return { skipFileReady: false, skipSuiteEvents: false };
    }
    if ('onTestFileReady' in reporter) {
      skipFileReady = false;
    }
    if ('onTestSuiteStart' in reporter || 'onTestSuiteResult' in reporter) {
      skipSuiteEvents = false;
    }
  }
  return { skipFileReady, skipSuiteEvents };
}

const reportersSkippingCoveragePayload = new WeakSet<Reporter>();

export const markReporterSkipsCoveragePayload = <T extends Reporter>(
  reporter: T,
): T => {
  reportersSkippingCoveragePayload.add(reporter);
  return reporter;
};

export const needsCoveragePayload = (reporters: readonly Reporter[]): boolean =>
  reporters.some(
    (reporter) =>
      Boolean(reporter.onTestRunEnd) &&
      !reportersSkippingCoveragePayload.has(reporter),
  );

const reportersSkippingStreamFlush = new WeakSet<Reporter>();

export const markReporterSkipsStreamFlush = <T extends Reporter>(
  reporter: T,
): T => {
  reportersSkippingStreamFlush.add(reporter);
  return reporter;
};

export const shouldFlushOutputStreams = (reporter: Reporter): boolean =>
  !reportersSkippingStreamFlush.has(reporter);

type FileIdentity = { project: string; testPath: string };

export class PerFileEventBuffer<T> {
  private files = new Map<
    string,
    { file: FileIdentity; events: { seq: number; event: T }[] }
  >();
  private sequence = 0;

  reset(file: FileIdentity): void {
    this.files.delete(reporterFileKey(file.project, file.testPath));
  }

  push(event: T, file: FileIdentity): void {
    const key = reporterFileKey(file.project, file.testPath);
    let entry = this.files.get(key);
    if (!entry) {
      entry = { file, events: [] };
      this.files.set(key, entry);
    }
    entry.events.push({ seq: this.sequence++, event });
  }

  get(file?: FileIdentity): T[] {
    const events = file
      ? (this.files.get(reporterFileKey(file.project, file.testPath))?.events ??
        [])
      : Array.from(this.files.values())
          .flatMap(({ events }) => events)
          .sort((a, b) => a.seq - b.seq);
    return events.map(({ event }) => event);
  }

  entries(): Array<[FileIdentity, T[]]> {
    return Array.from(this.files.values(), ({ file, events }) => [
      file,
      events.map(({ event }) => event),
    ]);
  }

  prune(files: FileIdentity[]): void {
    if (this.files.size === 0) return;
    const keys = new Set(
      files.map((file) => reporterFileKey(file.project, file.testPath)),
    );
    for (const key of this.files.keys()) {
      if (!keys.has(key)) this.files.delete(key);
    }
  }
}

export const truncateString = (
  value: string,
  maxChars: number,
  suffix: string,
): string => {
  if (maxChars <= 0) return '';
  if (value.length <= maxChars) return value;
  if (maxChars <= suffix.length) return suffix.slice(0, maxChars);
  return `${value.slice(0, maxChars - suffix.length)}${suffix}`;
};

const statusStr: Record<TestResultStatus, string> = {
  failed: '✗',
  passed: '✓',
  todo: '-',
  skipped: '-',
};

export type FailureItem = {
  test: TestResult;
  errors: NonNullable<TestResult['errors']>;
};

export const createUnknownFailure = (): SerializedError => ({
  message: 'Unknown error',
});

const statusColor = {
  failed: 'red',
  passed: 'green',
  todo: 'gray',
  skipped: 'gray',
} as const satisfies Record<TestResultStatus, keyof typeof color>;

const statusIcon = (status: TestResultStatus): string =>
  color[statusColor[status]](statusStr[status]);

export const logCase = (
  result: TestResult,
  options: {
    slowTestThreshold: number;
    hideSkippedTests: boolean;
  },
): void => {
  const isSlowCase = (result.duration || 0) > options.slowTestThreshold;

  if (options.hideSkippedTests && result.status === 'skipped') {
    return;
  }

  const icon =
    isSlowCase && result.status === 'passed'
      ? color.yellow(statusStr[result.status])
      : statusIcon(result.status);
  const nameStr = result.fullName;
  const duration =
    typeof result.duration !== 'undefined'
      ? ` (${prettyTime(result.duration)})`
      : '';
  const retry = result.retryCount
    ? color.yellow(` (retry x${result.retryCount})`)
    : '';
  const heap = result.heap
    ? ` ${color.magenta(formatHeapUsed(result.heap))}`
    : '';

  logger.log(`  ${icon} ${nameStr}${color.gray(duration)}${retry}${heap}`);

  const errors =
    result.status === 'passed' ? result.retryErrors : result.errors;
  const prefix = result.status === 'passed' ? 'Previous failure: ' : '';
  for (const error of errors ?? []) {
    const message = error.message || (error.errors ? 'AggregateError' : '');
    logger.log(color.red(formatErrorText(`    ${prefix}${message}`)));
    for (const member of error.errors ?? []) {
      for (const { error: nested, indent, label } of walkErrorTree(member)) {
        logger.log(
          color.red(
            formatErrorText(
              `      ${indent}${label}${nested.name || 'Error'}: ${nested.message}`,
            ),
          ),
        );
      }
    }
  }

  for (const attachment of result.attachments ?? []) {
    logger.log(
      color.gray(
        `    Attachment [${formatAttachmentLabel(attachment)}]: ${attachment.relativePath}`,
      ),
    );
  }
};

export const getErrorType = (
  error: Pick<SerializedError, 'name' | 'message'>,
): string => {
  const rawName = error.name || 'Error';

  if (rawName.includes('AssertionError')) {
    return 'AssertionError';
  }

  if (/\bSnapshot\b.*\bmismatched\b/i.test(error.message)) {
    return 'SnapshotMismatchError';
  }

  return rawName;
};

export const getRetryErrorLabel = (
  error: Pick<SerializedError, 'retryCount'>,
): string | undefined => {
  if (!error.retryCount) {
    return undefined;
  }

  return `Retry x${error.retryCount}`;
};

export const formatAttachmentLabel = (
  attachment: Pick<RawTestAttachment, 'name' | 'retryCount'>,
): string => {
  const retryLabel = getRetryErrorLabel(attachment);
  return retryLabel ? `${attachment.name} (${retryLabel})` : attachment.name;
};

export type ReportAttachment = RawTestAttachment;

export const toReportAttachments = (
  attachments?: TestAttachment[],
): ReportAttachment[] | undefined =>
  attachments?.length
    ? attachments.map(({ relativePath, ...attachment }) => ({
        ...attachment,
        path: relativePath,
      }))
    : undefined;

export const formatPreviousFailureSummary = (
  testResult: Pick<TestResult, 'retryErrors' | 'errors'>,
  maxChars: number,
  suffix: string,
): string | undefined => {
  const seen = new Set<string>();
  for (const error of testResult.retryErrors || testResult.errors || []) {
    const message = stripAnsi(error.message).replace(/\s+/g, ' ').trim();
    if (message) {
      seen.add(`${getErrorType(error)}: ${message}`);
    }
  }

  if (seen.size === 0) {
    return undefined;
  }

  return truncateString(Array.from(seen).join('; '), maxChars, suffix);
};

export const collectFailures = ({
  results,
  testResults,
}: {
  results: TestFileResult[];
  testResults: TestResult[];
}): FailureItem[] => {
  const failures: FailureItem[] = [];

  for (const result of results) {
    if (result.status === 'failed' && result.errors?.length) {
      failures.push({
        test: result,
        errors: result.errors,
      });
    }
  }

  for (const result of testResults) {
    if (result.status === 'failed') {
      failures.push({
        test: result,
        errors: result.errors || [],
      });
    }
  }

  return failures;
};

const quoteShellArg = (value: string, alwaysQuote = false): string => {
  if (value.length === 0) return "''";
  if (alwaysQuote || /[^A-Za-z0-9_\-./]/.test(value)) {
    return `'${value.replace(/'/g, "'\\''")}'`;
  }
  return value;
};

export type ReproFlags = {
  root?: string;
  configPath?: string;
};

const toCliRelativePath = (
  baseDir: string,
  targetPath: string,
): string | undefined => {
  const relativePath = relative(baseDir, targetPath);
  if (!relativePath || isAbsolute(relativePath)) {
    return undefined;
  }
  // `cac` parses bare leading `-` values (e.g. `-ci.mjs`) as CLI flags.
  return relativePath.startsWith('-') ? `./${relativePath}` : relativePath;
};

export const resolveReproFlags = ({
  cwd,
  cliRoot,
  configFilePath,
}: {
  cwd: string;
  cliRoot?: string;
  configFilePath?: string;
}): ReproFlags => {
  const isWin32 = process.platform === 'win32';
  const normalizeForMatch = (p: string) => (isWin32 ? p.toLowerCase() : p);

  const resolvedCwd = resolve(cwd);
  const resolvedCliRoot = cliRoot ? resolve(cwd, cliRoot) : undefined;

  let root: string | undefined;
  let configBaseDir = resolvedCwd;

  if (resolvedCliRoot !== undefined) {
    // Preserve explicit `--root .` so it still overrides any `root` declared
    // inside the loaded config file.
    root =
      normalizeForMatch(resolvedCliRoot) === normalizeForMatch(resolvedCwd)
        ? '.'
        : toCliRelativePath(resolvedCwd, resolvedCliRoot);
    if (!root) {
      // Cross-drive `--root` cannot be expressed portably; omit `--config` too
      // so the two flags never point at mismatched base directories.
      return {};
    }
    configBaseDir = resolvedCliRoot;
  }

  if (!configFilePath) {
    return root ? { root } : {};
  }

  const resolvedConfig = resolve(configBaseDir, configFilePath);
  const target = normalizeForMatch(resolvedConfig);

  for (const ext of DEFAULT_CONFIG_EXTENSIONS) {
    const candidate = resolve(configBaseDir, `${DEFAULT_CONFIG_NAME}${ext}`);
    if (normalizeForMatch(candidate) === target) {
      return root ? { root } : {};
    }
    if (existsSync(candidate)) {
      // An earlier default config in discovery order would shadow `configFilePath`.
      break;
    }
  }

  const configPath = toCliRelativePath(configBaseDir, resolvedConfig);
  return {
    ...(root && { root }),
    ...(configPath && { configPath }),
  };
};

export const buildPackageManagerReproCommand = (
  relativePath: string,
  fullName: string,
  agent: Agent,
  {
    includeTestName = true,
    root,
    configPath,
  }: ReproFlags & {
    includeTestName?: boolean;
  } = {},
): string => {
  const rstestArgs = [relativePath];

  if (root) {
    rstestArgs.push('--root', root);
  }

  if (configPath) {
    rstestArgs.push('--config', configPath);
  }

  if (includeTestName && fullName) {
    // `--testNamePattern` is a RegExp, so escape the name to match it literally
    // and escape line breaks so single-line Markdown/shell output stays intact.
    rstestArgs.push(
      '--testNamePattern',
      escapeRegExp(fullName).replace(/\r/g, '\\r').replace(/\n/g, '\\n'),
    );
  }

  const args = ['rstest', ...rstestArgs];
  const resolved = resolveCommand(agent, 'execute-local', args) ?? {
    command: 'npx',
    args,
  };

  // Package managers like yarn v1 insert `--` between `rstest` and the rest of
  // `args`, so locate the trailing rstest arguments from the end.
  const tailStart = resolved.args.length - rstestArgs.length;
  const formattedArgs = resolved.args
    .map((arg, index) => {
      const tailIndex = index - tailStart;
      const prevArg = tailIndex > 0 ? rstestArgs[tailIndex - 1] : undefined;
      const alwaysQuote =
        tailIndex === 0 || prevArg === '--root' || prevArg === '--config';
      return quoteShellArg(arg, alwaysQuote);
    })
    .join(' ');

  return formattedArgs.length
    ? `${resolved.command} ${formattedArgs}`
    : resolved.command;
};

export const escapeMarkdownTableCell = (value: string): string => {
  return value.replaceAll('|', '\\|');
};

// A code span ends at the first backtick run as long as its fence, so the
// fence has to be longer than any run in the text. CommonMark strips one
// leading and trailing space when both are present (unless all spaces), so pad
// multi-backtick spans and values bounded by spaces.
export const formatInlineCode = (value: string): string => {
  let longestRun = 0;
  for (const match of value.matchAll(/`+/g)) {
    longestRun = Math.max(longestRun, match[0].length);
  }
  const fence = '`'.repeat(longestRun + 1);
  if (
    longestRun > 0 ||
    (value.startsWith(' ') && value.endsWith(' ') && /[^ ]/.test(value))
  ) {
    return `${fence} ${value} ${fence}`;
  }
  return `${fence}${value}${fence}`;
};

const formatHeapUsed = (heap: number) => {
  return `${Math.floor(heap / 1024 / 1024)} MB heap used`;
};

export const logFileTitle = (
  test: TestFileResult,
  relativePath: string,
  alwaysShowTime = false,
  showProjectName = false,
): void => {
  let title = ` ${color.bold(statusIcon(test.status))}`;

  if (showProjectName && test.project) {
    title += ` ${color[statusColor[test.status]](`[${test.project}]`)}`;
  }

  title += ` ${prettyTestPath(relativePath)}`;

  const formatDuration = (duration: number) => {
    return color.green(prettyTime(duration));
  };

  title += ` ${color.gray(`(${test.results.length})`)}`;

  if (alwaysShowTime) {
    title += ` ${formatDuration(test.duration!)}`;
  }

  if (test.heap) {
    title += ` ${color.magenta(formatHeapUsed(test.heap))}`;
  }

  logger.log(title);
};

export const logUserConsoleLog = (
  rootPath: string,
  log: UserConsoleLog,
): void => {
  const titles = [];
  const testPath = log.relativeTestPath;
  const taskName = [
    ...(log.taskParentNames || []),
    ...(log.taskName ? [log.taskName] : []),
  ]
    .filter(Boolean)
    .join(' > ');

  if (taskName) {
    titles.push(testPath ? `${testPath} > ${taskName}` : taskName);
  }

  if (log.trace) {
    const [frame] = stackTraceParse(log.trace);
    const filePath = relative(rootPath, frame?.file || '');

    if (filePath && filePath !== testPath) {
      titles.push(testPath);
    }
    if (filePath && frame?.lineNumber != null && frame.column != null) {
      titles.push(`${filePath}:${frame.lineNumber}:${frame.column}`);
    }
  }

  if (titles.length === 0) {
    titles.push(testPath);
  }

  const logOutput = log.type === 'stdout' ? logger.log : logger.stderr;

  logOutput('');
  logOutput(
    `${log.name}${color.gray(color.dim(` | ${titles.join(color.gray(color.dim(' | ')))}`))}`,
  );
  logOutput(log.content);
  logOutput('');
};

export const ensureSingleBlankLine = (lines: string[]): void => {
  if (lines.length === 0) return;
  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  lines.push('');
};

export const pushHeading = (
  lines: string[],
  level: 1 | 2 | 3,
  text: string,
): void => {
  ensureSingleBlankLine(lines);
  lines.push(`${'#'.repeat(level)} ${text}`);
  lines.push('');
};

export const pushFencedBlock = (
  lines: string[],
  lang: string,
  content: string,
): void => {
  // A log or diff can contain Markdown fences, including an unclosed one.
  let fenceLength = 3;
  for (const match of content.matchAll(/`{3,}/g)) {
    fenceLength = Math.max(fenceLength, match[0].length + 1);
  }
  const fence = '`'.repeat(fenceLength);
  ensureSingleBlankLine(lines);
  lines.push(`${fence}${lang}`);
  lines.push(content);
  lines.push(fence);
  lines.push('');
};

export const stringifyJson = (value: unknown): string => {
  return JSON.stringify(value, null, 2);
};
