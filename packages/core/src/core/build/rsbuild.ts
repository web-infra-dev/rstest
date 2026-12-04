import {
  createRsbuild,
  type ManifestData,
  type RsbuildConfig,
  type RsbuildInstance,
  logger as RsbuildLogger,
  type RsbuildPlugin,
  type Rspack,
} from '@rsbuild/core';
import path from 'pathe';
import { excludeVirtualSetupFromCoverage } from '../../coverage';
import type {
  EntryInfo,
  InternalContext,
  InternalProjectContext,
  NormalizedProjectConfig,
} from '../../types';
import { isDebug } from '../../utils';
import {
  compressSourceMap,
  decompressSourceMap,
  parseInlineSourceMapStr,
} from '../../utils/assetFiles';
import { pluginBasic } from '../plugins/basic';
import { pluginEntryWatch } from '../plugins/entry';
import { pluginExternal } from '../plugins/external';
import { pluginIgnoreResolveError } from '../plugins/ignoreResolveError';
import { pluginInspect } from '../plugins/inspect';
import { isNodeProject } from '../environment/isBrowserProject';
import { createMockRuntimePlugin } from '../plugins/mockRuntime';
import {
  pluginCacheControl,
  type TestEntryPathState,
} from '../plugins/moduleCacheControl';
import {
  getRsbuildEnvironmentConfig,
  initModifyRstestConfigHooks,
} from '../config/modifyRstestConfig';
import { isRuntimeChunk, runtimeChunkNameForEnvironment } from './runtimeChunk';
import {
  createSetupFileState,
  type SetupFileProjects,
  type SetupFileState,
} from '../config/setupFileState';
import {
  applyWatchInvalidation,
  type EntryHashSnapshot,
  type WatchInvalidationState,
} from '../watch/watchInvalidation';

type WatchBuildData = {
  invalidation?: WatchInvalidationState;
  /** key is chunk asset file path, value is chunk hash */
  chunkHashesByFile?: Record<string, string>;
  runtimeChunkFiles?: string[];
};

export { excludeVirtualSetupFromCoverage } from '../../coverage';

const getRuntimeChunkFiles = ({
  chunks,
  outputPath,
  runtimeChunkName,
}: {
  chunks: Rspack.StatsChunk[] | undefined;
  outputPath: string;
  runtimeChunkName: string;
}): Set<string> => {
  const runtimeChunkFiles = new Set<string>();

  for (const chunk of chunks || []) {
    if (!isRuntimeChunk(chunk, runtimeChunkName)) {
      continue;
    }

    for (const file of chunk.files || []) {
      runtimeChunkFiles.add(path.join(outputPath, String(file)));
    }
  }

  return runtimeChunkFiles;
};

const isMultiCompiler = <
  C extends Rspack.Compiler = Rspack.Compiler,
  M extends Rspack.MultiCompiler = Rspack.MultiCompiler,
>(
  compiler: C | M,
): compiler is M => {
  return 'compilers' in compiler && Array.isArray(compiler.compilers);
};

type PrepareRsbuildOptions = {
  context: InternalContext;
  globTestSourceEntries: (name: string) => Promise<Record<string, string>>;
  setupFileState?: SetupFileState;
  getSetupFileProjects?: () => SetupFileProjects;
  /**
   * Explicit list of projects to include in the Rsbuild instance.
   *
   * Most callers still pass node-mode projects for execution, but related-test
   * resolution also reuses this node-targeted build to collect a uniform module
   * graph for browser projects. If browser graph collection ever needs a
   * materially different build pipeline, split that behavior at the caller.
   */
  targetProjects?: InternalProjectContext[];
  exposeRstestAPIProjects?: InternalProjectContext[];
  extraPlugins?: RsbuildPlugin[];
  /**
   * Override the Rsbuild log level for this instance. Related-test selection
   * inspects compilation errors itself and silences the duplicate compiler
   * output of its analysis-only build.
   *
   * This must be applied at create time: Rsbuild builds its logger from the
   * initial config, so setting it from a `modifyRsbuildConfig` hook is too
   * late to take effect.
   */
  logLevel?: RsbuildConfig['logLevel'];
  /**
   * Build only the module graph without runtime-only plugins, coverage
   * instrumentation, watch hooks, or disk output.
   */
  analysisOnly?: boolean;
  onModifyRstestConfigApplied?: () => Promise<void>;
  onRsbuildConfigResolved?: () => Promise<void>;
  onCoveragePluginLoadError?: (error: unknown) => void;
};

