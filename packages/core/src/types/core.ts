import type { SnapshotManager } from '@vitest/snapshot/manager';
import type { RstestExitCode } from '../core/execution/exitCode';
import type { TestStateManager } from '../core/execution/stateManager';
import type { PackageInstallerConfirm } from '../utils/packageInstaller';
import type { TraceOutput } from '../utils/trace';
import type {
  EnvironmentName,
  InternalNormalizedConfig,
  InternalResolvedRstestConfig,
  NormalizedProjectConfig,
  RstestConfig,
} from './config';
import type { CoverageOptions } from './coverage';
import type { Reporter } from './reporter';
import type {
  SerializedError,
  RawTestInfo,
  TestCaseInfo,
  TestFileResult,
  TestResult,
} from './testSuite';

export type ProjectEntries = {
  entries: Record<string, string>;
  fileFilters?: string[];
};

export type RstestCommand = 'watch' | 'run' | 'list' | 'merge-reports';

export type Project = {
  config: InternalResolvedRstestConfig;
  configFilePath?: string;
  configFileDependencies?: string[];
};

export type InternalProjectContext = {
  name: string;
  environmentName: string;
  _environmentGroup?: {
    key: string;
    baseKey: string;
    baseTestEnvironment: NormalizedProjectConfig['testEnvironment'];
    sourceEnvironmentName: string;
    sourceProjectName: string;
    hasImplicitEntries?: boolean;
    environmentComment?: {
      name?: EnvironmentName;
      options?: Record<string, unknown>;
    };
  };
  /** The root path of current project. */
  rootPath: string;
  /** Whether to output es module. */
  outputModule: boolean;
  configFilePath?: string;
  configFileDependencies?: string[];
  normalizedConfig: NormalizedProjectConfig;
  _globalSetups: boolean;
};

type RunningModules = Map<
  string,
  {
    relativeTestPath: string;
    runningTests: TestCaseInfo[];
    results: TestResult[];
  }
>;

export type RstestTestState = {
  getRunningModules: () => RunningModules;
  getTestModules: () => TestFileResult[];
  /** Get the test files paths. return `undefined` in watch mode. */
  getTestFiles: () => string[] | undefined;
};

export type WatchCoverageUpdate =
  | boolean
  | {
      enabled?: boolean;
      provider?: 'istanbul' | 'v8';
      include?: string[];
      exclude?: string[];
      reporters?:
        | NonNullable<CoverageOptions['reporters']>[number]
        | NonNullable<CoverageOptions['reporters']>;
      reportsDirectory?: string;
      reportOnFailure?: boolean;
      allowExternal?: boolean;
      clean?: boolean;
    };

export type WatchRerunRequest = {
  filters?: string[];
  project?: string[];
  testNamePattern?: RegExp | string;
  update?: boolean;
  coverage?: WatchCoverageUpdate;
};

export type WatchSessionController = {
  readonly autoRun: boolean;
  readonly coverageEnabled: boolean;
  rerun<T>(
    options: WatchRerunRequest | undefined,
    capture: {
      clearResult: () => void;
      consumeResult: () => T | undefined;
      createCancelledResult: () => T;
    },
  ): Promise<T>;
  cancel(): Promise<void>;
  setAutoRun(enabled: boolean): void;
  setCoverage(coverage: WatchCoverageUpdate): Promise<void>;
  close(): Promise<void>;
};

export type WatchSessionOptions = {
  initialRun?: boolean;
  autoRun?: boolean;
};

