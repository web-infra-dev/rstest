import type { RsbuildConfig } from '@rsbuild/core';
import type { SnapshotStateOptions } from '@vitest/snapshot';
import type { config } from 'chai';
import type { BrowserCommand, BrowserInstanceConfig } from './browser';
import type { CoverageOptions, NormalizedCoverageOptions } from './coverage';
import type {
  BuiltInReporterNames,
  Reporter,
  ReporterWithOptions,
} from './reporter';
import type { ConsoleStreamType, MaybePromise } from './utils';
import type { BrowserProvider } from '../utils/constants';

export type ModifyRstestConfigCallback = (
  config: RstestConfig,
) => MaybePromise<RstestConfig | void>;

export type RstestExposeAPI = {
  /**
   * Get the resolved Rstest config for the current Rsbuild environment.
   *
   * This API is exposed to Rsbuild plugins through `api.useExposed('rstest')`
   * in both Node Mode and Browser Mode projects.
   * It combines the current project's config with the effective global and
   * run-level config.
   *
   * The returned config uses a read-only type. Opaque values retain their
   * original identity and behavior.
   *
   * When Rstest compiles a browser project's `globalSetup` for Node, the
   * returned config reports `browser.enabled: false`.
   */
  getRstestConfig: () => Readonly<ResolvedRstestConfig>;
  /**
   * Modify the Rstest config for the current Rsbuild environment.
   *
   * This API is exposed to Rsbuild plugins through `api.useExposed('rstest')`
   * in both Node Mode and Browser Mode projects.
   * In multi-project mode, the callback only applies to the Rstest project
   * that owns the current Rsbuild environment.
   *
   * This API is suitable for modifying existing project config, but it cannot
   * be used to dynamically add or remove Rstest projects, switch Browser Mode,
   * modify Browser Mode launch options, modify the project name, or modify
   * global options such as reporters, pool, isolate, coverage, update,
   * output.distPath, sequence.sequencer, or plugins.
   */
  modifyRstestConfig: (callback: ModifyRstestConfigCallback) => void;
};

export type ChaiConfig = Partial<
  Pick<typeof config, 'showDiff' | 'truncateThreshold'>
>;

export type ExpectPollConfig = {
  /**
   * Polling interval in milliseconds.
   * @default 50
   */
  interval?: number;
  /**
   * Polling timeout in milliseconds.
   * @default 1000 (5000 in Browser Mode)
   */
  timeout?: number;
};

export type ExpectConfig = {
  /**
   * Default options for `expect.poll()`.
   */
  poll?: ExpectPollConfig;
};

export type RstestPoolType = 'forks' | 'threads' | 'vmForks' | 'vmThreads';

export type RstestPoolOptions = {
  /** Pool used to run tests in. */
  type?: RstestPoolType;
  /** Maximum number or percentage of workers to run tests in. */
  maxWorkers?: number | string;
  /**
   * Memory threshold used to recycle a worker after it finishes a test file.
   * This is a worker-recycling threshold, not a hard process RSS limit.
   * Values in `(0, 1]` are fractions of system memory; larger numbers are bytes,
   * and strings may use `%`, `MB`, `MiB`, `GB`, or `GiB` suffixes.
   * Uses RSS for `forks` with `isolate: false`, and V8 heap for VM pools.
   * Ignored by `threads` and isolated `forks`.
   * @default undefined (`system memory / maxWorkers` for VM pools)
   */
  memoryLimit?: number | string;
  /**
   * Pass additional arguments to node process in the child processes.
   * Appended after the host's inherited flags: single-value flags such as
   * `--max-old-space-size` (with `forks` or `vmForks`) override the host's, while
   * repeatable flags such as `--conditions` or `--require` accumulate with them.
   * Thread pools inherit only profiling and permission flags from the host.
   */
  execArgv?: string[];
};

export type BundleDependencyPattern = string | RegExp;