const addCoveragePlugin = async (
  rsbuildInstance: RsbuildInstance,
  context: InternalContext,
): Promise<void> => {
  const {
    command,
    normalizedConfig: { coverage },
  } = context;

  if (coverage?.enabled && command !== 'list') {
    const { loadCoverageProvider } = await import('../../coverage');
    const { pluginCoverage } = await loadCoverageProvider(
      coverage,
      context.rootPath,
    );
    rsbuildInstance.addPlugins([pluginCoverage(coverage)]);
  }
};

/**
 * In-memory host compile server: no printed urls, no fixed port, no static
 * hosting. Shared with the browser globalSetup stage's one-shot compile so
 * the two host rsbuild instances cannot drift.
 */
export const hostServerConfig: NonNullable<RsbuildConfig['server']> = {
  printUrls: false,
  strictPort: false,
  middlewareMode: true,
  compress: false,
  cors: false,
  publicDir: false,
};

export const prepareRsbuild = async ({
  context,
  globTestSourceEntries,
  setupFileState = createSetupFileState(),
  getSetupFileProjects,
  targetProjects,
  exposeRstestAPIProjects,
  extraPlugins = [],
  logLevel,
  analysisOnly = false,
  onModifyRstestConfigApplied,
  onRsbuildConfigResolved,
  onCoveragePluginLoadError,
}: PrepareRsbuildOptions): Promise<RsbuildInstance> => {
  const {
    command,
    normalizedConfig: { coverage, dev = {}, isolate, pool },
  } = context;
  const { setupFiles, globalSetupFiles, virtualModules, getSetupPaths } =
    setupFileState;
  const testEntryPathState: TestEntryPathState = new Map();

  // Default execution still excludes browser projects. Callers can opt in to a
  // broader project set when they only need graph information.
  const projects = targetProjects?.length
    ? targetProjects
    : context.projects.filter(isNodeProject);

  const updateSetupFileMaps = () => {
    const setupFileProjects = getSetupFileProjects?.() ?? {
      setupProjects: projects,
      globalSetupProjects: context.projects,
    };
    setupFileState.refresh(setupFileProjects);
    if (!analysisOnly && command !== 'list') {
      for (const modules of Object.values(virtualModules)) {
        excludeVirtualSetupFromCoverage(coverage, modules);
      }
    }
  };

  RsbuildLogger.level = isDebug ? 'verbose' : 'error';

  const writeToDisk = analysisOnly ? false : dev.writeToDisk || isDebug;
  const enableCacheControl = !analysisOnly && !isolate;
  const rsbuildInstance = await createRsbuild({
    callerName: 'rstest',
    config: {
      root: context.rootPath,
      logLevel,
      server: { ...hostServerConfig },
      dev: {
        hmr: false,
        liveReload: false,
        writeToDisk,
      },
      environments: Object.fromEntries(
        projects.map((project) => [
          project.environmentName,
          getRsbuildEnvironmentConfig(project),
        ]),
      ),
      plugins: [
        pluginBasic(context),
        pluginIgnoreResolveError,
        createMockRuntimePlugin(projects),
        pluginEntryWatch({
          globTestSourceEntries,
          setupFiles,
          globalSetupFiles,
          virtualModules,
          context,
          testEntryPathState: enableCacheControl
            ? testEntryPathState
            : undefined,
          isWatch: !analysisOnly && command === 'watch',
        }),
        pluginExternal(context),
        enableCacheControl
          ? pluginCacheControl(getSetupPaths, testEntryPathState)
          : null,
        !analysisOnly ? pluginInspect({ poolExecArgv: pool.execArgv }) : null,
        ...extraPlugins,
      ].filter(Boolean) as RsbuildPlugin[],
    },
  });

  initModifyRstestConfigHooks(
    context,
    rsbuildInstance,
    projects,
    exposeRstestAPIProjects,
    {
      onModifyRstestConfigApplied,
      onRsbuildConfigResolved: async () => {
        await onRsbuildConfigResolved?.();
        updateSetupFileMaps();
      },
    },
  );

  if (!analysisOnly) {
    try {
      await addCoveragePlugin(rsbuildInstance, context);
    } catch (error) {
      if (!onCoveragePluginLoadError) {
        throw error;
      }
      onCoveragePluginLoadError(error);
    }
  }

  return rsbuildInstance;
};

