import { createRequire } from 'node:module';
import type { LoadConfigResult } from '@rsbuild/core';
import deepmerge from 'deepmerge';
import { isAbsolute, resolve } from 'pathe';
import { isCI } from 'std-env';
import type {
  BrowserModeConfig,
  BuiltInReporterNames,
  EnvironmentName,
  ExtendConfig,
  InternalNormalizedBrowserModeConfig,
  InternalNormalizedConfig,
  InternalResolvedRstestConfig,
  NormalizedConfig,
  ProjectConfig,
  RetryConfig,
  RstestConfig,
} from './types';
import {
  castArray,
  DEFAULT_CONFIG_EXTENSIONS,
  DEFAULT_CONFIG_NAME,
  DEFAULT_EXPECT_POLL_TIMEOUT,
  DEFAULT_TEST_TIMEOUT,
  determineAgent,
  formatRootStr,
  getOutputDistPathRoot,
  getTempRstestOutputDirGlob,
  isDebug,
  isPlainObject,
  logger,
  normalizeBuildCache,
  TEMP_RSTEST_OUTPUT_DIR,
} from './utils';

const require = createRequire(import.meta.url);

type ResolvedExtendEntry =
  | ExtendConfig
  | ((
      userConfig: Readonly<RstestConfig>,
    ) => Promise<ExtendConfig> | ExtendConfig);

const DEFAULT_FORCE_RERUN_TRIGGERS = [
  '**/package.json/**',
  '**/rstest.config.*',
];

export async function loadConfig({
  cwd = process.cwd(),
  path,
  envMode,
  configLoader,
}: {
  cwd?: string;
  path?: string;
  envMode?: string;
  configLoader?: 'auto' | 'jiti' | 'native';
} = {}): Promise<LoadConfigResult<RstestConfig>> {
  const rsbuild = await import('@rsbuild/core');
  const result = await rsbuild.loadConfig<RstestConfig>({
    cwd,
    path,
    configFileNames: DEFAULT_CONFIG_EXTENSIONS.map(
      (ext) => DEFAULT_CONFIG_NAME + ext,
    ),
    envMode,
    loader: configLoader,
  });

  if (isDebug && !result.filePath) {
    logger.debug('no rstest config file found');
  }

  result.content = await resolveExtends(result.content, result);
  return result;
}

/** Appends `triggers` to `base`, or to the defaults when `base` is unset. */
export const mergeForceRerunTriggers = (
  base: string[] | undefined,
  triggers: string[],
): string[] =>
  Array.from(new Set([...(base ?? DEFAULT_FORCE_RERUN_TRIGGERS), ...triggers]));

const resolveExtendEntry = async (
  entry: ResolvedExtendEntry,
  userConfig: Readonly<RstestConfig>,
): Promise<ExtendConfig> => {
  const resolved =
    typeof entry === 'function' ? await entry(userConfig) : entry;

  if ('projects' in resolved) {
    const { projects: _projects, ...rest } = resolved;
    return rest;
  }

  return resolved;
};

/**
 * Resolves `extends`, then appends adapter triggers and the `source` config
 * files to `forceRerunTriggers` unless the config sets that option. A filled-in
 * `forceRerunTriggers` counts as explicit, so resolving a `loadConfig` result
 * again is a no-op; `resolveRunnerInputs` relies on that.
 */
export const resolveExtends = async (
  config: RstestConfig,
  source?: Pick<LoadConfigResult<RstestConfig>, 'filePath' | 'dependencies'>,
): Promise<RstestConfig> => {
  const hasOwnTriggers = config.forceRerunTriggers !== undefined;
  let merged = config;
  let extendedTriggers: string[] = [];

  if (config.extends) {
    const userConfig = Object.freeze({ ...config });
    const extendsEntries = castArray(config.extends);
    const resolvedExtends = await Promise.all(
      extendsEntries.map((entry) => resolveExtendEntry(entry, userConfig)),
    );

    merged = mergeRstestConfig(...resolvedExtends, config);
    merged.extends = undefined;
    // Keep the user layer's symbol keys, such as a host's `PROJECT_LOADER`.
    for (const key of Object.getOwnPropertySymbols(config)) {
      Reflect.set(merged, key, Reflect.get(config, key));
    }
    extendedTriggers = resolvedExtends.flatMap(
      (entry) => entry.forceRerunTriggers || [],
    );
  }

  const configFiles = source
    ? source.filePath
      ? [source.filePath, ...source.dependencies]
      : source.dependencies
    : [];
  const appended = [...extendedTriggers, ...configFiles];

  if (!hasOwnTriggers && appended.length) {
    merged.forceRerunTriggers = mergeForceRerunTriggers(undefined, appended);
  }

  return merged;
};