export type RstestBuildCacheConfig = {
  /**
   * Base directory used to store Rsbuild persistent cache files.
   * Rspack stores the cache data under `<cacheDirectory>/<cache.name>`.
   *
   * When omitted, rstest uses
   * `node_modules/.cache/rstest-<project-name>` as the base directory.
   */
  cacheDirectory?: string;
  /**
   * Additional values that should invalidate the persistent cache when changed.
   *
   * rstest appends its own runtime digest automatically.
   */
  cacheDigest?: Array<string | undefined>;
  /**
   * Additional files that should invalidate the persistent cache when changed.
   *
   * rstest automatically adds the active rstest config file, project config
   * files, and discovered tsconfig paths when available.
   */
  buildDependencies?: string[];
};

export type RstestPerformanceConfig = {
  /**
   * Enable Rsbuild persistent build cache for test builds.
   *
   * When set to `true`, rstest uses a cache directory outside the temporary
   * output folder and appends rstest-specific invalidation inputs.
   *
   * @default false
   */
  buildCache?: boolean | RstestBuildCacheConfig;
};

export type RstestOutputConfig = Pick<
  NonNullable<RsbuildConfig['output']>,
  'cssModules' | 'emitAssets' | 'externals' | 'cleanDistPath' | 'module'
> & {
  distPath?: string | { root?: string };
  /**
   * Whether to bundle third-party dependencies from node_modules.
   * - `true`: Always bundle all third-party dependencies.
   * - `false`: Always externalize third-party dependencies.
   * - `['pkg']`: Bundle the package and all of its subpaths.
   * - `['pkg/subpath']`: Bundle a specific package subpath.
   * - `['pkg/*']`: Bundle package subpaths that match the pattern.
   * - `[/^pkg\\/subpath/]`: Bundle package requests matched by a regular
   *   expression.
   *
   * When unset, rstest bundles dependencies in browser-like test
   * environments (jsdom, happy-dom, etc.) and externalizes them in the node
   * environment. This option is not supported in browser mode.
   */
  bundleDependencies?: boolean | BundleDependencyPattern[];
};

export type NormalizedOutputConfig = Partial<
  Omit<RstestOutputConfig, 'distPath'>
> & {
  distPath: { root: string };
};

export type RuntimeSequence = {
  /**
   * Run hooks within each suite sequentially (`stack` or `list`) or in parallel.
   * `stack` reverses afterEach, afterAll, and returned cleanup order.
   * Parallel hook groups are limited by maxConcurrency.
   * @default 'stack'
   */
  hooks?: 'stack' | 'list' | 'parallel';
  /**
   * Run setup files in declaration order or concurrently before loading each test file.
   * @default 'list'
   */
  setupFiles?: 'list' | 'parallel';
};

export type ProjectConfig = Omit<
  RstestConfig,
  | 'projects'
  | 'reporters'
  | 'pool'
  | 'isolate'
  | 'teardownTimeout'
  | 'coverage'
  | 'resolveSnapshotPath'
  | 'onConsoleLog'
  | 'bail'
  | 'onlyFailures'
  | 'update'
  | 'passWithNoTests'
  | 'output'
  | 'sequence'
> & {
  output?: Omit<RstestOutputConfig, 'distPath'>;
  sequence?: RuntimeSequence;
};

/**
 * Supported browser types for browser mode testing.
 *
 * - `chromium` - Google Chrome, Microsoft Edge
 * - `firefox` - Mozilla Firefox
 * - `webkit` - Safari
 */
export type BrowserName = 'chromium' | 'firefox' | 'webkit';

/**
 * Device presets aligned with Chrome DevTools device toolbar.
 *
 * These values are stable identifiers (not user-facing labels).
 *
 * IMPORTANT: Keep this union in sync with
 * `@rstest/browser` preset runtime source:
 * `packages/browser/src/viewportPresets.ts`.
 *
 * `@rstest/core` owns `defineConfig` typing, while `@rstest/browser` owns
 * runtime validation and resolution for preset ids.
 */
