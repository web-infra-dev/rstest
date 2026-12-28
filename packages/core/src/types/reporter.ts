import type {
  SourceMapInput as UpstreamSourceMapInput,
  TraceMap,
} from '@jridgewell/trace-mapping';
import type { SnapshotSummary } from '@vitest/snapshot';
import type { Options as WindowRendererOptionsOptions } from '../reporter/windowedRenderer';
import type { CoverageMapData } from './coverage';
import type { NormalizedConfig } from './config';
import type { SelectedTestFile } from './executor';
import type {
  SerializedError,
  TestCaseInfo,
  TestFileInfo,
  TestFileResult,
  TestFileSummary,
  TestResult,
  TestSuiteInfo,
  UserConsoleLog,
} from './testSuite';
import type { MaybePromise } from './utils';

export type Duration = {
  totalTime: number;
  buildTime: number;
  /** Prebundle duration in milliseconds by environment package, included in buildTime. */
  prebundleTime?: Record<string, number>;
  testTime: number;
};

export type { SnapshotSummary };

export type TestRunStatus = 'passed' | 'failed' | 'error';

export interface TestRunStartPayload {
  /** Files selected for this run, or this watch cycle, before execution. */
  files: (SelectedTestFile & Pick<TestFileInfo, 'testId'>)[];
}

export interface TestRunSummary {
  tests: TestFileSummary;
  files: { total: number; failed: number };
}

/** The onTestRunEnd payload. In watch mode results is the session snapshot; rerunTestPaths lists the files this cycle ran. */
export interface TestRunEndPayload {
  status: TestRunStatus;
  /** Signal that interrupted a CLI run before its results were finalized. */
  interruptedBy?: NodeJS.Signals;
  /** Whether a programmatic watch cycle was cancelled via `watcher.cancel()`. */
  cancelled?: boolean;
  results: TestFileResult[];
  testResults: TestResult[];
  summary: TestRunSummary;
  duration: Duration;
  /** Best-effort: semantics may change independently of the stable reporter contract. */
  snapshotSummary: SnapshotSummary;
  unhandledErrors: SerializedError[];
  /** Best-effort: semantics may change independently of the stable reporter contract. */
  coverage?: CoverageMapData;
  /** Watch only: the files this cycle executed. Absent on one-shot runs. */
  rerunTestPaths?: string[];
  /** Best-effort: semantics may change independently of the stable reporter contract. */
  getSourcemap: GetSourcemap;
}

// Deliberately omit the nominal TraceMap class: its private fields trigger
// TS4094 in consumer declaration emit, and the internal browser entry still
// bundles its own Reporter declarations separately from the main entry.
export type SourceMapInput = Exclude<UpstreamSourceMapInput, TraceMap>;

export type GetSourcemap = (
  sourcePath: string,
) => Promise<SourceMapInput | null>;

export type BuiltInReporterNames = keyof BuiltinReporterOptions;

export interface ReporterContext {
  rootPath: string;
  config: NormalizedConfig;
}

export type DefaultReporterOptions = {
  /**
   * prints out summary of all tests
   * @default true
   */
  summary?: boolean;
  /**
   * logger which write messages to
   * @default process.stdout/process.stderr
   */
  logger?: WindowRendererOptionsOptions['logger'];

  /**
   * prints out project name in test file title
   * show project name by default when running multiple projects
   */
  showProjectName?: boolean;
};

export type DotReporterOptions = Pick<
  DefaultReporterOptions,
  'logger' | 'summary'
>;

export type VerboseReporterOptions = Omit<DefaultReporterOptions, 'summary'>;

