import { existsSync } from 'node:fs';
import path from 'node:path';
import { RspackCLI } from '@rspack/cli';
import { rspackVersion } from '@rspack/core';
import type {
  Configuration,
  MultiRspackOptions,
  RspackOptions,
  RuleSetLoaderWithOptions,
  RuleSetRule,
  RuleSetUseItem,
  SwcLoaderOptions,
} from '@rspack/core';
import type { ExtendConfig, ExtendConfigFn } from '@rstest/core';
import {
  applyModifyConfig,
  type BuildCacheOutput,
  resolveCacheDependency,
  resolveTestEnvironmentFromTarget,
} from '@rstest/core/internal/adapter';

type RspackConfig = RspackOptions | MultiRspackOptions;

type RspackConfigName = string;
type RspackCacheConfig = NonNullable<RspackOptions['cache']>;
type PersistentRspackCacheConfig = Extract<
  RspackCacheConfig,
  { type: 'persistent' }
>;
type CacheOutput = {
  buildCache: BuildCacheOutput;
  cacheLocation?: string;
};

const SWC_LOADER = 'builtin:swc-loader';
const DEFAULT_CONFIG_BASENAME = 'rspack.config';
const DEFAULT_EXTENSIONS = ['.js', '.ts', '.mjs', '.mts', '.cjs', '.cts'];
const [rspackMajor = 0, rspackMinor = 0, rspackPatch = 0] = rspackVersion
  .split('.')
  .map((part) => Number.parseInt(part, 10));
const SUPPORTS_DERIVED_CACHE_LOCATION =
  rspackMajor > 2 ||
  (rspackMajor === 2 &&
    (rspackMinor > 1 || (rspackMinor === 1 && rspackPatch >= 8)));

export interface WithRspackConfigOptions {
  /**
   * Working directory used to resolve config path.
   * @default process.cwd()
   */
  cwd?: string;
  /**
   * Path to rspack config file.
   * @default './rspack.config.ts'
   */
  configPath?: string;
  /**
   * Select named config when using multiple Rspack configs.
   */
  configName?: RspackConfigName;
  /**
   * Environment values passed to Rspack config function.
   */
  env?: Record<string, unknown> | string[];
  /**
   * `NODE_ENV` value used when loading config.
   */
  nodeEnv?: string;
  /**
   * Modify Rspack config before converting to rstest config.
   */
  modifyRspackConfig?: (config: RspackOptions) => RspackOptions | void;
}