export type DevicePreset =
  | 'iPhoneSE'
  | 'iPhoneXR'
  | 'iPhone12Pro'
  | 'iPhone14ProMax'
  | 'Pixel7'
  | 'SamsungGalaxyS8Plus'
  | 'SamsungGalaxyS20Ultra'
  | 'iPadMini'
  | 'iPadAir'
  | 'iPadPro'
  | 'SurfacePro7'
  | 'SurfaceDuo'
  | 'GalaxyZFold5'
  | 'AsusZenbookFold'
  | 'SamsungGalaxyA51A71'
  | 'NestHub'
  | 'NestHubMax';

export type BrowserViewport =
  | {
      width: number;
      height: number;
    }
  | DevicePreset;

export type BrowserScreenshotPathOptions = {
  /** Absolute path to the test file. */
  testFilePath: string;
  projectName: string;
  /**
   * Effective name of the browser instance (`browser.instances[].name`, or
   * `browserName` when `name` is omitted).
   */
  instanceName: string;
  testName: string;
  browserName: BrowserName;
  platform: string;
  /** Undefined for the first unnamed assertion; subsequent assertions start at 2. */
  screenshotAssertionOrdinal?: number;
};

export type BrowserScreenshotComparatorOptions = {
  /** Per-pixel color distance threshold from 0 (strict) to 1 (loose). @default 0.1 */
  threshold?: number;
  /** Maximum number of pixels allowed to differ. */
  maxDiffPixels?: number;
  /** Maximum fraction of pixels allowed to differ, from 0 to 1. */
  maxDiffPixelRatio?: number;
};

export type BrowserScreenshotMatcherConfig = {
  /**
   * Options passed to the pixel comparator.
   * Both pixel limits apply when set. Omitting both allows no differing pixels.
   * @default `{ threshold: 0.1 }`
   */
  comparatorOptions?: BrowserScreenshotComparatorOptions;
  /**
   * Time allowed for consecutive screenshots to become stable.
   * @default 5000
   */
  stabilityTimeout?: number;
  /**
   * Color used to cover masked content.
   * @default '#FF00FF'
   */
  maskColor?: string;
  /**
   * CSS injected before capturing a screenshot.
   * @default undefined (no additional CSS)
   */
  style?: string;
  /**
   * Whether to hide the text caret during capture.
   * @default 'hide'
   */
  caret?: 'hide' | 'initial';
  /**
   * Screenshot scale.
   * @default 'device'
   */
  scale?: 'css' | 'device';
  /**
   * Whether to omit the page background.
   * @default false
   */
  omitBackground?: boolean;
  /**
   * Directory for references. Relative paths are resolved from the test file's directory.
   * @default `__screenshots__` beside each test file
   */
  screenshotDirectory?: string;
  /**
   * Resolve a reference path. Relative results are resolved from the project root.
   * @default Built-in screenshot path layout
   */
  resolveScreenshotPath?: (options: BrowserScreenshotPathOptions) => string;
};

export type BrowserExpectConfig = {
  toMatchScreenshot?: BrowserScreenshotMatcherConfig;
};