const calcEntriesToRerun = (
  entries: EntryInfo[],
  chunks: Rspack.StatsChunk[] | undefined,
  buildData: WatchBuildData,
  outputPath: string,
  runtimeChunkName: string,
  setupEntries: EntryInfo[],
): {
  affectedEntries: EntryInfo[];
  deletedEntries: string[];
} => {
  const entryByTestPath = new Map(
    entries.map((entry) => [entry.testPath, entry] as const),
  );
  const chunkHashesByFile = new Map(
    Object.entries(buildData.chunkHashesByFile || {}),
  );
  const runtimeChunkFiles = new Set(buildData.runtimeChunkFiles || []);

  for (const chunk of chunks || []) {
    const chunkIsRuntime = isRuntimeChunk(chunk, runtimeChunkName);

    for (const file of chunk.files || []) {
      const filePath = path.join(outputPath, String(file));
      chunkHashesByFile.set(filePath, chunk.hash ?? '');

      if (chunkIsRuntime) {
        runtimeChunkFiles.add(filePath);
      }
    }
  }

  const buildEntryHashSnapshot = (
    snapshotEntries: EntryInfo[],
  ): EntryHashSnapshot => {
    const snapshot: EntryHashSnapshot = new Map();

    for (const entry of snapshotEntries) {
      const hashes: Record<string, string> = Object.create(null);
      for (const file of entry.files || []) {
        if (!runtimeChunkFiles.has(file)) {
          hashes[file] = chunkHashesByFile.get(file) ?? '';
        }
      }
      snapshot.set(entry.testPath, hashes);
    }

    return snapshot;
  };

  const referencedChunkFiles = new Set<string>();
  for (const entry of [...setupEntries, ...entries]) {
    for (const file of entry.files || []) {
      referencedChunkFiles.add(file);
    }
  }
  buildData.chunkHashesByFile = Object.fromEntries(
    Array.from(chunkHashesByFile.entries()).filter(([file]) =>
      referencedChunkFiles.has(file),
    ),
  );
  buildData.runtimeChunkFiles = Array.from(runtimeChunkFiles).filter((file) =>
    referencedChunkFiles.has(file),
  );

  buildData.invalidation ??= {};
  const { rerunAll, affectedPaths, deletedPaths } = applyWatchInvalidation(
    buildData.invalidation,
    {
      entryHashes: buildEntryHashSnapshot(entries),
      setupHashes: buildEntryHashSnapshot(setupEntries),
    },
  );

  if (rerunAll) {
    return { affectedEntries: entries, deletedEntries: [] };
  }

  const affectedEntries = affectedPaths
    .map((testPath) => entryByTestPath.get(testPath))
    .filter((entry): entry is EntryInfo => entry !== undefined);

  return { affectedEntries, deletedEntries: deletedPaths };
};

// Asset loaders can outlive the server. Keep their closures outside the server
// and stats scopes so they retain only what they need to read the output.
const createOutputFsReader = (
  outputFileSystem: Rspack.OutputFileSystem,
  isWatchMode: boolean,
) => {
  const readRawFile = (fileName: string) =>
    new Promise<Buffer>((resolve, reject) => {
      outputFileSystem.readFile(fileName, (err, data) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(typeof data === 'string' ? Buffer.from(data) : data!);
      });
    });

  // The memory file system returns a fresh copy per read. Share in-flight reads
  // across tasks, and keep successful reads until the run ends in non-watch mode.
  const cachedReadFilePromises = new Map<string, Promise<Buffer>>();
  const readFile = (fileName: string) => {
    const cached = cachedReadFilePromises.get(fileName);
    if (cached) return cached;

    const promise = readRawFile(fileName);
    cachedReadFilePromises.set(fileName, promise);
    promise.then(
      () => {
        if (isWatchMode) cachedReadFilePromises.delete(fileName);
      },
      () => cachedReadFilePromises.delete(fileName),
    );
    return promise;
  };

  return { readFile, readRawFile };
};