export type InternalContext = {
  /** The Rstest core version. */
  version: string;
  /** The root path of rstest. */
  rootPath: string;
  /** The original Rstest config passed from the createRstest method. */
  originalConfig: Readonly<RstestConfig>;
  /** The normalized Rstest config. */
  normalizedConfig: InternalNormalizedConfig;
  /** CLI filter patterns: substring by default, exact paths when wrapped in matching quotes (see isQuotedFilter). */
  fileFilters?: string[];
  /** Original source filters passed to `--related` or resolved from `--changed`. */
  relatedFilters?: string[];
  /** CLI option that produced related source filters. */
  relatedMode?: 'related' | 'changed';
  /** Related test resolution completed successfully but matched no test files. */
  relatedResolutionEmpty?: boolean;
  /** Project environment names that matched at least one test during related resolution. */
  relatedMatchedProjects?: ReadonlySet<string>;
  /** Changed source files used to limit coverage reports for `--changed`. */
  changedCoverageFilters?: string[];
  /** Why a related run was expanded back to the full test suite. */
  relatedRerunReason?: 'forceRerunTrigger';
  /** Changed files that caused a related run to expand back to the full test suite. */
  relatedRerunFiles?: string[];
  /** The config file path. */
  configFilePath?: string;
  configFileDependencies?: string[];
  /**
   * Run tests from one or more projects.
   */
  projects: InternalProjectContext[];

  /**
   * The test state
   */
  testState: RstestTestState;
  /**
   * The command type.
   *
   * - run: `rstest`
   * - dev: `rstest dev` or watch mode
   * - list: `rstest list`
   */
  command: RstestCommand;
  /**
   * Perfetto trace collection for this run, set by `RunOptions.trace` (the CLI
   * `--trace` flag maps to it); not exposed via user config.
   *
   * @internal
   */
  trace: boolean;
  /**
   * Files of the most recent trace written by this context's run, read by the
   * API result capture.
   *
   * @internal
   */
  getTraceOutput?: () => TraceOutput | undefined;
  /** See the `embedded` option on `createRstest`. */
  embedded: boolean;
  /** Run-local exit status. CLI code may mirror it to the host process. */
  exitCode: RstestExitCode;
  /** Environment changes produced by this context's global setup hooks. */
  workerEnv: Record<string, string | undefined>;
  /** Global teardown callbacks owned by this context. */
  globalTeardownCallbacks: Array<
    () => boolean | void | Promise<boolean | void>
  >;
  /** CLI-owned confirmation hook for optional dependency installation. */
  packageInstallerConfirm?: PackageInstallerConfirm;
  /** Active watch-session closer for programmatic hosts. */
  closeWatchSession?: () => Promise<void>;
  /** Active watch-session control handle for programmatic hosts. */
  watchSession?: WatchSessionController;
  /** Watch startup options passed by programmatic `watch()`. */
  watchOptions?: WatchSessionOptions;
  /** CLI-owned exit handler for a fatal cycle after watch startup. */
  onFatalWatchFailure?: (error: Error) => void;
  /**
   * Watch only: opens the current cycle's reporter run (`onTestRunStart`),
   * idempotently. Set per cycle by the watch driver and awaited by the runner
   * event sink ahead of its first reporter fanout, so the run opens exactly
   * when the cycle is known to run a file — a rebuild that reaches no test
   * never opens one, and no executor has to say whether it will. Resolves to
   * the recorded failure when `onTestRunStart` aborted the run.
   */
  openReporterRun?: () => Promise<Error | undefined>;
  reporters: Reporter[];
  /** Resolve and construct configured third-party reporters. */
  initializeReporters: () => Promise<void>;
  snapshotManager: SnapshotManager;
  stateManager: TestStateManager;
  reporterResults: {
    results: TestFileResult[];
    testResults: TestResult[];
  };
  /** Merge a batch of file/test results into `reporterResults`. */
  updateReporterResultState: (
    results: TestFileResult[],
    testResults: TestResult[],
    deletedEntries?: string[],
  ) => void;
};

export type ListCommandCollectOptions = {
  filesOnly?: boolean;
};

export type ListCommandResult = {
  tests: RawTestInfo[];
  testPath: string;
  project: string;
  errors?: SerializedError[];
};

export type ListCommandCollectionResult = {
  list: ListCommandResult[];
  errors: SerializedError[];
  showProject: boolean;
  getSourceMap: (name: string) => Promise<string | null | undefined>;
  /** The caller owns teardown so it can render from live collection resources first. */
  close: () => Promise<void>;
};

export type RstestInstance = {
  context: InternalContext;
  runTests: () => Promise<void>;
  listTests: (
    options: ListCommandCollectOptions,
  ) => Promise<ListCommandCollectionResult>;
  mergeReports: (options?: {
    path?: string;
    cleanup?: boolean;
  }) => Promise<void>;
};
