import { existsSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import type { RsbuildInstance, RsbuildPlugin, Rspack } from '@rsbuild/core';
import { isAbsolute, normalize, relative, resolve } from 'pathe';
import { clonePlainConfig } from '../../config';
import type {
  InternalContext,
  InternalProjectContext,
  NormalizedProjectConfig,
} from '../../types';
import { getTestEntries, logger, normalizeExactPathMatch } from '../../utils';
import { prepareRsbuild } from '../build/rsbuild';
import {
  getUserRstestConfigPluginProjects,
  hasUserRstestConfigPlugins,
} from '../config/modifyRstestConfig';
import { createSetupFileState } from '../config/setupFileState';

type ProjectConfigSnapshot = {
  project: InternalProjectContext;
  normalizedConfig: NormalizedProjectConfig;
  rootPath: string;
  outputModule: boolean;
};

type GraphModule = Rspack.Module & {
  modules?: readonly GraphModule[];
};

const REEXPORT_SPECIFIER_TYPE = 'esm export import specifier';

const snapshotProjectConfigs = (
  projects: InternalProjectContext[],
): ProjectConfigSnapshot[] =>
  projects.map((project) => ({
    project,
    normalizedConfig: clonePlainConfig(project.normalizedConfig),
    rootPath: project.rootPath,
    outputModule: project.outputModule,
  }));

const restoreProjectConfigs = (snapshots: ProjectConfigSnapshot[]): void => {
  for (const {
    project,
    normalizedConfig,
    rootPath,
    outputModule,
  } of snapshots) {
    project.normalizedConfig = normalizedConfig;
    project.rootPath = rootPath;
    project.outputModule = outputModule;
  }
};

const stripSourceProtocol = (source: string): string => {
  if (source.startsWith('file://')) {
    const path = source.slice('file://'.length);
    // Windows file URLs look like file:///C:/path — strip only the leading slash
    // before the drive letter. On POSIX, keep the leading slash: /home/...
    return /^\/[a-zA-Z]:/.test(path) ? path.slice(1) : path;
  }
  return source.replace(/^[a-zA-Z]+:\/\//, '');
};

export const resolveStatsPathCandidate = ({
  candidate,
  projectRoot,
}: {
  candidate: string;
  projectRoot: string;
}): string | null => {
  let normalizedCandidate = stripSourceProtocol(candidate.trim());

  if (!normalizedCandidate) {
    return null;
  }

  const bangIndex = normalizedCandidate.lastIndexOf('!');
  if (bangIndex !== -1) {
    normalizedCandidate = normalizedCandidate.slice(bangIndex + 1);
  }

  if (
    normalizedCandidate.startsWith('builtin:') ||
    normalizedCandidate.startsWith('data:') ||
    normalizedCandidate.startsWith('webpack/') ||
    normalizedCandidate.startsWith('rspack/')
  ) {
    return null;
  }

  const queryIndex = normalizedCandidate.search(/[?#]/);
  if (queryIndex !== -1) {
    normalizedCandidate = normalizedCandidate.slice(0, queryIndex);
  }

  if (!normalizedCandidate) {
    return null;
  }

  return isAbsolute(normalizedCandidate)
    ? normalize(normalizedCandidate)
    : normalize(resolve(projectRoot, normalizedCandidate));
};

const declaresBuildInput = (
  module: GraphModule,
  sources: ReadonlySet<string>,
): boolean => {
  const { fileDependencies, missingDependencies } = module.buildInfo ?? {};

  for (const dependencies of [fileDependencies, missingDependencies]) {
    for (const dependency of dependencies ?? []) {
      if (sources.has(normalizeExactPathMatch(dependency))) {
        return true;
      }
    }
  }

  // Concatenation keeps loader metadata on inner modules while imports point at
  // the wrapper; keep walking inner modules in case a user hook re-enables it.
  return (module.modules ?? []).some((innerModule) =>
    declaresBuildInput(innerModule, sources),
  );
};

const buildExactSourcePaths = (
  sourceFilters: readonly string[],
  rootPath: string,
): Set<string> => {
  const exactSourcePaths = new Set<string>();
  for (const sourceFilter of sourceFilters) {
    exactSourcePaths.add(normalizeExactPathMatch(sourceFilter));
    exactSourcePaths.add(
      normalizeExactPathMatch(resolve(rootPath, sourceFilter)),
    );
  }
  return exactSourcePaths;
};

const matchesExactSourcePath = (
  filePath: string,
  rootPath: string,
  exactSourcePaths: ReadonlySet<string>,
): boolean =>
  exactSourcePaths.has(normalizeExactPathMatch(filePath)) ||
  exactSourcePaths.has(normalizeExactPathMatch(relative(rootPath, filePath)));

const collectReachableModulePaths = ({
  compilation,
  exactSourcePaths,
  buildInputSources,
  rootPath,
  projectRoot,
}: {
  compilation: Rspack.Compilation;
  exactSourcePaths: ReadonlySet<string>;
  buildInputSources: ReadonlySet<string>;
  rootPath: string;
  projectRoot: string;
}): Set<string> => {
  const modulePathCache = new Map<Rspack.Module, string | null>();
  const getModulePath = (mod: Rspack.Module): string | null => {
    const cached = modulePathCache.get(mod);
    if (cached !== undefined) {
      return cached;
    }
    // Synthetic modules (`ExternalModule`, `RuntimeModule`) return `undefined`
    // from `nameForCondition()`.
    const candidate = mod.nameForCondition?.();
    const resolved = candidate
      ? resolveStatsPathCandidate({ candidate, projectRoot })
      : null;
    modulePathCache.set(mod, resolved);
    return resolved;
  };

  const matchesSourceModule = (mod: GraphModule): boolean => {
    const filePath = getModulePath(mod);
    if (
      filePath &&
      matchesExactSourcePath(filePath, rootPath, exactSourcePaths)
    ) {
      return true;
    }
    return (mod.modules ?? []).some(matchesSourceModule);
  };

  const { moduleGraph } = compilation;
  const enclosingConcatModules = new Map<Rspack.Module, Rspack.Module[]>();
  const registerEnclosing = (wrapper: GraphModule): void => {
    for (const inner of wrapper.modules ?? []) {
      const wrappers = enclosingConcatModules.get(inner);
      if (wrappers) {
        wrappers.push(wrapper);
      } else {
        enclosingConcatModules.set(inner, [wrapper]);
      }
      if (inner.modules?.length) {
        registerEnclosing(inner);
      }
    }
  };

  const seedModules: Rspack.Module[] = [];
  for (const mod of compilation.modules) {
    registerEnclosing(mod);
    if (
      matchesSourceModule(mod) ||
      declaresBuildInput(mod, buildInputSources)
    ) {
      seedModules.push(mod);
    }
  }

  if (seedModules.length === 0) {
    return new Set();
  }

  const redirectedIncoming = new Map<
    Rspack.Module,
    Array<{ origin: Rspack.Module; isReexport: boolean }>
  >();

  // `sideEffects: false` redirects specifier imports past barrels directly to
  // leaves while keeping the immediate barrel on `conn.resolvedModule`.
  for (const mod of compilation.modules) {
    for (const conn of moduleGraph.getIncomingConnections(mod)) {
      const origin = conn.originModule;
      const resolved = conn.resolvedModule;
      if (!origin || !resolved || resolved === mod) {
        continue;
      }
      const isReexport = conn.dependency.type === REEXPORT_SPECIFIER_TYPE;
      // Under `usedExports: true`, bypassed outer barrels have inactive
      // re-export edges, so keep re-exports while filtering dead consumer
      // imports (e.g. `innerGraph`-pruned bindings).
      if (!isReexport && conn.getActiveState(undefined) === false) {
        continue;
      }
      const list = redirectedIncoming.get(resolved);
      if (list) {
        list.push({ origin, isReexport });
      } else {
        redirectedIncoming.set(resolved, [{ origin, isReexport }]);
      }
    }
  }

  const activeVisited = new Set<Rspack.Module>();
  const activeQueue: Rspack.Module[] = [];
  const enqueueActive = (mod: Rspack.Module): void => {
    if (activeVisited.has(mod)) {
      return;
    }
    activeVisited.add(mod);
    activeQueue.push(mod);
    // Redirected edges from a concatenated module can retain the inner
    // NormalModule as `originModule`; propagate to its enclosing wrapper.
    for (const wrapper of enclosingConcatModules.get(mod) ?? []) {
      enqueueActive(wrapper);
    }
  };

  for (const seed of seedModules) {
    enqueueActive(seed);
  }

  const bypassVisited = new Set<Rspack.Module>(seedModules);
  const bypassQueue: Rspack.Module[] = [...seedModules];
  for (let i = 0; i < bypassQueue.length; i++) {
    for (const { origin, isReexport } of redirectedIncoming.get(
      bypassQueue[i]!,
    ) ?? []) {
      enqueueActive(origin);
      // Only re-exporting barrels continue upward bypass propagation; keeping
      // non-reexport consumers out prevents leaking into unrelated re-exports
      // they may also expose.
      if (isReexport && !bypassVisited.has(origin)) {
        bypassVisited.add(origin);
        bypassQueue.push(origin);
      }
    }
  }

  // Emptied ESM barrels (`export {}`) have no exports to redirect, so walk
  // upward along direct and redirected re-export chains into `activeQueue`
  // only (never `bypassQueue`) to catch broken consumers without leaking
  // redirected siblings.
  const emptyVisited = new Set<Rspack.Module>();
  const emptyQueue: Rspack.Module[] = [];
  for (const seed of seedModules) {
    const provided = moduleGraph.getProvidedExports(seed);
    if (Array.isArray(provided) && provided.length === 0) {
      emptyVisited.add(seed);
      emptyQueue.push(seed);
    }
  }
  const visitEmptiedOrigin = (origin: Rspack.Module): void => {
    enqueueActive(origin);
    if (!emptyVisited.has(origin)) {
      emptyVisited.add(origin);
      emptyQueue.push(origin);
    }
  };
  for (let i = 0; i < emptyQueue.length; i++) {
    const mod = emptyQueue[i]!;
    for (const conn of moduleGraph.getIncomingConnections(mod)) {
      const origin = conn.originModule;
      if (origin && conn.dependency.type === REEXPORT_SPECIFIER_TYPE) {
        visitEmptiedOrigin(origin);
      }
    }
    for (const { origin, isReexport } of redirectedIncoming.get(mod) ?? []) {
      if (isReexport) {
        visitEmptiedOrigin(origin);
      }
    }
  }

  for (let i = 0; i < activeQueue.length; i++) {
    for (const conn of moduleGraph.getIncomingConnections(activeQueue[i]!)) {
      const origin = conn.originModule;
      if (
        !origin ||
        activeVisited.has(origin) ||
        conn.getActiveState(undefined) === false
      ) {
        continue;
      }
      enqueueActive(origin);
    }
  }

  const reachablePaths = new Set<string>();
  const addModulePaths = (mod: GraphModule): void => {
    const filePath = getModulePath(mod);
    if (filePath) {
      reachablePaths.add(normalizeExactPathMatch(filePath));
    }
    for (const inner of mod.modules ?? []) {
      addModulePaths(inner);
    }
  };

  for (const mod of activeVisited) {
    addModulePaths(mod);
  }

  return reachablePaths;
};

const collectProjectEntries = async (
  context: InternalContext,
): Promise<Map<string, Record<string, string>>> => {
  const entries = new Map<string, Record<string, string>>();

  await Promise.all(
    context.projects.map(async (project) => {
      const { include, exclude, includeSource, root } =
        project.normalizedConfig;

      entries.set(
        project.environmentName,
        await getTestEntries({
          include,
          exclude: exclude.patterns,
          includeSource,
          rootPath: context.rootPath,
          projectRoot: root,
          fileFilters: undefined,
        }),
      );
    }),
  );

  return entries;
};

const createRelatedBuildSafeguardsPlugin = (
  missingSources: readonly string[],
): RsbuildPlugin => ({
  name: 'rstest:related-build-safeguards',
  setup(api) {
    if (missingSources.length > 0) {
      // Register before user `tools.rspack` hooks so user-defined virtual
      // modules win over the empty analysis stub.
      api.modifyRspackConfig((rspackConfig, { rspack }) => {
        // Stub missing targets only in the analysis build so reverse import
        // edges survive; the real execution build still reads disk and fails
        // on broken imports.
        rspackConfig.plugins.push(
          new rspack.experiments.VirtualModulesPlugin(
            Object.fromEntries(missingSources.map((file) => [file, ''])),
          ),
        );
      });
    }

    api.modifyEnvironmentConfig({
      order: 'post',
      handler: (config, { mergeEnvironmentConfig }) => {
        const sourceMap =
          typeof config.output?.sourceMap === 'object' &&
          config.output.sourceMap.extract
            ? {
                js: false as const,
                css: false,
                extract: config.output.sourceMap.extract,
              }
            : false;

        return mergeEnvironmentConfig(config, {
          dev: {
            lazyCompilation: false,
            writeToDisk: false,
          },
          performance: {
            buildCache: false,
          },
          output: {
            manifest: false,
            sourceMap,
            emitAssets: false,
            minify: false,
          },
          tools: {
            // Run after pluginBasic and user `tools.rspack` hooks, which
            // execute after `modifyRspackConfig({ order: 'post' })` in Rsbuild.
            rspack: (rspackConfig, { rspack }) => {
              // Related-file graph collection needs a complete, fresh module
              // graph without source maps, manifests, banners, minification,
              // concatenation, or incremental checkpoints. Keep `splitChunks`,
              // `sideEffects`, and any user `usedExports` intact so module
              // graph active-state preserves selection semantics.
              rspackConfig.lazyCompilation = false;
              rspackConfig.cache = false;
              rspackConfig.incremental = false;
              rspackConfig.devtool = false;
              rspackConfig.optimization = {
                ...rspackConfig.optimization,
                concatenateModules: false,
                minimize: false,
              };
              rspackConfig.plugins = rspackConfig.plugins.filter(
                (plugin) => !(plugin instanceof rspack.BannerPlugin),
              );
              rspackConfig.plugins.push({
                name: 'RstestRelatedSkipEmitPlugin',
                apply(compiler: Rspack.Compiler) {
                  compiler.hooks.shouldEmit.tap(
                    {
                      name: 'RstestRelatedSkipEmitPlugin',
                      stage: Number.NEGATIVE_INFINITY,
                    },
                    () => false,
                  );
                },
              });
            },
          },
        });
      },
    });
  },
});

const collectErrorModulePaths = ({
  errors,
  projectRoot,
}: {
  errors:
    readonly { moduleIdentifier?: string; moduleName?: string }[] | undefined;
  projectRoot: string;
}): Set<string> => {
  const errorModulePaths = new Set<string>();

  for (const error of errors || []) {
    const candidate = error.moduleIdentifier || error.moduleName;

    if (!candidate) {
      continue;
    }

    const absolutePath = resolveStatsPathCandidate({
      candidate,
      projectRoot,
    });

    if (absolutePath) {
      errorModulePaths.add(normalize(absolutePath));
    }
  }

  return errorModulePaths;
};

export async function resolveRelatedTestFiles(
  context: InternalContext,
  options: {
    sourceFilters: string[];
    filterLabel?: string;
    allowEmpty?: boolean;
  },
): Promise<{
  files: string[];
  matchedProjects: ReadonlySet<string>;
}> {
  const startTime = performance.now();
  const {
    sourceFilters,
    filterLabel = '--related',
    allowEmpty = false,
  } = options;

  if (sourceFilters.length === 0) {
    if (allowEmpty) {
      return { files: [], matchedProjects: new Set() };
    }

    throw new Error(
      `The \`${filterLabel}\` option requires at least one source file path.`,
    );
  }

  let projectEntries = new Map<string, Record<string, string>>();
  const globTestSourceEntries = async (environmentName: string) =>
    projectEntries.get(environmentName) ?? {};

  const setupFileState = createSetupFileState();
  projectEntries = await collectProjectEntries(context);

  const hasProjectEntries = (project: InternalProjectContext): boolean =>
    Object.keys(projectEntries.get(project.environmentName) ?? {}).length > 0;

  const nonEmptyProjects = context.projects.filter(hasProjectEntries);
  const emptyProjects = context.projects.filter(
    (project) => !hasProjectEntries(project),
  );
  const relatedProjects: InternalProjectContext[] = [
    ...nonEmptyProjects,
    ...getUserRstestConfigPluginProjects(emptyProjects),
  ];

  if (relatedProjects.length === 0) {
    return { files: [], matchedProjects: new Set() };
  }

  const hasPluginProjects = hasUserRstestConfigPlugins(relatedProjects);
  const projectConfigSnapshots = snapshotProjectConfigs(context.projects);
  let devServer:
    Awaited<ReturnType<RsbuildInstance['createDevServer']>> | undefined;

  const missingSources = Array.from(
    new Set(
      sourceFilters
        .map((source) => normalize(resolve(context.rootPath, source)))
        .filter((source) => !existsSync(source)),
    ),
  );

  try {
    const rsbuildInstance = await prepareRsbuild({
      context,
      globTestSourceEntries,
      setupFileState,
      targetProjects: relatedProjects,
      exposeRstestAPIProjects: relatedProjects,
      extraPlugins: [createRelatedBuildSafeguardsPlugin(missingSources)],
      logLevel: 'silent',
      analysisOnly: true,
      getSetupFileProjects: () => ({
        setupProjects: relatedProjects,
        globalSetupProjects: relatedProjects,
      }),
      onModifyRstestConfigApplied: async () => {
        projectEntries = await collectProjectEntries(context);
      },
      onRsbuildConfigResolved: async () => {
        relatedProjects.splice(
          0,
          relatedProjects.length,
          ...context.projects.filter(hasProjectEntries),
        );
      },
    });

    if (hasPluginProjects) {
      await rsbuildInstance.initConfigs({ action: 'dev' });

      if (relatedProjects.length === 0) {
        return { files: [], matchedProjects: new Set() };
      }
    }

    devServer = await rsbuildInstance.createDevServer({
      getPortSilently: true,
    });

    const matchedTestFiles = new Set<string>();
    const matchedProjectEnvironments = new Set<string>();
    let failedTestFileCount = 0;

    projectEntries = projectEntries.size
      ? projectEntries
      : await collectProjectEntries(context);

    const exactSourcePaths = buildExactSourcePaths(
      sourceFilters,
      context.rootPath,
    );

    for (const [environmentName, entries] of projectEntries) {
      for (const file of Object.values(entries)) {
        if (matchesExactSourcePath(file, context.rootPath, exactSourcePaths)) {
          matchedTestFiles.add(file);
          matchedProjectEnvironments.add(environmentName);
        }
      }
    }

    // Source filters are filesystem paths, not stats identifiers: keep `!`,
    // `#`, `?` and whitespace that are part of the name. `resolveStatsPathCandidate`
    // strips those for loader/query identifiers and must not be used here.
    const buildInputSources = new Set(
      sourceFilters.map((source) =>
        normalizeExactPathMatch(resolve(context.rootPath, source)),
      ),
    );

    for (const project of relatedProjects) {
      if (!hasProjectEntries(project)) {
        continue;
      }

      const environment = devServer.environments[project.environmentName]!;
      const stats = await environment.getStats();
      const testPaths = Object.values(
        projectEntries.get(project.environmentName) || {},
      );

      if (stats.hasErrors()) {
        const { errors } = stats.toJson({
          all: false,
          errors: true,
        });
        const errorModulePaths = collectErrorModulePaths({
          errors,
          projectRoot: project.rootPath,
        });
        failedTestFileCount += testPaths.filter((testPath) =>
          errorModulePaths.has(normalize(testPath)),
        ).length;
      }

      const reachableDependents = collectReachableModulePaths({
        compilation: stats.compilation,
        exactSourcePaths,
        buildInputSources,
        rootPath: context.rootPath,
        projectRoot: project.rootPath,
      });

      if (reachableDependents.size === 0) {
        continue;
      }

      const isReachable = (filePath: string): boolean =>
        reachableDependents.has(normalizeExactPathMatch(filePath));

      const setupPaths = Object.values(
        setupFileState.setupFiles[project.environmentName] || {},
      );
      const globalSetupPaths = Object.values(
        setupFileState.globalSetupFiles[project.environmentName] || {},
      );

      if (setupPaths.some(isReachable) || globalSetupPaths.some(isReachable)) {
        for (const testPath of testPaths) {
          matchedTestFiles.add(testPath);
        }
        matchedProjectEnvironments.add(project.environmentName);
        continue;
      }

      for (const testPath of testPaths) {
        if (isReachable(testPath)) {
          matchedTestFiles.add(testPath);
          matchedProjectEnvironments.add(project.environmentName);
        }
      }
    }

    if (failedTestFileCount > 0) {
      logger.warn(
        `Related test selection may be incomplete: ${failedTestFileCount} test file(s) failed to build and could not be analyzed.`,
      );
    }

    logger.debug(
      `related resolution matched ${matchedTestFiles.size} test file(s) across ${matchedProjectEnvironments.size}/${relatedProjects.length} project(s) in ${Math.round(performance.now() - startTime)}ms`,
    );

    return {
      files: Array.from(matchedTestFiles).sort(),
      matchedProjects: matchedProjectEnvironments,
    };
  } finally {
    try {
      await devServer?.close();
    } finally {
      restoreProjectConfigs(projectConfigSnapshots);
    }
  }
}