/**
 * Deep-merge plain data: recurse into plain objects, replace everything else
 * (arrays, functions, class instances) with the later value.
 *
 * For `browser.providerOptions` — an opaque provider payload that must NOT use
 * `mergeRsbuildConfig`, whose function-chaining / array-concat would corrupt
 * callable options (`launch.logger.log`) or append `launch.args`.
 */
export const plainDeepMerge = <T>(base: T, override: T): T =>
  deepmerge(base ?? {}, override ?? {}, {
    // Recurse only into plain records; arrays, functions and class instances are
    // leaves that get replaced (or kept) by reference, never cloned or merged —
    // otherwise deepmerge would clone a class-instance option (e.g. a Playwright
    // `launch.logger`) into a prototype-less plain object.
    isMergeableObject: isPlainObject,
  }) as T;

export const clonePlainConfig = <T>(value: T): T => {
  if (Array.isArray(value)) {
    return value.map((item) => clonePlainConfig(item)) as T;
  }

  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, clonePlainConfig(item)]),
    ) as T;
  }

  return value;
};

export const mergeProjectConfig = (
  ...configs: ProjectConfig[]
): ProjectConfig => {
  return mergeRstestConfig(...configs) as ProjectConfig;
};

const isCommandsRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

const mergeBrowserCommands = (
  base: BrowserModeConfig['commands'],
  override: BrowserModeConfig['commands'],
): BrowserModeConfig['commands'] => {
  if (override === undefined) {
    return base;
  }
  if (!isCommandsRecord(override)) {
    return override;
  }
  // Shallow-merge own enumerable keys via Object.defineProperty instead of
  // `deepmerge` so reserved names like `constructor` / `toString` / `__proto__`
  // survive to browser config validation and `Object.create(null)` maps merge
  // consistently with plain objects.
  const merged: Record<string, unknown> = {};
  const copyEntries = (source: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(source)) {
      Object.defineProperty(merged, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  };
  if (isCommandsRecord(base)) {
    copyEntries(base);
  }
  copyEntries(override);
  return merged as BrowserModeConfig['commands'];
};

const omitBrowserCommands = (browser: BrowserModeConfig): BrowserModeConfig => {
  const { commands: _commands, ...rest } = browser;
  return rest;
};

export const selectTestEnvironment = (
  current: RstestConfig['testEnvironment'],
  name: EnvironmentName,
): NonNullable<RstestConfig['testEnvironment']> =>
  typeof current === 'object' && current.name === name ? current : name;

export const sanitizeRetryConfig = (
  retry: RetryConfig | undefined,
): RetryConfig | undefined => {
  if (
    retry &&
    typeof retry === 'object' &&
    typeof (retry as { condition?: unknown }).condition === 'function'
  ) {
    logger.warn(
      '`retry.condition` function cannot be used in config files. Use a `RegExp` pattern instead, or define the function in your test file.',
    );
    return {
      ...retry,
      condition: undefined,
    };
  }

  return retry;
};

export const mergeRstestConfig = (...configs: RstestConfig[]): RstestConfig => {
  const rsbuild: typeof import('@rsbuild/core') = require('@rsbuild/core');
  return configs.reduce<RstestConfig>((result, config) => {
    const merged: RstestConfig = rsbuild.mergeRsbuildConfig(
      { ...result, browser: undefined },
      {
        ...config,
        // Pool shorthand sets only the type, so merge it as a partial object.
        ...(typeof config.pool === 'string' && { pool: { type: config.pool } }),
        // Plain-merged below instead of via mergeRsbuildConfig; see plainDeepMerge.
        browser: undefined,
        ...(typeof config.setupFiles === 'string' && {
          setupFiles: [config.setupFiles],
        }),
        ...(typeof config.globalSetup === 'string' && {
          globalSetup: [config.globalSetup],
        }),
        exclude: Array.isArray(config.exclude)
          ? {
              patterns: config.exclude,
              override: false,
            }
          : config.exclude,
      },
    );

    // Defaults are applied after extends. Later additions must not undo an override.
    if (!Array.isArray(config.exclude) && config.exclude?.override) {
      merged.exclude = {
        patterns: [...config.exclude.patterns],
        override: true,
      };
    } else if (
      !Array.isArray(result.exclude) &&
      result.exclude?.override &&
      merged.exclude &&
      !Array.isArray(merged.exclude)
    ) {
      merged.exclude.override = true;
    }

    const environment = config.testEnvironment;
    if (typeof environment === 'string') {
      merged.testEnvironment = selectTestEnvironment(
        result.testEnvironment,
        environment,
      );
    } else if (
      environment &&
      typeof result.testEnvironment === 'object' &&
      result.testEnvironment.name !== environment.name
    ) {
      // Constructor options belong to the selected environment.
      merged.testEnvironment = environment;
    }

    if (config.browser) {
      const mergedBrowser = plainDeepMerge(
        result.browser ? omitBrowserCommands(result.browser) : undefined,
        omitBrowserCommands(config.browser),
      );
      const mergedCommands = mergeBrowserCommands(
        result.browser?.commands,
        config.browser.commands,
      );
      if (mergedBrowser && mergedCommands !== undefined) {
        mergedBrowser.commands = mergedCommands;
      }
      merged.browser = mergedBrowser;
    } else if (result.browser) {
      merged.browser = result.browser;
    }

    const previousFilter = result.onConsoleLog;
    const filter = config.onConsoleLog;
    if (previousFilter && filter) {
      merged.onConsoleLog = (content, type) =>
        previousFilter(content, type) === false ? false : filter(content, type);
    }

    // The following configurations need overrides
    merged.include = config.include ?? merged.include;
    merged.forceRerunTriggers =
      config.forceRerunTriggers ?? merged.forceRerunTriggers;
    merged.reporters = config.reporters ?? merged.reporters;
    // Rsbuild composes functions, but a sequencer replaces the previous one.
    if (config.sequence?.sequencer !== undefined) {
      merged.sequence = {
        ...merged.sequence,
        sequencer: config.sequence.sequencer,
      };
    }
    // A snapshot has a single path, so only the last resolver applies.
    if (config.resolveSnapshotPath) {
      merged.resolveSnapshotPath = config.resolveSnapshotPath;
    }
    if (config.retry !== undefined) {
      merged.retry = isPlainObject(config.retry)
        ? { ...config.retry }
        : config.retry;
    }
    if (merged.coverage) {
      merged.coverage.reporters =
        config.coverage?.reporters ?? merged.coverage?.reporters;
    }

    return merged;
  }, {});
};

/**
 * Whether the process is running inside GitHub Actions. Single source for the
 * `GITHUB_ACTIONS` runtime signal so every consumer interprets it identically.
 * Reads `process.env` directly so the build-time `process.env.GITHUB_ACTIONS`
 * define keeps controlling it (e.g. forced off in this package's own tests).
 */
export const isGithubActions = (): boolean =>
  process.env.GITHUB_ACTIONS === 'true';

/**
 * Reporters enabled by default. Under GitHub Actions the `github-actions`
 * reporter is added so failures surface as CI annotations. Takes the flag as a
 * parameter (pure) so the selection is unit-testable without mutating env or
 * fighting the build-time `GITHUB_ACTIONS` define.
 */
export const getDefaultReporters = (
  githubActions: boolean = isGithubActions(),
): BuiltInReporterNames[] =>
  githubActions ? ['default', 'github-actions'] : ['default'];

const getDefaultBrowserHeadless = (): boolean =>
  isCI ||
  determineAgent().isAgent ||
  (process.platform === 'linux' &&
    !process.env.DISPLAY?.trim() &&
    !process.env.WAYLAND_DISPLAY?.trim());

const createDefaultConfig = (): NormalizedConfig => ({
  root: process.cwd(),
  name: 'rstest',
  include: ['**/*.{test,spec}.?(c|m)[jt]s?(x)'],
  exclude: {
    patterns: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.{idea,git,cache,output,temp}/**',
    ],
    override: false,
  },
  setupFiles: [],
  globalSetup: [],
  includeSource: [],
  forceRerunTriggers: DEFAULT_FORCE_RERUN_TRIGGERS,
  pool: {
    type: 'forks',
  },
  isolate: true,
  globals: false,
  passWithNoTests: false,
  allowOnly: !isCI,
  onlyFailures: false,
  update: false,
  testTimeout: DEFAULT_TEST_TIMEOUT,
  hookTimeout: 10_000,
  sequence: { hooks: 'stack', setupFiles: 'list' },
  teardownTimeout: 10_000,
  testEnvironment: {
    name: 'node',
  },
  output: {
    distPath: {
      root: TEMP_RSTEST_OUTPUT_DIR,
    },
  },
  retry: 0,
  repeats: 0,
  reporters: getDefaultReporters(),
  clearMocks: false,
  resetMocks: false,
  restoreMocks: false,
  slowTestThreshold: 300,
  unstubGlobals: false,
  unstubEnvs: false,
  maxConcurrency: 5,
  printConsoleTrace: false,
  disableConsoleIntercept: false,
  silent: false,
  snapshotFormat: {
    printShadowRoot: false,
  },
  expect: {
    poll: {
      interval: 50,
      timeout: DEFAULT_EXPECT_POLL_TIMEOUT,
    },
  },
  env: {},
  hideSkippedTests: false,
  hideSkippedTestFiles: false,
  logHeapUsage: false,
  detectAsyncLeaks: false,
  bail: 0,
  includeTaskLocation: false,
  federation: false,
  browser: {
    enabled: false,
    provider: 'playwright',
    headless: getDefaultBrowserHeadless(),
    screenshotFailures: getDefaultBrowserHeadless(),
    strictPort: false,
    providerOptions: {},
  },
  coverage: {
    exclude: [
      '**/node_modules/**',
      '**/__tests__/**',
      '**/__mocks__/**',
      '**/*.d.ts',
      // This option accepts an array of wax(https://crates.io/crates/wax)-compatible glob patterns
      // not support `?()`: '**/*.{test,spec}.?(c|m)[jt]s?(x)',
      '**/*.{test,spec}.[jt]s',
      '**/*.{test,spec}.[cm][jt]s',
      '**/*.{test,spec}.[jt]sx',
      '**/*.{test,spec}.[cm][jt]sx',
    ],
    enabled: false,
    changed: undefined,
    provider: 'istanbul',
    reporters: ['text', 'html', 'clover', 'json'],
    reportsDirectory: './coverage',
    clean: true,
    reportOnFailure: false,
    allowExternal: false,
  },
});