export type MdReporterOptions = {
  /**
   * Output detail level preset.
   * - `'normal'`: balanced output with code frames, repro commands, and candidate files
   * - `'compact'`: minimal output without code frames, candidate files, or full stack traces
   * - `'full'`: verbose output including console logs and environment info
   * @default 'normal'
   */
  preset?: 'normal' | 'compact' | 'full';

  /**
   * Header section controls.
   * - `false`: omit all header extras (runtime/env)
   * - `true`: include all default header extras
   * - object form: toggle individual parts
   * @default { env: true }
   */
  header?: boolean | { env?: boolean };

  /**
   * Reproduction command controls.
   * - `false`: omit reproduction commands
   * - `'file'`: only include the test file path
   * - `'file+name'`: include both file path and `--testNamePattern`
   * - `true`: same as `'file+name'`
   * @default 'file+name'
   */
  reproduction?: boolean | 'file' | 'file+name';

  /**
   * Test lists (Passed / Skipped / Todo) display mode.
   * - `'auto'`: show only when all tests pass and the run is focused
   * - `'always'`: always show regardless of test status or focus
   * @default 'auto'
   */
  testLists?: 'auto' | 'always';

  /**
   * Failure output controls.
   * @default { max: 50 }
   */
  failures?: { max?: number };

  /**
   * Flaky test output controls (tests that passed after retry).
   * - `false`: omit the `## Flaky Tests` section
   * - `true`: enable with defaults
   * - object form: customize max items
   * @default { max: 20 }
   */
  flaky?: boolean | { max?: number };

  /**
   * Code frame controls.
   * - `false`: disable code frames
   * - `true`: enable with default line window
   * - object form: customize line window
   * @default { linesAbove: 2, linesBelow: 2 }
   */
  codeFrame?: boolean | { linesAbove?: number; linesBelow?: number };

  /**
   * Stack output controls.
   * - `false`: omit stack info
   * - `'top'`: include only the top frame
   * - `number`: include up to N stack frames
   * - `'full'`: include a large default number of stack frames
   * @default 'top'
   */
  stack?: number | false | 'full' | 'top';

  /**
   * Candidate files controls (best-effort files extracted from stack traces).
   * - `false`: omit candidate files
   * - `true`: enable with defaults
   * - object form: customize max items
   * @default { max: 5 }
   */
  candidateFiles?: boolean | { max?: number };

  /**
   * Console output controls.
   * - `false`: omit console logs
   * - `true`: include console logs with defaults
   * - object form: customize limits
   * @default { maxLogsPerTestPath: 10, maxCharsPerEntry: 500 }
   */
  console?:
    boolean | { maxLogsPerTestPath?: number; maxCharsPerEntry?: number };

  /**
   * Error section controls.
   * @default { unhandled: true }
   */
  errors?: boolean | { unhandled?: boolean };
};

export type GithubActionsReporterOptions = {
  /**
   * Whether to output `::error` annotations for failed tests.
   * @default true
   */
  annotations?: boolean;
  /**
   * Markdown summary controls.
   * - `false`: do not append a summary to `GITHUB_STEP_SUMMARY`
   * - `true`: append a summary with default limits
   * - object form: append a summary with customized limits
   * @default true
   */
  summary?:
    | boolean
    | {
        /**
         * Maximum characters for each failure message and diff, and each
         * unhandled error message and stack.
         * @default 400
         */
        maxCharsPerField?: number;
      };
};

export type BlobReporterOptions = {
  /**
   * Directory to store blob report files.
   * @default '.rstest-reports'
   */
  outputDir?: string;
};

export type JUnitReporterOptions = {
  /**
   * Write JUnit XML report to a file instead of stdout.
   */
  outputPath?: string;
};

export type JsonReporterOptions = {
  /**
   * Write report JSON to a file instead of stdout.
   */
  outputPath?: string;
};

export type BuiltinReporterOptions = {
  default: DefaultReporterOptions;
  dot: DotReporterOptions;
  verbose: VerboseReporterOptions;
  md: MdReporterOptions;
  'github-actions': GithubActionsReporterOptions;
  junit: JUnitReporterOptions;
  json: JsonReporterOptions;
  blob: BlobReporterOptions;
};

export type ReporterWithOptions<Name extends string = BuiltInReporterNames> =
  Name extends BuiltInReporterNames
    ? [Name, Partial<BuiltinReporterOptions[Name]>]
    : [Name, Record<string, unknown>];

export interface Reporter {
  /**
   * Called before test file run.
   */
  onTestFileStart?: (test: TestFileInfo) => MaybePromise<void>;
  /**
   * Called after tests in file collected.
   */
  onTestFileReady?: (test: TestFileInfo) => MaybePromise<void>;
  /**
   * Called when the test file has finished running.
   */
  onTestFileResult?: (test: TestFileResult) => MaybePromise<void>;
  /**
   * Called before running the test suite.
   */
  onTestSuiteStart?: (test: TestSuiteInfo) => MaybePromise<void>;
  /**
   * Called when the suite has finished running or was just skipped.
   *
   * `result.errors` contains only suite hooks errors
   */
  onTestSuiteResult?: (result: TestResult) => MaybePromise<void>;
  /**
   * Called when the test has finished running or was just skipped.
   */
  onTestCaseResult?: (result: TestResult) => MaybePromise<void>;
  /**
   * Called before running the test case.
   */
  onTestCaseStart?: (test: TestCaseInfo) => MaybePromise<void>;
  /**
   * Called before all tests start
   */
  onTestRunStart?: (payload: TestRunStartPayload) => MaybePromise<void>;
  /**
   * Called after all tests have finished running.
   */
  onTestRunEnd?: (payload: TestRunEndPayload) => MaybePromise<void>;

  /**
   * Called when console log is calling.
   */
  onUserConsoleLog?: (log: UserConsoleLog) => MaybePromise<void>;

  /**
   * Called when the reporter's owning context is released.
   */
  onExit?: () => MaybePromise<void>;
}