const createProjectAssetLoaders = (
  readFile: (fileName: string) => Promise<Buffer>,
  readRawFile: (fileName: string) => Promise<Buffer>,
  sourceMapPaths: Record<string, string>,
  inlineSourceMap: boolean,
) => {
  // Scoped to one compile round so watch rebuilds start fresh; retains only
  // deflated bytes so uncompressed `.js.map` buffers are not kept on the host.
  const cachedCompressedSourceMaps = new Map<string, Promise<Buffer | null>>();

  const getCompressedSourceMap = (name: string): Promise<Buffer | null> => {
    const cached = cachedCompressedSourceMaps.get(name);
    if (cached) return cached;

    const sourceMapPath = sourceMapPaths[name];
    if (!sourceMapPath) return Promise.resolve(null);

    const promise = (async () => {
      if (inlineSourceMap) {
        const inlineMap = parseInlineSourceMapStr(
          (await readFile(sourceMapPath)).toString('utf8'),
        );
        return inlineMap === null ? null : compressSourceMap(inlineMap);
      }
      return compressSourceMap(await readRawFile(sourceMapPath));
    })();

    cachedCompressedSourceMaps.set(name, promise);
    void promise.catch(() => {
      cachedCompressedSourceMaps.delete(name);
    });
    return promise;
  };

  const getSourceMap = async (name: string): Promise<string | null> => {
    const cached = cachedCompressedSourceMaps.get(name);
    if (cached) {
      const compressed = await cached;
      return compressed === null ? null : decompressSourceMap(compressed);
    }

    const sourceMapPath = sourceMapPaths[name];
    if (!sourceMapPath) return null;
    const raw = inlineSourceMap
      ? await readFile(sourceMapPath)
      : await readRawFile(sourceMapPath);
    const file = raw.toString('utf8');
    return inlineSourceMap ? parseInlineSourceMapStr(file) : file;
  };

  const loadFiles = async <T>(
    names: string[],
    loadOne: (name: string) => Promise<T | null>,
  ): Promise<Record<string, T>> => {
    const contents = await Promise.all(names.map(loadOne));
    const files: Record<string, T> = Object.create(null);
    for (let i = 0; i < contents.length; i++) {
      const content = contents[i]!;
      if (content !== null) {
        files[names[i]!] = content;
      }
    }
    return files;
  };

  return {
    getAssetFiles: (names: string[]) => loadFiles(names, readFile),
    getSourceMaps: (names: string[]) => loadFiles(names, getSourceMap),
    getCompressedSourceMaps: (names: string[]) =>
      loadFiles(names, getCompressedSourceMap),
  };
};

// Work around Rsbuild compileState.wait having no settle path on failed.
export class CompileFailedError extends Error {
  constructor(readonly error: Error) {
    super(error.message);
  }
}

type InspectedConfig = InternalContext['normalizedConfig'] & {
  projects: NormalizedProjectConfig[];
};

export const getInspectedConfig = (
  context: InternalContext,
  projects: InternalProjectContext[],
): InspectedConfig | undefined => {
  if (!isDebug) return;
  return {
    ...context.normalizedConfig,
    projects: projects.map((project) => project.normalizedConfig),
  };
};

