import { existsSync } from 'node:fs';
import { join } from 'pathe';
import type {
  EnvironmentConfig,
  RsbuildConfig,
  RsbuildInstance,
} from '@rsbuild/core';
import {
  clonePlainConfig,
  mergeRstestConfig,
  sanitizeRetryConfig,
} from '../../config';
import type {
  EnvironmentWithOptions,
  InternalContext,
  InternalProjectContext,
  ModifyRstestConfigCallback,
  NormalizedConfig,
  NormalizedProjectConfig,
  RstestExposeAPI,
} from '../../types';
import {
  castArray,
  ENV,
  formatRootStr,
  getAbsolutePath,
  getDefaultBuildCacheDir,
  getOutputDistPathRoot,
  getTempRstestOutputDirGlob,
  isDefaultBuildCache,
  isPlainObject,
  normalizeBuildCache,
  TS_CONFIG_FILE,
} from '../../utils';

type RstestEnvironmentConfig = EnvironmentConfig & Pick<RsbuildConfig, 'root'>;

type InitModifyRstestConfigHooksOptions = {
  onModifyRstestConfigApplied?: () => Promise<void>;
  onRsbuildConfigResolved?: (applied: boolean) => Promise<void>;
  getEnvironmentConfig?: (
    project: InternalProjectContext,
  ) => RstestEnvironmentConfig;
  appliedEnvironmentNames?: Set<string>;
  /**
   * Compile a browser project's globalSetup for Node. `getRstestConfig()` reports
   * `browser.enabled: false` so plugins pick their Node behavior. Unlike
   * `appliedEnvironmentNames` (which skips a replay), callbacks are replayed on a
   * clone and only `federation` is written back: discovery already applied them to
   * the project, so replaying appends or relative roots would apply them twice.
   */
  nodeGlobalSetupCompile?: boolean;
};

type NormalizedProjectConfigWithDistPath = NormalizedProjectConfig & {
  output?: NormalizedProjectConfig['output'] & {
    distPath?: NormalizedConfig['output']['distPath'];
  };
};

type MutableProjectConfigRuntimeShape = NormalizedProjectConfigWithDistPath &
  Record<string, unknown>;

type ForbiddenModifyRstestConfigPath = {
  path: string;
  get: (config: MutableProjectConfigRuntimeShape) => unknown;
};

// Keep runtime guards focused on a few high-risk fields that would change
// project identity or execution model in ways this hook cannot safely rewire.
// The remaining project-scoped fields are left to merge + normalization rather
// than maintaining a brittle allowlist for every possible config key.
const forbiddenModifyRstestConfigPaths: ForbiddenModifyRstestConfigPath[] = [
  {
    path: 'browser.enabled',
    get: (config) => config.browser?.enabled,
  },
  {
    path: 'browser.provider',
    get: (config) => config.browser?.provider,
  },
  {
    path: 'browser.instances',
    get: (config) => config.browser?.instances,
  },
  {
    path: 'browser.headless',
    get: (config) => config.browser?.headless,
  },
  {
    path: 'browser.port',
    get: (config) => config.browser?.port,
  },
  {
    path: 'browser.strictPort',
    get: (config) => config.browser?.strictPort,
  },
  {
    path: 'browser.providerOptions',
    get: (config) => config.browser?.providerOptions,
  },
  {
    path: 'browser.commands',
    get: (config) => config.browser?.commands,
  },
  {
    path: 'name',
    get: (config) => config.name,
  },
  {
    path: 'coverage',
    get: (config) => config.coverage,
  },
  {
    path: 'isolate',
    get: (config) => config.isolate,
  },
  {
    path: 'pool',
    get: (config) => config.pool,
  },
  {
    path: 'reporters',
    get: (config) => config.reporters,
  },
  {
    path: 'teardownTimeout',
    get: (config) => config.teardownTimeout,
  },
  {
    path: 'update',
    get: (config) => config.update,
  },
  {
    path: 'forceRerunTriggers',
    get: (config) => config.forceRerunTriggers,
  },
  {
    path: 'sequence.sequencer',
    get: (config) => config.sequence?.sequencer,
  },
  {
    path: 'shard',
    get: (config) => config.shard,
  },
  {
    path: 'output.distPath',
    get: (config) => config.output?.distPath,
  },
  {
    path: 'plugins',
    get: (config) => config.plugins,
  },
  {
    path: 'extends',
    get: (config) => config.extends,
  },
  {
    path: 'projects',
    get: (config) => config.projects,
  },
];

