import type {
  BrowserInstanceConfig,
  BrowserName,
  BrowserViewport,
  CoverageMapData,
  CoverageOptions,
  NormalizedConfig,
  Reporter,
  RstestConfig,
  SnapshotSummary,
  TaskMeta,
  TestResultStatus,
  TestRunEndPayload,
  TestRunStatus,
} from '@rstest/core';
import type { Location as TestLocation } from '../types';
import type { LoadProjectConfig } from '../projectLoader';

export type {
  BrowserInstanceConfig,
  BrowserName,
  BrowserViewport,
  CoverageMapData,
  CoverageOptions,
  LoadProjectConfig,
  NormalizedConfig,
  Reporter,
  RstestConfig,
  SnapshotSummary,
  TaskMeta,
  TestLocation,
  TestResultStatus,
  TestRunStatus,
};

export interface LoadedRstestConfig {
  content: RstestConfig;
  filePath: string | null;
  dependencies?: string[];
}

export interface CreateRstestOptions {
  /** Working directory. Defaults to `process.cwd()`. */
  cwd?: string;
  /** Inline or loaded configuration. */
  config?: RstestConfig | LoadedRstestConfig;
  /** The loader used for config files discovered through `projects`; defaults to `auto`. */
  configLoader?: 'auto' | 'jiti' | 'native';
}

export interface ProjectContext {
  name: string;
  rootPath: string;
  configFilePath?: string;
  configFileDependencies?: string[];
}

export interface RstestContext {
  readonly version: string;
  readonly rootPath: string;
  readonly config: Readonly<NormalizedConfig>;
  /** Resolved projects, including the implicit default project. */
  readonly projects: readonly ProjectContext[];
}

type ConfigBrowser = NonNullable<RstestConfig['browser']>;
type ConfigCoverage = NonNullable<RstestConfig['coverage']>;

export interface RunOptions {
  filters?: string[];
  related?: boolean;
  changed?: boolean | string;
  shard?: string;
  project?: string[];
  testNamePattern?: RstestConfig['testNamePattern'];
  update?: RstestConfig['update'];
  bail?: RstestConfig['bail'] | boolean;
  passWithNoTests?: RstestConfig['passWithNoTests'];
  allowOnly?: RstestConfig['allowOnly'];
  /**
   * Collect a Perfetto-compatible performance trace for this run and write it
   * to disk under `.rstest/`. The Perfetto helper server is never started for
   * API callers.
   */
  trace?: boolean;

  // Config overrides: see the config option of the same name.
  // file selection
  include?: RstestConfig['include'];
  exclude?: string[];
  // runtime environment
  globals?: RstestConfig['globals'];
  testEnvironment?: Extract<RstestConfig['testEnvironment'], string>;
  browser?:
    | boolean
    | (Pick<
        ConfigBrowser,
        | 'enabled'
        | 'headless'
        | 'screenshotFailures'
        | 'viewport'
        | 'port'
        | 'strictPort'
        | 'providerOptions'
      > & {
        /**
         * Run only the configured browser instances matching these instance
         * names (`browser.instances[].name`, defaulting to `browserName`) or
         * `browserName` values. Like `project`, this only filters: a browser
         * project with no matching instance is skipped, and a filter matching
         * no instance in any selected browser project is an error.
         */
        instances?:
          BrowserName | (string & {}) | (BrowserName | (string & {}))[];
      });
  federation?: RstestConfig['federation'];
  // timeouts / retries / concurrency
  testTimeout?: RstestConfig['testTimeout'];
  hookTimeout?: RstestConfig['hookTimeout'];
  retry?: RstestConfig['retry'];
  repeats?: RstestConfig['repeats'];
  maxConcurrency?: RstestConfig['maxConcurrency'];
  slowTestThreshold?: RstestConfig['slowTestThreshold'];
  // mock lifecycle
  clearMocks?: RstestConfig['clearMocks'];
  resetMocks?: RstestConfig['resetMocks'];
  restoreMocks?: RstestConfig['restoreMocks'];
  unstubGlobals?: RstestConfig['unstubGlobals'];
  unstubEnvs?: RstestConfig['unstubEnvs'];
  // output / diagnostics
  silent?: RstestConfig['silent'];
  printConsoleTrace?: RstestConfig['printConsoleTrace'];
  disableConsoleIntercept?: RstestConfig['disableConsoleIntercept'];
  logHeapUsage?: RstestConfig['logHeapUsage'];
  detectAsyncLeaks?: RstestConfig['detectAsyncLeaks'];
  hideSkippedTests?: RstestConfig['hideSkippedTests'];
  hideSkippedTestFiles?: RstestConfig['hideSkippedTestFiles'];
  includeTaskLocation?: RstestConfig['includeTaskLocation'];
  reporters?: RstestConfig['reporters'];
  onlyFailures?: RstestConfig['onlyFailures'];
  // build
  source?: Pick<NonNullable<RstestConfig['source']>, 'tsconfigPath'>;
  dev?: RstestConfig['dev'];
  output?: Pick<
    NonNullable<RstestConfig['output']>,
    'emitAssets' | 'cleanDistPath' | 'module'
  >;
  // root-only (applied to the root config; the engine forwards isolate and coverage to every project)
  pool?: RstestConfig['pool'];
  isolate?: RstestConfig['isolate'];
  coverage?:
    | boolean
    | Pick<
        ConfigCoverage,
        | 'enabled'
        | 'allowExternal'
        | 'provider'
        | 'include'
        | 'changed'
        | 'exclude'
        | 'reporters'
        | 'reportsDirectory'
        | 'reportOnFailure'
        | 'clean'
      >;
}

