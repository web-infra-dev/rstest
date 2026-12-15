import { existsSync, realpathSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { performance } from 'node:perf_hooks';
import type { RsbuildInstance, RsbuildPlugin, Rspack } from '@rsbuild/core';
import { isAbsolute, normalize, relative, resolve } from 'pathe';
import { clonePlainConfig } from '../../config';
import type {
  InternalContext,
  InternalProjectContext,
  NormalizedProjectConfig,
} from '../../types';
import {
  castArray,
  getTestEntries,
  logger,
  normalizeExactPathMatch,
} from '../../utils';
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
  // the wrapper.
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

  const seedModules = new Set<Rspack.Module>();
  const visited = new Set<Rspack.Module>();
  const queue: Rspack.Module[] = [];

  for (const mod of compilation.modules) {
    if (
      matchesSourceModule(mod) ||
      (buildInputSources.size > 0 && declaresBuildInput(mod, buildInputSources))
    ) {
      seedModules.add(mod);
      visited.add(mod);
      queue.push(mod);
    }
  }

  if (queue.length === 0) {
    return new Set();
  }

  const { moduleGraph } = compilation;
  for (let i = 0; i < queue.length; i++) {
    const current = queue[i]!;
    const isSeed = seedModules.has(current);
    for (const conn of moduleGraph.getIncomingConnections(current)) {
      // Honor Rspack's native `sideEffects` / `lazyBarrel` inactive connections,
      // except direct `esm import` edges into a changed seed module itself:
      // when a `sideEffects: false` barrel is edited directly, Rspack rewires
      // its consumers' active specifier connections to leaf modules and leaves
      // the consumer -> barrel `esm import` edge inactive.
      if (
        conn.getActiveState(undefined) === false &&
        !(isSeed && conn.dependency.type === 'esm import')
      ) {
        continue;
      }
      const origin = conn.originModule;
      if (!origin || visited.has(origin)) {
        continue;
      }
      visited.add(origin);
      queue.push(origin);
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

  for (const mod of visited) {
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

const createAnalysisNodeModulesExternalRule = (
  realpathCache: Map<string, string>,
): Rspack.ExternalItem => {
  const resolveRealPath = (filePath: string): string => {
    const cached = realpathCache.get(filePath);
    if (cached !== undefined) {
      return cached;
    }
    const queryIndex = filePath.search(/[?#]/);
    const fsPath = queryIndex === -1 ? filePath : filePath.slice(0, queryIndex);
    let resolvedPath = filePath;
    try {
      resolvedPath = realpathSync(fsPath);
    } catch {
      // Keep original path when the target cannot be resolved on disk.
    }
    realpathCache.set(filePath, resolvedPath);
    return resolvedPath;
  };

  return ({ context: resolveContext, request, getResolve }, callback) => {
    if (
      !request ||
      request.startsWith('@swc/helpers/') ||
      request.endsWith('.wasm') ||
      request.includes('!') ||
      isBuiltin(request)
    ) {
      return callback();
    }

    const resolver = getResolve?.();
    if (!resolveContext || !resolver) {
      return callback();
    }

    resolver(resolveContext, request, (err, resolved) => {
      if (err || typeof resolved !== 'string') {
        return callback();
      }

      const normalizedPath = normalize(resolved);
      if (
        !normalizedPath.includes('/node_modules/') ||
        /\.(?:ts|tsx|jsx|mts|cts)$/.test(normalizedPath)
      ) {
        return callback();
      }

      // Follow symlinks so workspace packages linked under node_modules stay in
      // the module graph.
      if (!normalize(resolveRealPath(resolved)).includes('/node_modules/')) {
        return callback();
      }

      return callback(undefined, normalizedPath, 'commonjs');
    });
  };
};

const createRelatedBuildSafeguardsPlugin = ({
  missingSources,
  relatedProjects,
  externalizeNodeModules,
}: {
  missingSources: readonly string[];
  relatedProjects: readonly InternalProjectContext[];
  externalizeNodeModules: boolean;
}): RsbuildPlugin => {
  const projectByEnvironment = new Map(
    relatedProjects.map((project) => [project.environmentName, project]),
  );
  const analysisExternalRule = createAnalysisNodeModulesExternalRule(
    new Map<string, string>(),
  );

  return {
    name: 'rstest:related-build-safeguards',
    setup(api) {
      api.modifyEnvironmentConfig({
        order: 'post',
        handler: (config) => ({
          ...config,
          dev: {
            ...(config.dev || {}),
            lazyCompilation: false,
          },
          performance: {
            ...(config.performance || {}),
            buildCache: false,
          },
          output: {
            ...(config.output || {}),
            manifest: false,
            sourceMap: false,
          },
        }),
      });
      api.modifyRspackConfig({
        order: 'post',
        handler: (rspackConfig, { environment, rspack }) => {
          // Related-file graph collection needs a complete, fresh graph without
          // source maps, manifests, banners, or incremental checkpoints. Keep
          // `optimization.splitChunks` intact: disabling it causes shared
          // modules in large multi-entry projects to be re-emitted per entry.
          rspackConfig.lazyCompilation = false;
          rspackConfig.cache = false;
          rspackConfig.incremental = false;
          rspackConfig.devtool = false;
          rspackConfig.plugins = rspackConfig.plugins.filter(
            (plugin) => !(plugin instanceof rspack.BannerPlugin),
          );

          // Stub missing targets only in the analysis build so reverse import
          // edges survive; the real execution build still reads disk and fails
          // on broken imports.
          if (missingSources.length > 0) {
            rspackConfig.plugins.push(
              new rspack.experiments.VirtualModulesPlugin(
                Object.fromEntries(missingSources.map((file) => [file, ''])),
              ),
            );
          }

          if (
            !externalizeNodeModules ||
            rspackConfig.resolve?.symlinks === false
          ) {
            return;
          }

          const project = projectByEnvironment.get(environment.name);
          // Non-node projects (e.g. jsdom) default to bundling all
          // node_modules, dominating analysis compile time when no source
          // filter targets node_modules. Respect explicit user
          // `bundleDependencies` overrides.
          if (
            !project ||
            project.normalizedConfig.output?.bundleDependencies !== undefined ||
            project.normalizedConfig.testEnvironment.name === 'node'
          ) {
            return;
          }

          rspackConfig.externals = [
            ...castArray(rspackConfig.externals),
            analysisExternalRule,
          ];
        },
      });
    },
  };
};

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
    onMatchedProjects?: (projects: ReadonlySet<string>) => void;
  },
): Promise<string[]> {
  const startTime = performance.now();
  const {
    sourceFilters,
    filterLabel = '--related',
    allowEmpty = false,
    onMatchedProjects,
  } = options;

  if (sourceFilters.length === 0) {
    if (allowEmpty) {
      onMatchedProjects?.(new Set());
      return [];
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
    onMatchedProjects?.(new Set());
    return [];
  }

  const hasPluginProjects = hasUserRstestConfigPlugins(relatedProjects);
  const projectConfigSnapshots = snapshotProjectConfigs(context.projects);
  let devServer:
    Awaited<ReturnType<RsbuildInstance['createDevServer']>> | undefined;

  const resolvedSourceFilters = sourceFilters.map((source) =>
    normalize(resolve(context.rootPath, source)),
  );
  const missingSources = Array.from(
    new Set(resolvedSourceFilters.filter((source) => !existsSync(source))),
  );
  const externalizeNodeModules = !resolvedSourceFilters.some((source) =>
    source.includes('/node_modules/'),
  );

  try {
    const rsbuildInstance = await prepareRsbuild({
      context,
      globTestSourceEntries,
      setupFileState,
      targetProjects: relatedProjects,
      exposeRstestAPIProjects: relatedProjects,
      extraPlugins: [
        createRelatedBuildSafeguardsPlugin({
          missingSources,
          relatedProjects,
          externalizeNodeModules,
        }),
      ],
      logLevel: 'silent',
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
        onMatchedProjects?.(new Set());
        return [];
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

      const hasReachablePath = (paths: readonly string[]): boolean =>
        paths.some((filePath) =>
          reachableDependents.has(normalizeExactPathMatch(filePath)),
        );

      const setupPaths = Object.values(
        setupFileState.setupFiles[project.environmentName] || {},
      );
      const globalSetupPaths = Object.values(
        setupFileState.globalSetupFiles[project.environmentName] || {},
      );

      if (hasReachablePath(setupPaths) || hasReachablePath(globalSetupPaths)) {
        for (const testPath of testPaths) {
          matchedTestFiles.add(testPath);
        }
        matchedProjectEnvironments.add(project.environmentName);
        continue;
      }

      for (const testPath of testPaths) {
        if (reachableDependents.has(normalizeExactPathMatch(testPath))) {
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

    onMatchedProjects?.(matchedProjectEnvironments);
    logger.debug(
      `related resolution matched ${matchedTestFiles.size} test file(s) across ${matchedProjectEnvironments.size}/${relatedProjects.length} project(s) in ${Math.round(performance.now() - startTime)}ms`,
    );

    return Array.from(matchedTestFiles).sort();
  } finally {
    await devServer?.close();
    restoreProjectConfigs(projectConfigSnapshots);
  }
}