const isConfigValueEqual = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) {
    return true;
  }

  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length &&
      left.every((item, index) => isConfigValueEqual(item, right[index]))
    );
  }

  if (isPlainObject(left) && isPlainObject(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);

    return (
      leftKeys.length === rightKeys.length &&
      leftKeys.every(
        (key) =>
          Object.prototype.hasOwnProperty.call(right, key) &&
          isConfigValueEqual(left[key], right[key]),
      )
    );
  }

  return false;
};

const getImmutableConfigChangeError = (key: string): Error => {
  if (key === 'browser.enabled') {
    return new Error(
      'Cannot modify `browser.enabled` in `modifyRstestConfig`. Configure Browser Mode in the Rstest project config instead.',
    );
  }

  if (key === 'name') {
    return new Error(
      'Cannot modify `name` in `modifyRstestConfig`. Configure the project name in the Rstest config instead.',
    );
  }

  return new Error(
    `Cannot modify \`${key}\` in \`modifyRstestConfig\`. Configure this option in the Rstest config instead.`,
  );
};

const getConfigKeys = (
  previousConfig: NormalizedProjectConfig,
  currentConfig: NormalizedProjectConfig,
): Array<keyof NormalizedProjectConfig> => {
  return Array.from(
    new Set([...Object.keys(previousConfig), ...Object.keys(currentConfig)]),
  ) as Array<keyof NormalizedProjectConfig>;
};

const preservePartialOutputDistPath = (
  previousConfig: NormalizedProjectConfig,
  currentConfig: NormalizedProjectConfig,
): void => {
  const currentOutput = currentConfig.output as
    ({ distPath?: unknown } & Record<string, unknown>) | undefined;
  if (
    !currentOutput ||
    Object.prototype.hasOwnProperty.call(currentOutput, 'distPath')
  ) {
    return;
  }

  const previousOutput = previousConfig.output as
    { distPath?: unknown } | undefined;
  if (previousOutput?.distPath) {
    currentOutput.distPath = previousOutput.distPath;
  }
};

const assertForbiddenConfigFields = (
  previousConfig: NormalizedProjectConfig,
  currentConfig: NormalizedProjectConfig,
): void => {
  const previousRuntimeConfig =
    previousConfig as MutableProjectConfigRuntimeShape;
  const currentRuntimeConfig =
    currentConfig as MutableProjectConfigRuntimeShape;

  for (const { path, get } of forbiddenModifyRstestConfigPaths) {
    if (
      !isConfigValueEqual(get(previousRuntimeConfig), get(currentRuntimeConfig))
    ) {
      throw getImmutableConfigChangeError(path);
    }
  }
};

const createMutableConfigOverrides = (
  previousConfig: NormalizedProjectConfig,
  currentConfig: NormalizedProjectConfig,
): Partial<NormalizedProjectConfig> => {
  const overrides: Partial<NormalizedProjectConfig> = {};

  for (const key of getConfigKeys(previousConfig, currentConfig)) {
    if (isConfigValueEqual(currentConfig[key], previousConfig[key])) {
      continue;
    }

    Object.assign(overrides, { [key]: currentConfig[key] });
  }

  return overrides;
};

const arrayReplacementKeys = [
  'setupFiles',
  'globalSetup',
  'includeSource',
] satisfies Array<keyof NormalizedProjectConfig>;

const normalizeRootPath = (root: string, baseRoot: string): string =>
  getAbsolutePath(baseRoot, formatRootStr(root, baseRoot));

const formatRootPatterns = (patterns: string[], root: string): string[] =>
  patterns.map((pattern) => formatRootStr(pattern, root));

const shouldRefreshDefaultBuildCacheRoot = (
  buildCache: NonNullable<NormalizedProjectConfig['performance']>['buildCache'],
  previousRoot: string,
  environmentName: string,
): boolean => {
  if (!buildCache) {
    return false;
  }

  if (buildCache === true) {
    return true;
  }

  const defaultCacheDir = getDefaultBuildCacheDir(environmentName);
  const previousDefaultCachePath = join(previousRoot, defaultCacheDir);

  return (
    isDefaultBuildCache(buildCache) ||
    buildCache.cacheDirectory === previousDefaultCachePath
  );
};