const findDefaultConfig = (cwd: string): string | null => {
  const basePath = path.resolve(cwd, DEFAULT_CONFIG_BASENAME);
  for (const ext of DEFAULT_EXTENSIONS) {
    const candidate = `${basePath}${ext}`;
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
};

const isHtmlRspackPlugin = (plugin: unknown): boolean =>
  plugin && (plugin as { constructor?: { name?: string } }).constructor
    ? (plugin as { constructor: { name?: string } }).constructor.name ===
      'HtmlRspackPlugin'
    : false;

const isPersistentCacheConfig = (
  cache: RspackOptions['cache'],
): cache is PersistentRspackCacheConfig =>
  typeof cache === 'object' && cache?.type === 'persistent';

const getCacheRoot = (
  rspackConfig: RspackOptions,
  cwd?: string,
): string | undefined => {
  const { context } = rspackConfig;

  if (!context) {
    return cwd;
  }

  return path.isAbsolute(context)
    ? context
    : path.resolve(cwd ?? process.cwd(), context);
};

const updateCacheConfig = ({
  cache,
  configPath,
  root,
  rspackMode,
  rspackName,
}: {
  cache?: RspackOptions['cache'];
  configPath?: string;
  root?: string;
  rspackMode?: RspackOptions['mode'];
  rspackName?: RspackOptions['name'];
}): CacheOutput => {
  if (cache === undefined) {
    return { buildCache: undefined };
  }

  if (
    cache === false ||
    (typeof cache === 'object' && cache?.type === 'memory')
  ) {
    return { buildCache: false };
  }

  if (!isPersistentCacheConfig(cache)) {
    return { buildCache: undefined };
  }

  // Rspack resolves cache paths relative to the build `context` (root), so only
  // `root` is passed — never `configPath` — to keep the shared resolver's
  // context-based behavior.
  const buildDependencies = cache.buildDependencies?.map((dependency) =>
    resolveCacheDependency({
      dependency,
      root,
    }),
  );
  const nextBuildDependencies = configPath
    ? Array.from(
        new Set([...(buildDependencies || []), path.normalize(configPath)]),
      )
    : buildDependencies;
  const configuredStorageDirectory = cache.storage?.directory;
  const storageDirectory =
    configuredStorageDirectory !== undefined
      ? resolveCacheDependency({
          dependency: configuredStorageDirectory,
          root,
        })
      : path.resolve(root ?? process.cwd(), 'node_modules/.cache/rspack');
  const cacheName =
    cache.name ??
    `${rspackName ? `${rspackName}-` : ''}${rspackMode ?? 'production'}`;
  const cacheLocation = SUPPORTS_DERIVED_CACHE_LOCATION
    ? cache.storage?.location !== undefined
      ? resolveCacheDependency({
          dependency: cache.storage.location,
          root,
        })
      : path.resolve(storageDirectory, cacheName)
    : configuredStorageDirectory !== undefined
      ? storageDirectory
      : path.resolve(storageDirectory, cacheName);

  return {
    buildCache: {
      cacheDirectory: storageDirectory,
      cacheDigest: cache.version ? [cache.version] : undefined,
      buildDependencies: nextBuildDependencies,
    },
    cacheLocation,
  };
};

// A bare Node target gives SWC no version to infer from. Keep the compiler
// target intact for plugins and supply the default only on imported rules.
const withNodeSwcTarget = (
  item: RuleSetLoaderWithOptions,
): RuleSetLoaderWithOptions => {
  if (item.loader !== SWC_LOADER || typeof item.options === 'string') {
    return item;
  }
  const options: SwcLoaderOptions = item.options ?? {};
  if (options.jsc?.target !== undefined || options.env?.targets !== undefined) {
    return item;
  }
  return {
    ...item,
    options: {
      ...options,
      env: { ...options.env, targets: ['node >= 20'] },
    },
  };
};

const mapNodeUse = (item: RuleSetUseItem): RuleSetUseItem => {
  if (item === SWC_LOADER) {
    return withNodeSwcTarget({ loader: item });
  }
  return item && typeof item === 'object' ? withNodeSwcTarget(item) : item;
};

const mapNodeRule = (rule: RuleSetRule): RuleSetRule => {
  const next = { ...rule };
  for (const key of ['oneOf', 'rules'] as const) {
    if (next[key]) {
      next[key] = next[key].map((child) => child && mapNodeRule(child));
    }
  }
  if (next.loader) {
    return withNodeSwcTarget(next);
  }
  if (next.use && typeof next.use !== 'function') {
    next.use = Array.isArray(next.use)
      ? next.use.map(mapNodeUse)
      : mapNodeUse(next.use);
  }
  return next;
};

type RspackConfigMerger = (
  firstConfiguration: Configuration | Configuration[],
  ...configurations: Configuration[]
) => Configuration;

const buildRspackToolConfig = (
  rspackConfig: RspackOptions,
  cacheLocation?: string,
): ((
  config: Configuration,
  utils: { mergeConfig: RspackConfigMerger },
) => Configuration) => {
  const {
    amd,
    cache,
    devtool,
    experiments,
    externals,
    externalsPresets,
    externalsType,
    ignoreWarnings,
    incremental,
    infrastructureLogging,
    loader,
    module,
    optimization,
    output,
    plugins,
    resolve,
    resolveLoader,
    watchOptions,
  } = rspackConfig;

  const {
    alias,
    conditionNames: _conditionNames,
    extensions: _extensions,
    mainFields: _mainFields,
    tsConfig,
    ...rspackOnlyResolve
  } = resolve ?? {};
  const compilerResolve = {
    ...rspackOnlyResolve,
    ...(alias === false ? { alias } : {}),
  };
  const hasCompilerResolve = Object.keys(compilerResolve).length > 0;

  return (config, { mergeConfig }): Configuration => {
    const nextConfig = mergeConfig(config, {
      ...(amd !== undefined ? { amd } : {}),
      ...(externals !== undefined ? { externals } : {}),
      ...(externalsType !== undefined ? { externalsType } : {}),
      ...(ignoreWarnings !== undefined ? { ignoreWarnings } : {}),
      ...(incremental !== undefined ? { incremental } : {}),
      ...(infrastructureLogging !== undefined ? { infrastructureLogging } : {}),
      ...(loader !== undefined ? { loader } : {}),
      ...(hasCompilerResolve ? { resolve: compilerResolve } : {}),
      ...(resolveLoader !== undefined ? { resolveLoader } : {}),
    });

    // Module rules: concatenate user's rules with base rules
    if (module) {
      const baseModule = config.module || {};
      const merged = { ...baseModule, ...module };
      if (baseModule.rules || module.rules) {
        let rules = module.rules ?? [];
        if (config.target === 'node' || config.target === 'async-node') {
          rules = rules.map((rule) =>
            rule && rule !== '...' ? mapNodeRule(rule) : rule,
          );
        }
        merged.rules = [...(baseModule.rules ?? []), ...rules];
      }
      nextConfig.module = merged;
    }

    if (tsConfig !== undefined) {
      nextConfig.resolve ??= {};
      nextConfig.resolve.tsConfig = tsConfig;
    }

    // Plugins: filter out HtmlRspackPlugin (rsbuild manages HTML)
    if (plugins?.length) {
      const filteredPlugins = plugins.filter(
        (plugin) => plugin && !isHtmlRspackPlugin(plugin),
      );
      nextConfig.plugins = [...(config.plugins || []), ...filteredPlugins];
    }

    // Merge remaining rspack-only properties
    if (experiments) {
      nextConfig.experiments = {
        ...(config.experiments || {}),
        ...experiments,
      };
    }

    if (optimization) {
      nextConfig.optimization = {
        ...(config.optimization || {}),
        ...optimization,
      };
    }

    if (output) {
      const baseOutput = config.output || {};
      // Test entries use Rstest's bundle/chunk format and its resolved output.module.
      // The application's module setting is already mapped in toRstestConfig.
      const {
        chunkFormat: _chunkFormat,
        chunkLoading: _chunkLoading,
        enabledLibraryTypes: _enabledLibraryTypes,
        library: _library,
        module: _module,
        workerChunkLoading: _workerChunkLoading,
        ...testOutput
      } = output;
      const mergedOutput = { ...baseOutput, ...testOutput };
      // Preserve rstest's output path
      if (baseOutput.path) {
        mergedOutput.path = baseOutput.path;
      }
      nextConfig.output = mergedOutput;
    }

    if (devtool !== undefined) {
      nextConfig.devtool = devtool;
    }

    if (watchOptions) {
      nextConfig.watchOptions = {
        ...(config.watchOptions || {}),
        ...watchOptions,
      };
    }

    if (externalsPresets) {
      nextConfig.externalsPresets = {
        ...(config.externalsPresets || {}),
        ...externalsPresets,
      };
    }

    if (
      isPersistentCacheConfig(cache) &&
      cacheLocation !== undefined &&
      isPersistentCacheConfig(nextConfig.cache)
    ) {
      nextConfig.cache = {
        ...nextConfig.cache,
        storage: {
          ...(nextConfig.cache.storage ?? { type: 'filesystem' }),
          location: cacheLocation,
        },
      };
    } else if (cache !== undefined && !isPersistentCacheConfig(cache)) {
      nextConfig.cache = cache;
    }

    return nextConfig;
  };
};

const selectRspackConfig = (
  config: RspackConfig,
  configName?: string,
): RspackOptions => {
  const configs = Array.isArray(config) ? config : [config];

  if (configs.length === 0) {
    throw new Error('No Rspack configuration found.');
  }

  if (!configName) {
    return configs[0] || {};
  }

  const found = configs.find((item) => item?.name === configName);
  if (!found) {
    throw new Error(
      `Configuration with the name "${configName}" was not found.`,
    );
  }
  return found;
};

const resolveConfigPath = (cwd: string, configPath?: string): string | null => {
  if (configPath) {
    return path.isAbsolute(configPath)
      ? configPath
      : path.resolve(cwd, configPath);
  }
  return findDefaultConfig(cwd);
};

const loadRspackConfig = async (
  options: WithRspackConfigOptions,
): Promise<{ config: RspackConfig; configFile: string } | null> => {
  const cwd = options.cwd ?? process.cwd();
  const configFile = resolveConfigPath(cwd, options.configPath);

  if (!configFile || !existsSync(configFile)) {
    return null;
  }

  const cli = new RspackCLI();
  const { config } = await cli.loadConfig({
    config: configFile,
    env: options.env,
    nodeEnv: options.nodeEnv,
  });

  return {
    config: config as RspackConfig,
    configFile,
  };
};

export function toRstestConfig({
  rspackConfig,
  configName,
  configPath,
  cwd,
  modifyRspackConfig,
}: {
  rspackConfig: RspackOptions;
  configName?: RspackConfigName;
  configPath?: string;
  cwd?: string;
  modifyRspackConfig?: (config: RspackOptions) => RspackOptions | void;
}): ExtendConfig {
  const finalConfig = applyModifyConfig(rspackConfig, modifyRspackConfig);

  const testEnvironment = resolveTestEnvironmentFromTarget(finalConfig.target);

  const resolve: NonNullable<ExtendConfig['resolve']> = {};
  if (finalConfig.resolve?.alias !== false) {
    resolve.alias = finalConfig.resolve?.alias;
  }
  resolve.conditionNames = finalConfig.resolve?.conditionNames;
  resolve.extensions = finalConfig.resolve?.extensions;
  resolve.mainFields = finalConfig.resolve?.mainFields;
  const hasRstestResolve = Object.values(resolve).some(
    (value) => value !== undefined,
  );

  // Extract output.module — the only rspack output property supported by rstest
  const outputModule = finalConfig.output?.module;
  const output =
    outputModule !== undefined ? { module: outputModule } : undefined;

  const { buildCache, cacheLocation } = updateCacheConfig({
    cache: finalConfig.cache,
    configPath,
    root: getCacheRoot(finalConfig, cwd),
    rspackMode: finalConfig.mode,
    rspackName: finalConfig.name,
  });

  // Extract tsconfigPath from rspack's resolve.tsConfig
  const tsConfig = finalConfig.resolve?.tsConfig;
  const tsconfigPath =
    typeof tsConfig === 'string' ? tsConfig : tsConfig?.configFile;
  const source = tsconfigPath ? { tsconfigPath } : undefined;

  return {
    name: configName ?? finalConfig.name,
    ...(output ? { output } : {}),
    ...(source ? { source } : {}),
    ...(hasRstestResolve ? { resolve } : {}),
    forceRerunTriggers: configPath ? [path.normalize(configPath)] : undefined,
    performance: {
      buildCache,
    },
    plugins: [
      {
        name: 'remove-rsbuild-css',
        remove: ['rsbuild:css', 'rsbuild:less', 'rsbuild:sass'],
        setup: () => {},
      },
    ],
    tools: {
      rspack: buildRspackToolConfig(finalConfig, cacheLocation),
    } as ExtendConfig['tools'],
    testEnvironment,
  };
}

export function withRspackConfig(
  options: WithRspackConfigOptions = {},
): ExtendConfigFn {
  return async () => {
    const loaded = await loadRspackConfig(options);

    if (!loaded) {
      return {};
    }

    const { config, configFile } = loaded;
    const selectedConfig = selectRspackConfig(config, options.configName);
    const cwd = options.cwd ?? process.cwd();

    return toRstestConfig({
      rspackConfig: selectedConfig,
      configName: options.configName,
      configPath: configFile,
      cwd,
      modifyRspackConfig: options.modifyRspackConfig,
    });
  };
}