type RawBrowserFields = Pick<
  InternalNormalizedBrowserModeConfig,
  'instances' | 'cliInstances'
>;

const rawBrowserFields = (
  browser: InternalResolvedRstestConfig['browser'],
): RawBrowserFields => {
  const { instances, cliInstances } = browser ?? {};
  return {
    ...(instances === undefined ? {} : { instances }),
    ...(cliInstances === undefined ? {} : { cliInstances }),
  };
};

export const withDefaultConfig = (
  config: InternalResolvedRstestConfig,
): InternalNormalizedConfig => {
  const defaults = createDefaultConfig();
  const merged = mergeRstestConfig(
    defaults,
    config,
  ) as InternalNormalizedConfig;

  merged.retry = sanitizeRetryConfig(merged.retry) ?? 0;

  const outputDistPathRoot = getOutputDistPathRoot(merged.output?.distPath);
  merged.output.distPath = {
    root: formatRootStr(outputDistPathRoot, merged.root),
  };

  if (merged.performance?.buildCache) {
    merged.performance.buildCache = normalizeBuildCache({
      buildCache: merged.performance.buildCache,
      root: merged.root,
      tsconfigPaths: merged.source?.tsconfigPath
        ? [merged.source.tsconfigPath]
        : [],
      coverageEnabled: merged.coverage?.enabled,
      coverageProvider: merged.coverage?.provider,
      outputDistPathRoot: merged.output.distPath.root,
    });
  }

  merged.exclude.patterns.push(
    getTempRstestOutputDirGlob(merged.output?.distPath?.root),
  );

  const reportsDirectory = formatRootStr(
    merged.coverage.reportsDirectory,
    merged.root,
  );
  merged.coverage.reportsDirectory = isAbsolute(reportsDirectory)
    ? reportsDirectory
    : resolve(merged.root, reportsDirectory);

  merged.testEnvironment =
    typeof config.testEnvironment === 'string'
      ? {
          name: config.testEnvironment,
        }
      : merged.testEnvironment;

  const browserHeadless = merged.browser?.headless ?? defaults.browser.headless;
  merged.browser = {
    enabled: merged.browser?.enabled ?? false,
    provider: merged.browser?.provider ?? 'playwright',
    headless: browserHeadless,
    screenshotFailures: config.browser?.screenshotFailures ?? browserHeadless,
    port: merged.browser?.port,
    strictPort: merged.browser?.strictPort ?? false,
    viewport: merged.browser?.viewport,
    providerOptions: merged.browser?.providerOptions ?? {},
    ...(merged.browser?.expect === undefined
      ? {}
      : { expect: merged.browser.expect }),
    ...(merged.browser?.commands === undefined
      ? {}
      : { commands: merged.browser.commands }),
    // Raw user-layer values: only `@rstest/browser` resolves them.
    ...rawBrowserFields(config.browser),
  };

  return {
    ...merged,
    include: merged.include.map((p) => formatRootStr(p, merged.root)),
    exclude: {
      ...merged.exclude,
      patterns: merged.exclude.patterns.map((p) =>
        formatRootStr(p, merged.root),
      ),
    },
    setupFiles: merged.setupFiles.map((p) => formatRootStr(p, merged.root)),
    globalSetup: merged.globalSetup.map((p) => formatRootStr(p, merged.root)),
    includeSource: merged.includeSource.map((p) =>
      formatRootStr(p, merged.root),
    ),
    forceRerunTriggers: merged.forceRerunTriggers.map((p) =>
      formatRootStr(p, merged.root),
    ),
  };
};