const normalizeRootDerivedConfigFields = (
  config: NormalizedProjectConfig,
  previousConfig: NormalizedProjectConfig,
  environmentName: string,
): void => {
  const root = config.root;
  if (!root || root === previousConfig.root) {
    return;
  }

  config.source ??= {};
  const previousTsconfigPath = previousConfig.source?.tsconfigPath;
  const currentTsconfigPath = config.source.tsconfigPath;
  const previousDefaultTsconfigPath = join(previousConfig.root, TS_CONFIG_FILE);
  if (
    !currentTsconfigPath ||
    (currentTsconfigPath === previousTsconfigPath &&
      (!previousTsconfigPath ||
        previousTsconfigPath === previousDefaultTsconfigPath))
  ) {
    const tsconfigPath = join(root, TS_CONFIG_FILE);
    config.source.tsconfigPath = existsSync(tsconfigPath)
      ? tsconfigPath
      : undefined;
  }

  if (
    shouldRefreshDefaultBuildCacheRoot(
      config.performance?.buildCache,
      previousConfig.root,
      environmentName,
    )
  ) {
    config.performance ??= {};
    config.performance.buildCache = true;
  }
};

const normalizeMutableConfigFields = (
  config: NormalizedProjectConfig,
  previousConfig: NormalizedProjectConfig,
  environmentName: string,
  context: InternalContext,
  configFilePath: string | undefined,
): void => {
  const configWithDistPath = config as NormalizedProjectConfigWithDistPath;
  const previousConfigWithDistPath =
    previousConfig as NormalizedProjectConfigWithDistPath;

  if (config.root) {
    config.root = normalizeRootPath(config.root, previousConfig.root);
  }
  if (config.source?.tsconfigPath) {
    config.source.tsconfigPath = getAbsolutePath(
      config.root,
      config.source.tsconfigPath,
    );
  }
  normalizeRootDerivedConfigFields(config, previousConfig, environmentName);

  config.include = formatRootPatterns(config.include ?? [], config.root);
  config.setupFiles = formatRootPatterns(
    castArray(config.setupFiles),
    config.root,
  );
  config.globalSetup = formatRootPatterns(
    castArray(config.globalSetup),
    config.root,
  );
  config.includeSource = formatRootPatterns(
    config.includeSource ?? [],
    config.root,
  );
  config.exclude ??= {
    patterns: [],
    override: false,
  };
  config.exclude.patterns = formatRootPatterns(
    config.exclude.patterns,
    config.root,
  );

  const outputDistPathRoot = getOutputDistPathRoot(
    configWithDistPath.output?.distPath,
  );
  const previousOutputDistPathRoot = getOutputDistPathRoot(
    previousConfigWithDistPath.output?.distPath,
  );
  if (
    configWithDistPath.output?.distPath ||
    previousConfigWithDistPath.output?.distPath
  ) {
    config.output ??= {};
    configWithDistPath.output!.distPath = {
      root: formatRootStr(outputDistPathRoot, config.root),
    };
  }

  if (typeof config.testEnvironment === 'string') {
    config.testEnvironment = {
      name: config.testEnvironment,
    } satisfies EnvironmentWithOptions;
  }

  config.retry = sanitizeRetryConfig(config.retry) ?? 0;

  const buildCache = config.performance?.buildCache;
  if (buildCache) {
    config.performance ??= {};
    config.performance.buildCache = normalizeBuildCache({
      buildCache,
      root: config.root,
      configFilePath: configFilePath ?? context.configFilePath,
      tsconfigPaths: config.source?.tsconfigPath
        ? [config.source.tsconfigPath]
        : [],
      command: context.command,
      environmentName,
      browserEnabled: config.browser.enabled,
      coverageEnabled: config.coverage?.enabled,
      coverageProvider: config.coverage?.provider,
      outputDistPathRoot: context.normalizedConfig.output.distPath.root,
      assumeNormalized: true,
    });
  }

  const previousTempOutputGlob = getTempRstestOutputDirGlob(
    previousOutputDistPathRoot,
  );
  const tempOutputGlob = getTempRstestOutputDirGlob(
    configWithDistPath.output?.distPath?.root ?? outputDistPathRoot,
  );
  config.exclude.patterns = Array.from(
    new Set([
      ...config.exclude.patterns.filter(
        (pattern) => pattern !== previousTempOutputGlob,
      ),
      tempOutputGlob,
    ]),
  );
};