export type BrowserModeConfig = {
  /**
   * Enable browser mode when running tests.
   *
   * @default false
   */
  enabled?: boolean;
  /**
   * Browser provider to use for running tests.
   *
   * Currently only 'playwright' is supported.
   */
  provider: BrowserProvider;
  /**
   * Browser instances this project runs on, each a
   * {@link BrowserInstanceConfig} overriding fields per browser.
   *
   * @default [{ browserName: 'chromium' }]
   */
  instances?: BrowserInstanceConfig[];
  /**
   * Run browser in headless mode.
   *
   * @default `true` in CI, AI coding agents, or Linux without a display (`DISPLAY` / `WAYLAND_DISPLAY`); `false` otherwise.
   */
  headless?: boolean;
  /**
   * Capture a screenshot for each failed browser test attempt.
   * Pass an object to enable capture. Set `clean` to `false` to keep screenshots across runs.
   * @default browser.headless
   */
  screenshotFailures?:
    | boolean
    | {
        /** Clear previous failure screenshots when rerunning or removing a test file. @default true */
        clean?: boolean;
      };
  /**
   * Port for the browser mode dev server.
   *
   * If not specified, a random available port will be used.
   */
  port?: number;

  /**
   * Default viewport for Browser Mode tests in both headless and headed modes.
   *
   * @default { width: 1280, height: 720 }
   */
  viewport?: BrowserViewport;
  /**
   * Whether to exit if the specified port is already in use.
   *
   * @default false
   */
  strictPort?: boolean;
  /**
   * Provider-specific config passed through to the selected browser provider.
   *
   * Use provider-owned types or helpers in user config when you want richer
   * IntelliSense for this field.
   */
  providerOptions?: Record<string, unknown>;
  /** Global defaults and path settings for Browser Mode screenshot assertions. */
  expect?: BrowserExpectConfig;
  /**
   * Custom host-side Node commands callable from browser tests via
   * `import { commands } from '@rstest/browser'`.
   *
   * Each command receives a {@link BrowserCommandContext} as its first
   * argument followed by JSON-serializable arguments passed from the browser
   * test. Under Playwright, `ctx.provider` exposes
   * `{ name, page, context, root, frame }` (see {@link BrowserCommandProvider}).
   * Command names cannot be empty or collide with `then`, `toJSON`, or
   * `Object.prototype` properties.
   *
   * @default undefined
   * @see https://rstest.rs/api/runtime-api/browser-mode/commands
   */
  commands?: Record<string, BrowserCommand>;
};

type SnapshotFormat = Omit<
  NonNullable<SnapshotStateOptions['snapshotFormat']>,
  'plugins' | 'compareKeys'
>;

/**
 * A list of glob patterns or files that match your test projects.
 *
 * eg. ['packages/*', 'examples/node/rstest.config.ts']
 */
/**
 * Inline project config must include a name.
 */
export type InlineProjectConfig = ProjectConfig & { name: string };
type TestProject = string | InlineProjectConfig;

type LooseRstestConfig = Omit<RstestConfig, 'reporters'> & {
  reporters?: any;
};

export type ExtendConfig = Omit<LooseRstestConfig, 'projects'>;

export type ExtendConfigFn = (
  userConfig: Readonly<LooseRstestConfig>,
) => MaybePromise<ExtendConfig>;

export type EnvironmentName = 'node' | 'jsdom' | 'happy-dom';

export type TestEnvironmentPrebundle = 'auto' | boolean;

export type EnvironmentWithOptions = {
  name: EnvironmentName;
  /**
   * Options passed to the environment constructor. Node worker pools send
   * these options over IPC, so they must be structured-cloneable.
   */
  options?: Record<string, any>;
  /**
   * Prebundle the environment before workers load it.
   *
   * - `'auto'`: prebundle supported built-in environments.
   * - `true`: always prebundle the selected built-in environment.
   * - `false`: load the environment natively.
   * @default 'auto'
   */
  prebundle?: TestEnvironmentPrebundle;
};

/**
 * Reorders the selected absolute test file paths for a project.
 * Return each path exactly once.
 */
export type TestSequencer = (
  testPaths: string[],
  context: { projectName: string },
) => MaybePromise<string[]>;

export type RetryConfig =
  | number
  | {
      /**
       * Number of times to retry the test if it fails.
       * @default 0
       */
      count?: number;
      /**
       * Delay in milliseconds between retry attempts.
       * @default 0
       */
      delay?: number;
      /**
       * Only retry when the error message matches this regular expression.
       */
      condition?: RegExp;
    };

export interface RstestConfig {
  /**
   * Extend configuration from adapters
   */
  extends?: ExtendConfigFn | ExtendConfig | (ExtendConfigFn | ExtendConfig)[];