export const createRsbuildServer = async ({
  globTestSourceEntries,
  setupFiles,
  globalSetupFiles,
  rsbuildInstance,
  inspectedConfig,
  isWatchMode,
  onCompileFailed,
}: {
  isWatchMode: boolean;
  onCompileFailed?: (hint: { isFirstCompile: boolean }) => void;
  rsbuildInstance: RsbuildInstance;
  inspectedConfig?: InspectedConfig;
  globTestSourceEntries: (name: string) => Promise<Record<string, string>>;
  setupFiles: Record<string, Record<string, string>>;
  globalSetupFiles: Record<string, Record<string, string>>;
}): Promise<{
  getRsbuildStats: (options: {
    environmentName: string;
    fileFilters?: string[];
  }) => Promise<{
    entries: EntryInfo[];
    setupEntries: EntryInfo[];
    globalSetupEntries: EntryInfo[];
    assetNames: string[];
    getAssetFiles: (names: string[]) => Promise<Record<string, Buffer>>;
    getSourceMaps: (names: string[]) => Promise<Record<string, string>>;
    getCompressedSourceMaps: (
      names: string[],
    ) => Promise<Record<string, Buffer>>;
    diskSourceMapPaths?: Record<string, string>;
    /** affected test entries only available in watch mode */
    affectedEntries: EntryInfo[];
    /** deleted test entries only available in watch mode */
    deletedEntries: string[];
  }>;
  closeServer: () => Promise<void>;
}> => {
  // Read files from memory via `rspackCompiler.outputFileSystem`
  let rspackCompiler: Rspack.Compiler | Rspack.MultiCompiler | undefined;

  type CompileRound = {
    isFirstCompile: boolean;
    failed: boolean;
    failure: Promise<never>;
    fail: (error: Error) => void;
  };
  const createCompileRound = (isFirstCompile: boolean): CompileRound => {
    let fail!: (error: Error) => void;
    const failure = new Promise<never>((_, reject) => {
      fail = (error) => reject(new CompileFailedError(error));
    });
    void failure.catch(() => {});
    return { isFirstCompile, failed: false, failure, fail };
  };
  let round = createCompileRound(true);
  rsbuildInstance.onBeforeDevCompile(({ isFirstCompile }) => {
    round = createCompileRound(isFirstCompile);
  });
  rsbuildInstance.onAfterCreateCompiler(({ compiler }) => {
    // outputFileSystem to be updated later by `rsbuild-dev-middleware`
    rspackCompiler = compiler;
    const compilers = isMultiCompiler(compiler)
      ? compiler.compilers
      : [compiler];
    for (const child of compilers) {
      child.hooks.failed.tap('rstest:compile-failed', (error) => {
        if (round.failed) return;
        round.failed = true;
        round.fail(error);
        onCompileFailed?.({ isFirstCompile: round.isFirstCompile });
      });
    }
  });

  const devServer = await rsbuildInstance.createDevServer({
    getPortSilently: true,
  });

  try {
    if (inspectedConfig) {
      await rsbuildInstance.inspectConfig({
        writeToDisk: true,
        extraConfigs: {
          rstest: inspectedConfig,
        },
      });
    }

    if (!rspackCompiler) {
      throw new Error('rspackCompiler was not initialized');
    }

    const outputFileSystem: Rspack.OutputFileSystem | null = isMultiCompiler(
      rspackCompiler,
    )
      ? rspackCompiler.compilers[0]!.outputFileSystem
      : rspackCompiler.outputFileSystem;
    rspackCompiler = undefined;

    if (!outputFileSystem) {
      throw new Error(
        `Expect outputFileSystem to be defined, but got ${outputFileSystem}`,
      );
    }

    const { readFile, readRawFile } = createOutputFsReader(
      outputFileSystem,
      isWatchMode,
    );

    // Watch diff baselines, keyed per environment: sibling projects must never
    // share (or clobber) each other's invalidation state.
    const buildData: Record<string, WatchBuildData> = {};

    // Only executable JS chunks belong in entry files; worker loaders never
    // read emitted static assets (`data.assets`) from in-memory `assetFiles`.
    const getEntryFiles = (manifest: ManifestData, outputPath: string) => {
      const entryFiles: Record<string, string[]> = {};
      // Entries, assets and source maps can refer to the same output file.
      const filePaths = new Map<string, string>();
      const getAssetPath = (file: string) => {
        let filePath = filePaths.get(file);
        if (filePath === undefined) {
          filePath = path.join(outputPath, file);
          filePaths.set(file, filePath);
        }
        return filePath;
      };

      const getEntryPath = (file: string) =>
        file.startsWith(outputPath) ? file : getAssetPath(file);

      for (const entry of Object.keys(manifest.entries)) {
        const data = manifest.entries[entry]!;
        entryFiles[entry] = [
          ...(data.initial?.js || []),
          ...(data.async?.js || []),
        ].map(getEntryPath);
      }
      return { entryFiles, getAssetPath };
    };

    const getRsbuildStats = async ({
      environmentName,
      fileFilters,
      updateInvalidation = true,
    }: {
      environmentName: string;
      fileFilters?: string[];
      updateInvalidation?: boolean;
    }) => {
      // Fatal errors never fire done, so Rsbuild's stats waiter cannot settle.
      const environment = devServer.environments[environmentName]!;
      const stats = await Promise.race([environment.getStats(), round.failure]);
      const manifest = environment.context.manifest as ManifestData;

      const runtimeChunkName = runtimeChunkNameForEnvironment(environmentName);
      // Watch needs all chunk hashes. Keep the stats fallback for runtimes matched only by id.
      const runtimeChunk = isWatchMode
        ? undefined
        : stats.compilation.namedChunks.get(runtimeChunkName);
      const { entrypoints, outputPath, assets, chunks } = stats.toJson({
        all: false,
        entrypoints: true,
        outputPath: true,
        assets: true,
        cachedAssets: true,
        chunks: !runtimeChunk,
      });

      const { entryFiles, getAssetPath } = getEntryFiles(manifest, outputPath!);
      const runtimeChunkFiles = runtimeChunk
        ? new Set(Array.from(runtimeChunk.files, getAssetPath))
        : getRuntimeChunkFiles({
            chunks,
            outputPath: outputPath!,
            runtimeChunkName,
          });
      const allEntries: EntryInfo[] = [];
      const entries: EntryInfo[] = [];
      const setupEntries: EntryInfo[] = [];
      const globalSetupEntries: EntryInfo[] = [];
      const sourceEntries = await globTestSourceEntries(environmentName);

      // Per-asset size lookup for entrypoints that only report asset names.
      // Entrypoint-level `assetsSize`/`assets[].size` are optional in the rspack
      // stats types, but the top-level `assets[].size` is always present.
      const assetSizes = new Map<string, number>();
      for (const asset of assets!) {
        assetSizes.set(asset.name, asset.size);
      }

      for (const entry of Object.keys(entrypoints!)) {
        const e = entrypoints![entry]!;

        const distPath = getAssetPath(e.assets![e.assets!.length - 1]!.name);
        const runtimeDistPath = entryFiles[entry]?.find((file) =>
          runtimeChunkFiles.has(file),
        );

        if (setupFiles[environmentName]?.[entry]) {
          setupEntries.push({
            distPath,
            runtimeDistPath,
            testPath: setupFiles[environmentName][entry],
            files: entryFiles[entry],
            chunks: e.chunks || [],
          });
        } else if (sourceEntries[entry]) {
          const entryInfo: EntryInfo = {
            distPath,
            runtimeDistPath,
            testPath: sourceEntries[entry],
            files: entryFiles[entry],
            chunks: e.chunks || [],
            size:
              e.assetsSize ??
              (e.assets ?? []).reduce(
                (sum, a) => sum + (a.size ?? assetSizes.get(a.name) ?? 0),
                0,
              ),
          };
          allEntries.push(entryInfo);
          if (
            fileFilters === undefined ||
            fileFilters.includes(sourceEntries[entry])
          ) {
            entries.push(entryInfo);
          }
        } else if (globalSetupFiles?.[environmentName]?.[entry]) {
          globalSetupEntries.push({
            distPath,
            runtimeDistPath,
            testPath: globalSetupFiles[environmentName][entry],
            files: entryFiles[entry],
            chunks: e.chunks || [],
          });
        }
      }

      const inlineSourceMap =
        stats.compilation.options.devtool === 'inline-source-map';

      const sourceMapPaths: Record<string, string> = {};
      const assetNames = assets!.map((asset) => {
        const assetPath = getAssetPath(asset.name);
        const sourceMap = asset.info.related?.sourceMap?.[0];
        if (inlineSourceMap) {
          sourceMapPaths[assetPath] = assetPath;
        } else if (sourceMap) {
          sourceMapPaths[assetPath] = getAssetPath(sourceMap);
        }
        return assetPath;
      });

      buildData[environmentName] ??= {};

      // Always diff against the full unfiltered entry set so a scoped watch
      // cycle never drops untouched entries from the baseline or reports them
      // as deleted. Filtered explicit reruns can opt out of advancing the
      // baseline so a queued invalidation for another file keeps its diff.
      const { affectedEntries: allAffectedEntries, deletedEntries } =
        isWatchMode && updateInvalidation
          ? calcEntriesToRerun(
              allEntries,
              chunks,
              buildData[environmentName],
              outputPath!,
              runtimeChunkName,
              [...setupEntries, ...globalSetupEntries],
            )
          : { affectedEntries: [], deletedEntries: [] };
      const affectedEntries =
        fileFilters === undefined
          ? allAffectedEntries
          : allAffectedEntries.filter((entry) =>
              fileFilters.includes(entry.testPath),
            );

      return {
        affectedEntries,
        deletedEntries,
        entries,
        setupEntries,
        globalSetupEntries,
        assetNames,
        // A filter may leave individual assets in the compiler's output FS.
        diskSourceMapPaths:
          environment.context.config.dev.writeToDisk === true
            ? sourceMapPaths
            : undefined,
        ...createProjectAssetLoaders(
          readFile,
          readRawFile,
          sourceMapPaths,
          inlineSourceMap,
        ),
      };
    };

    return {
      closeServer: devServer.close,
      getRsbuildStats,
    };
  } catch (error) {
    await devServer.close();
    throw error;
  }
};