const syncProjectDerivedFields = (project: InternalProjectContext): void => {
  project.rootPath = project.normalizedConfig.root || project.rootPath;
  project.outputModule = project.normalizedConfig.federation
    ? false
    : (project.normalizedConfig.output?.module ??
      process.env[ENV.OUTPUT_MODULE] !== 'false');
};

const isUserRstestConfigPlugin = (plugin: unknown): boolean => {
  if (!plugin) {
    return false;
  }

  if (Array.isArray(plugin)) {
    return plugin.some(isUserRstestConfigPlugin);
  }

  if (typeof plugin === 'object') {
    const name = 'name' in plugin ? plugin.name : undefined;
    return name !== 'rstest:browser-user-config';
  }

  return true;
};

export const getUserRstestConfigPluginProjects = (
  projects: InternalProjectContext[],
): InternalProjectContext[] =>
  projects.filter((project) =>
    project.normalizedConfig.plugins?.some(isUserRstestConfigPlugin),
  );

export const hasUserRstestConfigPlugins = (
  projects: InternalProjectContext[],
): boolean => getUserRstestConfigPluginProjects(projects).length > 0;

const applyModifyRstestConfig = async (
  config: NormalizedProjectConfig,
  context: InternalContext,
  project: InternalProjectContext,
  callbacks: ModifyRstestConfigCallback[],
): Promise<NormalizedProjectConfig> => {
  let currentConfig = config;

  for (const callback of callbacks) {
    const previousConfig = clonePlainConfig(currentConfig);
    const result = await callback(currentConfig);

    preservePartialOutputDistPath(previousConfig, currentConfig);
    assertForbiddenConfigFields(previousConfig, currentConfig);

    const mutatedOverrides = result
      ? undefined
      : createMutableConfigOverrides(previousConfig, currentConfig);
    const overrides = result ?? mutatedOverrides!;
    const arrayOverrides: Partial<NormalizedProjectConfig> = {};
    for (const key of arrayReplacementKeys) {
      if (key in overrides) {
        Object.assign(arrayOverrides, { [key]: overrides[key] });
      }
    }
    const mergeOverrides = {
      ...overrides,
    };
    for (const key of arrayReplacementKeys) {
      if (key in arrayOverrides) {
        Object.assign(mergeOverrides, { [key]: undefined });
      }
    }

    currentConfig = mergeRstestConfig(
      previousConfig,
      mergeOverrides,
    ) as NormalizedProjectConfig;
    Object.assign(currentConfig, arrayOverrides);
    normalizeMutableConfigFields(
      currentConfig,
      previousConfig,
      project.environmentName,
      context,
      project.configFilePath,
    );
    assertForbiddenConfigFields(previousConfig, currentConfig);
  }

  return currentConfig;
};

const applyProjectModifyRstestConfig = async (
  context: InternalContext,
  project: InternalProjectContext,
  callbacks: ModifyRstestConfigCallback[] | undefined,
  nodeGlobalSetupCompile: boolean,
): Promise<void> => {
  if (!callbacks?.length) {
    return;
  }

  const modifiedConfig = await applyModifyRstestConfig(
    nodeGlobalSetupCompile
      ? clonePlainConfig(project.normalizedConfig)
      : project.normalizedConfig,
    context,
    project,
    callbacks,
  );
  if (nodeGlobalSetupCompile) {
    project.normalizedConfig.federation = modifiedConfig.federation;
  } else {
    Object.assign(project.normalizedConfig, modifiedConfig);
  }
  syncProjectDerivedFields(project);
};

export const getRsbuildEnvironmentConfig = (
  project: InternalProjectContext,
): RstestEnvironmentConfig => ({
  plugins: project.normalizedConfig.plugins,
  root: project.rootPath,
  output: {
    target: 'node' as const,
  },
});

export const buildRsbuildEnvironments = <T>(
  projects: readonly InternalProjectContext[],
  getEnvironmentConfig: (project: InternalProjectContext) => T,
): Record<string, T> => {
  const environments = new Map<string, T>();
  for (const project of projects) {
    // Reject duplicate keys rather than silently collapsing two projects into
    // one Rsbuild environment.
    if (environments.has(project.environmentName)) {
      throw new Error(
        `Duplicate Rsbuild environment name "${project.environmentName}" for project "${project.name}".`,
      );
    }
    environments.set(project.environmentName, getEnvironmentConfig(project));
  }
  return Object.fromEntries(environments);
};