  /**
   * Project root
   *
   * @default process.cwd()
   */
  root?: string;
  /**
   * Run tests from one or more projects.
   */
  projects?: TestProject[];
  /**
   * Project name
   *
   * @default rstest
   */
  name?: string;
  /**
   * A list of glob patterns that match your test files.
   *
   * @default ['**\/*.{test,spec}.?(c|m)[jt]s?(x)']
   */
  include?: string[];
  /**
   * A list of glob patterns that should be excluded from your test files.
   *
   * @default ['**\/node_modules/**', '**\/dist/**']
   */
  exclude?:
    | string[]
    | {
        patterns: string[];
        /**
         * override default exclude patterns
         * @default false
         */
        override?: boolean;
      };
  /**
   * A list of glob patterns that match your in-source test files
   *
   * @default []
   */
  includeSource?: string[];
  /**
   * A list of glob patterns that trigger running the whole test suite when
   * matched by changed files collected from `--changed`.
   *
   * @default ['**\/package.json/**', '**\/rstest.config.*']
   */
  forceRerunTriggers?: string[];
  /**
   * Path to setup files. They will be run before each test file.
   */
  setupFiles?: string[] | string;

  /**
   * Path to global setup files, relative to project root.
   * A global setup file can either export named functions `setup` and `teardown`
   * or a `default` function that returns a teardown function.
   */
  globalSetup?: string[] | string;

  /**
   * Retry the test specific number of times if it fails.
   * @default 0
   */
  retry?: RetryConfig;
  /**
   * Number of additional runs for each individual test, not the file or suite.
   * A repeat that fails after retries stops the remaining repeats.
   * Test and suite options override this default.
   * @default 0
   */
  repeats?: number;
  /**
   * Pass when no tests are found.
   *
   * @default false
   */
  passWithNoTests?: boolean;
  /**
   * Allow tests and suites that are marked with `.only`.
   * When `false`, encountering any `.only` modifier fails the test run.
   *
   * @default !isCI
   */
  allowOnly?: boolean;
  /**
   * Run only the test files that failed in the previous run, backed by the
   * persistent results cache. File-level granularity: the whole failed test
   * file re-runs. When there are no previously-failed files (or no cache yet),
   * all tests run with a notice.
   *
   * @default false
   */
  onlyFailures?: boolean;
  /**
   * Pool used to run tests in.
   */
  pool?: RstestPoolType | RstestPoolOptions;
  /**
   * Run tests in an isolated environment. This option has no effect on the
   * `vmForks` and `vmThreads` pools, which always create a fresh VM context
   * for every file.
   *
   * @default true
   */
  isolate?: boolean;
  /**
   * Provide global APIs
   *
   * @default false
   */
  globals?: boolean;

  /**
   * The environment that will be used for testing
   *
   * @default 'node'
   */
  testEnvironment?: EnvironmentName | EnvironmentWithOptions;

  /**
   * Stop running tests after n failures.
   * Set to 0 to run all tests regardless of failures.
   *
   * @default 0
   */
  bail?: number;

  /**
   * print console traces when calling any console method.
   *
   * @default false
   */
  printConsoleTrace?: boolean;

  /**
   * Disable console intercept enhancements. `onConsoleLog` & `printConsoleTrace`
   * configuration will not take effect. When `silent` is enabled, Rstest still
   * uses an internal console interception path to control test log output.
   *
   * @default false
   */
  disableConsoleIntercept?: boolean;

  /**
   * Silence intercepted console output from tests.
   * - `true`: hide all intercepted test console logs
   * - `'passed-only'`: show intercepted logs only for failed tasks
   *
   * @default false
   */
  silent?: boolean | 'passed-only';

  /**
   * Update snapshot files. Will update all changed snapshots and delete obsolete ones.
   *
   * @default false
   */
  update?: boolean;
  /**
   * Custom reporter for output.
   * @default ['default']
   */
  reporters?:
    | Reporter
    | BuiltInReporterNames
    | (string & {})
    | (
        | Reporter
        | BuiltInReporterNames
        | (string & {})
        | ReporterWithOptions
        | [string]
        | [string, Record<string, unknown>]
      )[];
  /**
   * Hide skipped tests logs.
   *
   * @default false
   */
  hideSkippedTests?: boolean;
  /**
   * Hide skipped test files logs.
   *
   * @default false
   */
  hideSkippedTestFiles?: boolean;
  /**
   * Run only tests with a name that matches the regex.
   */
  testNamePattern?: string | RegExp;