export interface WatchCoverageOptions
  extends Pick<
    ConfigCoverage,
    | 'enabled'
    | 'provider'
    | 'include'
    | 'exclude'
    | 'reporters'
    | 'reportsDirectory'
    | 'reportOnFailure'
    | 'allowExternal'
    | 'clean'
  > {}

export interface WatchOptions {
  onResult?: (result: TestRunResult & { rerunTestPaths: string[] }) => void;
  /**
   * Whether to execute the initial test suite before `watch()` resolves.
   * Set to `false` to boot a warm, idle session without running tests until
   * explicitly triggered or a watched file changes.
   * @default true
   */
  initialRun?: boolean;
  /**
   * Whether file changes automatically trigger test reruns.
   * Set to `false` to keep compilers and watchers warm without running tests on
   * save; toggle at runtime via `watcher.setAutoRun()`.
   * @default true
   */
  autoRun?: boolean;
}

export interface WatchRerunOptions {
  /**
   * File filter patterns for this rerun only (same matching rules as
   * `RunOptions.filters`). Does not persist to subsequent watch cycles.
   */
  filters?: string[];
  /**
   * Restrict this rerun to matching projects (same matching rules as
   * `RunOptions.project`). Does not persist to subsequent watch cycles.
   */
  project?: string[];
  /**
   * Run only tests matching this pattern for this rerun only.
   * Does not persist to subsequent watch cycles.
   */
  testNamePattern?: RegExp | string;
  /**
   * Override snapshot update behavior for this rerun only (`true` updates
   * snapshots, `false` disables updates). Does not persist to subsequent cycles.
   */
  update?: boolean;
  /**
   * Override coverage collection for this rerun only. Does not persist to
   * subsequent watch cycles.
   */
  coverage?: boolean | WatchCoverageOptions;
}

export interface RstestWatcher {
  /** Whether file changes currently trigger automatic test reruns. */
  readonly autoRun: boolean;
  /** Whether coverage collection is currently enabled for this watch session. */
  readonly coverageEnabled: boolean;
  /**
   * Run a targeted or full cycle on the warm watch session and resolve with
   * that cycle's result. Scoped options apply only to this rerun and never leak
   * into subsequent watch cycles.
   */
  rerun(
    options?: WatchRerunOptions,
  ): Promise<TestRunResult & { rerunTestPaths: string[] }>;
  /**
   * Gracefully cancel the currently running cycle without closing the watch
   * session. Resolves once in-flight work has unwound and released its slots.
   */
  cancel(): Promise<void>;
  /**
   * Enable or disable automatic test reruns on file changes while keeping
   * incremental compilers and module graphs warm.
   */
  setAutoRun(enabled: boolean): void;
  /**
   * Dynamically enable, disable, or reconfigure coverage collection for the
   * watch session.
   */
  setCoverage(coverage: boolean | WatchCoverageOptions): Promise<void>;
  /**
   * Closes the watch session. Idempotent: repeated calls observe the same
   * result. Rejects if `globalSetup` teardown fails.
   */
  close(): Promise<void>;
}

export interface ListOptions {
  filesOnly?: boolean;
  includeSuites?: boolean;
}

export type ListedTest =
  | {
      type: 'file';
      testPath: string;
      project: string;
      name?: undefined;
      fullName?: undefined;
      parentNames?: undefined;
      location?: undefined;
      runMode?: undefined;
    }
  | {
      type: 'suite' | 'case';
      testPath: string;
      project: string;
      name: string;
      fullName: string;
      parentNames: string[];
      location?: TestLocation;
      runMode?: 'skip' | 'todo';
    };

export interface MergeReportsOptions {
  path?: string;
  cleanup?: boolean;
  reporters?: RunOptions['reporters'];
  coverage?: RunOptions['coverage'];
}

export interface TestRunResult extends Omit<TestRunEndPayload, 'getSourcemap'> {
  /** Present only when the run was started with `trace`. */
  trace?: { tracePath: string; summaryPath: string };
}

export interface RstestInstance {
  readonly context: RstestContext;
  run(options?: RunOptions): Promise<TestRunResult>;
  watch(
    options?: WatchOptions & Omit<RunOptions, 'related' | 'changed' | 'shard'>,
  ): Promise<RstestWatcher>;
  /**
   * Returns declarations in depth-first declaration order. A suite immediately
   * precedes its descendants, and all entries from one file stay contiguous.
   */
  listTests(options?: ListOptions & RunOptions): Promise<ListedTest[]>;
  mergeReports(options?: MergeReportsOptions): Promise<TestRunResult>;
}