const createRstestExposeAPI = (
  context: InternalContext,
  project: InternalProjectContext,
  modifyRstestConfigCallbacks: Map<string, ModifyRstestConfigCallback[]>,
  nodeGlobalSetupCompile: boolean,
): RstestExposeAPI => ({
  getRstestConfig: () => {
    const { cliInstances: _cliInstances, ...browser } =
      project.normalizedConfig.browser;
    return clonePlainConfig({
      ...project.normalizedConfig,
      browser: {
        ...browser,
        enabled: nodeGlobalSetupCompile ? false : browser.enabled,
      },
      projects: context.originalConfig.projects,
      pool: context.normalizedConfig.pool,
      reporters: context.normalizedConfig.reporters,
      isolate: context.normalizedConfig.isolate,
      teardownTimeout: context.normalizedConfig.teardownTimeout,
      coverage: context.normalizedConfig.coverage,
      resolveSnapshotPath: context.normalizedConfig.resolveSnapshotPath,
      onConsoleLog: context.normalizedConfig.onConsoleLog,
      bail: context.normalizedConfig.bail,
      update: context.normalizedConfig.update,
      onlyFailures: context.normalizedConfig.onlyFailures,
      passWithNoTests: context.normalizedConfig.passWithNoTests,
      forceRerunTriggers: Array.from(
        new Set([
          ...context.normalizedConfig.forceRerunTriggers,
          ...project.normalizedConfig.forceRerunTriggers,
        ]),
      ),
      ...(context.normalizedConfig.sequence.sequencer && {
        sequence: {
          ...project.normalizedConfig.sequence,
          sequencer: context.normalizedConfig.sequence.sequencer,
        },
      }),
      shard: context.normalizedConfig.shard,
      output: {
        ...project.normalizedConfig.output,
        distPath: context.normalizedConfig.output.distPath,
      },
    });
  },
  modifyRstestConfig: (callback) => {
    const callbacks =
      modifyRstestConfigCallbacks.get(project.environmentName) ?? [];
    callbacks.push(callback);
    modifyRstestConfigCallbacks.set(project.environmentName, callbacks);
  },
});

export const initModifyRstestConfigHooks = (
  context: InternalContext,
  rsbuildInstance: RsbuildInstance,
  projects: InternalProjectContext[],
  exposeProjects: InternalProjectContext[] = projects,
  options: InitModifyRstestConfigHooksOptions = {},
): void => {
  const {
    getEnvironmentConfig = getRsbuildEnvironmentConfig,
    onModifyRstestConfigApplied,
    onRsbuildConfigResolved,
    appliedEnvironmentNames = new Set<string>(),
    nodeGlobalSetupCompile = false,
  } = options;
  const modifyRstestConfigCallbacks = new Map<
    string,
    ModifyRstestConfigCallback[]
  >();
  const applyModifyRstestConfigCallbacks = async (): Promise<boolean> => {
    let applied = false;

    for (const project of exposeProjects) {
      if (appliedEnvironmentNames.has(project.environmentName)) {
        continue;
      }
      const callbacks = modifyRstestConfigCallbacks.get(
        project.environmentName,
      );
      if (!callbacks?.length) {
        continue;
      }
      await applyProjectModifyRstestConfig(
        context,
        project,
        callbacks,
        nodeGlobalSetupCompile,
      );
      appliedEnvironmentNames.add(project.environmentName);
      applied = true;
    }

    return applied;
  };

  for (const project of exposeProjects) {
    rsbuildInstance.expose(
      'rstest',
      createRstestExposeAPI(
        context,
        project,
        modifyRstestConfigCallbacks,
        nodeGlobalSetupCompile,
      ),
      {
        environment: project.environmentName,
      },
    );
  }

  rsbuildInstance.modifyRsbuildConfig({
    order: 'pre',
    handler: async (config) => {
      const applied = await applyModifyRstestConfigCallbacks();
      if (applied) {
        await onModifyRstestConfigApplied?.();
      }
      await onRsbuildConfigResolved?.(applied);

      return {
        ...config,
        environments: buildRsbuildEnvironments(projects, getEnvironmentConfig),
      };
    },
  });
};