  /**
   * Timeout of a test in milliseconds.
   * @default 5000 (15000 in Browser Mode)
   */
  testTimeout?: number;

  /**
   * Timeout of hook in milliseconds.
   * @default 10000
   */
  hookTimeout?: number;

  /**
   * Control hook, setup file and test file execution order.
   * @default { hooks: 'stack', setupFiles: 'list' }
   */
  sequence?: RuntimeSequence & {
    /** Customize the scheduling order of test files. Root config only. */
    sequencer?: TestSequencer;
  };

  /**
   * How long to wait for the process to exit after a run finishes, in milliseconds.
   * 0 exits immediately. Infinity never forces the exit. Applies to `rstest run` only.
   * @default 10000
   */
  teardownTimeout?: number;

  /**
   * Automatically clear mock calls, instances, contexts and results before every test.
   * @default false
   */
  clearMocks?: boolean;
  /**
   * Automatically reset mock state before every test.
   * @default false
   */
  resetMocks?: boolean;
  /**
   * Automatically restore object methods replaced by `rs.spyOn()` before every test.
   * Mock call history and implementations remain unchanged, and standalone mocks created by `rs.fn()` are not affected.
   * @default false
   */
  restoreMocks?: boolean;
  /**
   * The number of milliseconds after which a test or suite is considered slow and reported as such in the results.
   * @default 300
   */
  slowTestThreshold?: number;

  /**
   * Detect async resources that are still active after a test file finishes.
   * This may slow down tests and should be used for debugging leaks.
   * @default false
   */
  detectAsyncLeaks?: boolean;

  /**
   * Restores all global variables that were changed with `rstest.stubGlobal` before every test.
   * @default false
   */
  unstubGlobals?: boolean;
  /**
   * Restores all runtime env values that were changed with `rstest.stubEnv` before every test.
   * @default false
   */
  unstubEnvs?: boolean;

  /**
   * Maximum number of concurrent tests or parallel lifecycle hooks.
   * @default 5
   */
  maxConcurrency?: number;

  /**
   * Log heap usage after each test
   * @default false
   */
  logHeapUsage?: boolean;

  /**
   * Custom handler for console log in tests.
   *
   * Return `false` to silence the log.
   *
   * @param content - The console output text.
   * @param type - Which stream the output came from.
   */
  onConsoleLog?: (content: string, type: ConsoleStreamType) => boolean | void;

  /** Format snapshot output */
  snapshotFormat?: SnapshotFormat;

  /**
   * Resolve custom snapshot path
   */
  resolveSnapshotPath?: (testPath: string, snapExtension: string) => string;

  /**
   * Custom environment variables available on `process.env` during tests.
   */
  env?: Partial<NodeJS.ProcessEnv>;

  /**
   * Browser mode configuration.
   */
  browser?: BrowserModeConfig;

  /**
   * Enable Module Federation support.
   *
   * Node-based runners install compatibility shims for federation runtimes
   * which load chunks through Node APIs. Browser Mode uses the bundler's web
   * federation runtime.
   * @default false
   */
  federation?: boolean;

  /**
   * Coverage options
   */
  coverage?: CoverageOptions;

  /**
   * Performance-related Rsbuild options used by rstest.
   */
  performance?: RstestPerformanceConfig;

  /**
   * Configuration options for `expect`.
   */
  expect?: ExpectConfig;

  /**
   * chai configuration options
   */
  chaiConfig?: ChaiConfig;

  /**
   * Include `location` property in `TestInfo` received by reporters
   */
  includeTaskLocation?: boolean;

  // Rsbuild configs

  plugins?: RsbuildConfig['plugins'];

  source?: Pick<
    NonNullable<RsbuildConfig['source']>,
    | 'assetsInclude'
    | 'define'
    | 'tsconfigPath'
    | 'decorators'
    | 'include'
    | 'exclude'
    | 'transformImport'
  >;

  dev?: Pick<NonNullable<RsbuildConfig['dev']>, 'writeToDisk'>;

  output?: RstestOutputConfig;

  resolve?: RsbuildConfig['resolve'];

  tools?: Pick<
    NonNullable<RsbuildConfig['tools']>,
    'rspack' | 'swc' | 'bundlerChain'
  >;
}

/**
 * Per-invocation test sharding, resolved from the `--shard <index/count>` CLI
 * flag. It is intentionally not a user config field: the index/count must
 * differ on every CI runner, so it cannot be expressed by a value committed to
 * the shared config file. Kept on the resolved/normalized config only.
 */
export type ShardConfig = { count: number; index: number };

type CliBrowserFilterFields = {
  cliInstances?: string[];
};

/**
 * `RstestConfig` after CLI options are merged in. Carries the resolved
 * `shard` value, which the CLI injects but the public config type omits.
 */
export type ResolvedRstestConfig = RstestConfig & {
  shard?: ShardConfig;
};

/**
 * Internal resolved config carrying raw CLI browser selection flags before
 * normalization.
 *
 * @internal
 */
export type InternalResolvedRstestConfig = ResolvedRstestConfig & {
  browser?: CliBrowserFilterFields;
};

type OptionalKeys =
  | 'testNamePattern'
  | 'plugins'
  | 'performance'
  | 'source'
  | 'resolve'
  | 'tools'
  | 'dev'
  | 'onConsoleLog'
  | 'chaiConfig'
  | 'resolveSnapshotPath'
  | 'extends';

type OptionalBrowserKeys =
  'instances' | 'port' | 'viewport' | 'expect' | 'commands';

// `instances` holds the raw user value; only `resolveBrowserInstances` resolves it.
export type NormalizedBrowserModeConfig = Required<
  Omit<BrowserModeConfig, OptionalBrowserKeys>
> &
  Pick<BrowserModeConfig, OptionalBrowserKeys>;

/**
 * Internal normalized browser config carrying raw CLI selection flags consumed
 * only by `resolveBrowserInstances` and `selectCliInstanceProjects`.
 *
 * @internal
 */
export type InternalNormalizedBrowserModeConfig = NormalizedBrowserModeConfig &
  CliBrowserFilterFields;

// Exported from `/api` as `RstestContext.config`; shape changes are public API changes.
export type NormalizedConfig = Required<
  Omit<
    RstestConfig,
    | OptionalKeys
    | 'pool'
    | 'projects'
    | 'coverage'
    | 'setupFiles'
    | 'globalSetup'
    | 'exclude'
    | 'testEnvironment'
    | 'browser'
    | 'expect'
    | 'sequence'
    | 'output'
  >
> &
  Partial<Pick<RstestConfig, OptionalKeys>> & {
    sequence: Required<RuntimeSequence> & RstestConfig['sequence'];
    shard?: ShardConfig;
    pool: RstestPoolOptions;
    testEnvironment: EnvironmentWithOptions;
    coverage: NormalizedCoverageOptions;
    browser: NormalizedBrowserModeConfig;
    expect: {
      poll: Required<ExpectPollConfig>;
    };
    setupFiles: string[];
    globalSetup: string[];
    exclude: {
      patterns: string[];
      override?: boolean;
    };
    output: NormalizedOutputConfig;
  };

/** @internal */
export type InternalNormalizedConfig = Omit<NormalizedConfig, 'browser'> & {
  browser: InternalNormalizedBrowserModeConfig;
};

export type NormalizedProjectConfig = Required<
  Omit<
    InternalNormalizedConfig,
    | OptionalKeys
    | 'projects'
    | 'reporters'
    | 'pool'
    | 'shard'
    | 'teardownTimeout'
    | 'setupFiles'
    | 'globalSetup'
    | 'output'
  >
> &
  Pick<InternalNormalizedConfig, OptionalKeys> & {
    setupFiles: string[];
    globalSetup: string[];
    output?: Omit<NormalizedOutputConfig, 'distPath'>;
  };
