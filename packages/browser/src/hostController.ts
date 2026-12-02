import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import {
  type BrowserTestRunOptions,
  type BrowserTestRunResult,
  buildBrowserCoverageMap,
  type ExecutorCycleOutcome,
  type ExecutorInvalidationCallback,
  type ExecutorRunCycleOptions,
  type ListBrowserTestsOptions,
  color,
  CompileFailedError,
  createCoverageProvider,
  createRunnerEventSink,
  createSilentConsoleController,
  DEFAULT_TEST_TIMEOUT,
  filterFiles,
  getPrettyConsoleName,
  hasUserRstestConfigPlugins,
  type InternalContext,
  type InternalProjectContext,
  isDebug,
  isTTY,
  type ListCommandResult,
  logger,
  logWatchReadyMessage,
  PhaseTracker,
  type RunnerEventSink,
  type RawTestFileResult,
  type RawTestResult,
  type RawUserConsoleLog,
  reporterFileKey,
  resolveSnapshotPathDefault,
  type SelectedTestFile,
  serializableConfig,
  type SerializedError,
  toSelectedTestFile,
  type TestFileResult,
  type TestResult,
} from '@rstest/core/internal/browser';
import { basename, dirname, join, normalize } from 'pathe';
import type { SnapshotUpdateState } from '@vitest/snapshot';
import { getTestPathKey } from './pathUtils';
import {
  createHostDispatchRouter,
  type HostDispatchRouterOptions,
} from './dispatchCapabilities';
import {
  collectProjectEntries,
  createBrowserRuntime,
  destroyBrowserRuntime,
  drainPendingBuildTime,
  drainPendingDeletedTestPaths,
  getBrowserProjects,
  type BrowserProjectServer,
  type BrowserProviderProject,
  buildBrowserRuntimeRows,
  resolveContainerDist,
  resolveProjectEntries,
  resolveViewport,
  serializeForInlineScript,
  type BrowserRuntime,
} from './browserRsbuild';
import {
  takeBrowserV8Coverage,
  type BrowserV8CoverageResourceStore,
} from './browserV8Coverage';
import { getHeadlessConcurrency } from './concurrency';
import { createConcurrencyLimiter } from './concurrencyLimiter';
import { createBrowserWatchCoordinator } from './browserWatchCoordinator';
import { createHeadedScheduler } from './headedScheduler';
import { createHeadlessScheduler } from './headlessScheduler';
import {
  matchBrowserScreenshot,
  ScreenshotMismatchError,
  type ScreenshotMatchOptions,
  type ScreenshotMatchOutcome,
} from './screenshotSnapshots';
import {
  BrowserSecurityError,
  isPathStrictlyWithinRoot,
  resolveCanonicalPath,
  resolveContainedPath,
} from './pathContainment';
import type {
  BrowserDispatchRequest,
  BrowserHostConfig,
  BrowserProjectRuntime,
  BrowserRpcRequest,
  RunnerEnvelope,
  SnapshotRpcMethod,
  SnapshotRpcMethodResult,
  SnapshotRpcRequest,
  TestFileInfo,
} from './protocol';
import {
  DISPATCH_MESSAGE_TYPE,
  DISPATCH_NAMESPACE_BROWSER,
  getFileTaskId,
  NO_RPC_TIMEOUT,
  toWireRow,
  validateBrowserRpcRequest,
} from './protocol';
import {
  type BrowserProvider,
  type BrowserProviderImplementation,
  type BrowserProviderPage,
  type BrowserV8CoverageCollector,
  getBrowserProviderImplementation,
} from './providers';
import {
  type FatalPayload,
  type LogPayload,
  type TestCaseStartPayload,
  type TestFileReadyPayload,
  type TestFileStartPayload,
  type TestSuiteResultPayload,
  type TestSuiteStartPayload,
  toError,
} from './hostPayloads';
import {
  loadSourceMapWithCache,
  normalizeJavaScriptUrl,
  type SourceMapPayload,
} from './sourceMap/sourceMapLoader';
import { collectWatchTestFiles } from './watchRerunPlanner';
import {
  expandToRows,
  getMixedLaneConcurrency,
  groupRowsByProject,
  type BrowserWatchSession,
  type DispatchLanes,
  type DispatchPageResolver,
} from './schedulerSeam';
import { cleanupWatchRuntime, watchContext } from './watchRuntime';
import { createWatchSignals } from './watchSignals';

/**
 * Monotonic counter for synthetic per-file Perfetto `pid` values in `--trace`
 * mode. Browser host runs every test file inside the same Node process, so
 * without an override every file would emit events under the same `pid` and
 * share a single track labelled `worker <hostPid>`. Giving each file its own
 * synthetic `pid` makes the track title surface the file path instead,
 * matching node mode's default `isolate: true` behavior. The 1_000_000_000
 * base keeps each synthetic `pid` well clear of real OS `pid` values in
 * mixed-mode traces.
 */
let nextBrowserFilePid = 1_000_000_000;

// ============================================================================
// Utility Functions
// ============================================================================

const getMaxTestTimeoutForRpc = (projects: InternalProjectContext[]): number =>
  Math.max(
    ...projects.map(
      (p) => p.normalizedConfig.testTimeout ?? DEFAULT_TEST_TIMEOUT,
    ),
  );

const getFailureScreenshotDirectory = (
  projectRoot: string,
  projectName: string,
  testPath: string,
  browserName?: string,
): string => {
  const fileHash = createHash('sha256')
    .update(
      JSON.stringify([
        projectName,
        browserName ?? '',
        getTestPathKey(testPath),
      ]),
    )
    .digest('hex')
    .slice(0, 16);
  const safeFileName = basename(testPath)
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .slice(0, 200);
  return join(
    projectRoot,
    '.rstest',
    'screenshots',
    `${safeFileName}-${fileHash}`,
  );
};

const saveFailureScreenshot = async ({
  projectRoot,
  projectName,
  testPath,
  testName,
  browserName,
  image,
}: {
  projectRoot: string;
  projectName: string;
  testPath: string;
  testName: string;
  browserName?: string;
  image: Buffer;
}): Promise<string> => {
  const safeName =
    testName
      .replace(/[^a-zA-Z0-9_-]+/g, '-')
      .slice(0, 140)
      .replace(/^-+|-+$/g, '') || 'test';
  const directory = getFailureScreenshotDirectory(
    projectRoot,
    projectName,
    testPath,
    browserName,
  );
  await fs.mkdir(directory, { recursive: true });
  const timestamp = new Date()
    .toISOString()
    .slice(0, 19)
    .replace(/[-:]/g, '')
    .replace('T', '-');
  const basePath = join(directory, `${safeName}-${timestamp}`);
  for (let index = 1; ; index++) {
    const filepath =
      index === 1 ? `${basePath}.png` : `${basePath}-${index}.png`;
    try {
      await fs.writeFile(filepath, image, { flag: 'wx' });
      return filepath;
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !('code' in error) ||
        error.code !== 'EEXIST'
      ) {
        throw error;
      }
    }
  }
};

const resolveProviderForTestPath = ({
  testPath,
  projectName,
  browserProjects,
}: {
  testPath: string;
  projectName?: string;
  browserProjects: BrowserProviderProject[];
}): BrowserProvider => {
  if (projectName) {
    const project = browserProjects.find((item) => item.name === projectName);
    if (!project) {
      throw new Error(
        `Cannot resolve browser provider for project: ${JSON.stringify(projectName)}`,
      );
    }
    return project.provider;
  }

  const normalizedTestPath = normalize(testPath);
  const sortedProjects = [...browserProjects].sort(
    (a, b) => b.rootPath.length - a.rootPath.length,
  );

  for (const project of sortedProjects) {
    if (normalizedTestPath.startsWith(project.rootPath)) {
      return project.provider;
    }
  }

  throw new Error(
    `Cannot resolve browser provider for test path: ${JSON.stringify(testPath)}. ` +
      `Known project roots: ${JSON.stringify(sortedProjects.map((p) => p.rootPath))}`,
  );
};

// ============================================================================

export type BrowserControllerOptions = BrowserTestRunOptions & {
  signal?: AbortSignal;
  /**
   * Watch only: core's watch-cycle driver (see `TestExecutor.onInvalidate`).
   * Its promise settles when the cycle it queued has finalized, which only an
   * explicit request may wait for (see `signalInvalidation`).
   */
  onInvalidate?: ExecutorInvalidationCallback;
  onSelected?: ExecutorRunCycleOptions['onSelected'];
};

export type BrowserControllerResult = BrowserTestRunResult & {
  watchSession?: BrowserWatchSession;
};

export const runBrowserController = async (
  context: InternalContext,
  options?: BrowserControllerOptions,
): Promise<BrowserControllerResult | void> => {
  const {
    allowEmptyRun = false,
    filesOnly = false,
    onTraceEvents,
    env,
    onInvalidate,
  } = options ?? {};
  const buildStart = Date.now();
  // Watch mode changes what this controller *owns*, never who finalizes: core's
  // `finalizeRunCycle` reduces every cycle on both commands. What watch adds is
  // a persistent runtime (reused across controller re-entry), the rerun
  // triggers, and HMR — so the initial run returns a live watch session instead
  // of a deferred `close`.
  const isWatchMode = context.command === 'watch';

  // Per-file PhaseTrackers, populated only when `--trace` is on (caller
  // passes `onTraceEvents`). The browser host shares one Node process across
  // every test file, so each tracker is assigned a synthetic per-file pid
  // (`nextBrowserFilePid`) that lets Perfetto render each file as its own
  // process track with the file path as the title. Keyed by project + browser
  // + path so concurrent copies of an equally-named file keep separate
  // trackers; browsers of one project can run the same file concurrently.
  const phaseTrackers = onTraceEvents
    ? new Map<string, PhaseTracker>()
    : undefined;

  // Explicit projects input (plan output) replaces re-deriving `browser.enabled`
  // projects from `context`, whose `projects` array is mutated during planning.
  // Falls back to re-derivation only when the caller passes no list at all —
  // an explicit empty subset must stay empty, not widen to every project.
  const browserProjects = options?.projects ?? getBrowserProjects(context);
  const projectByName = new Map(
    browserProjects.map((project) => [project.name, project]),
  );
  // One row per `(project, browser)` pair; schedulers expand their work lists
  // through these rows. `runtimeConfig` is projected once per project (shared
  // across its rows) with the post-globalSetup `env` change-set layered
  // between the static base and the user `test.env` config.
  const { rows: projectRuntimeConfigs, launchSpecs } = buildBrowserRuntimeRows(
    browserProjects,
    {
      envOverlay: env,
    },
  );
  // Refresh live per-cycle runtime fields (`testNamePattern` updated by watch
  // `t`/`a` shortcuts) on each row before a rerun executes.
  const syncLiveRuntimeConfig = (): void => {
    for (const row of projectRuntimeConfigs) {
      const project = projectByName.get(row.name);
      const testNamePattern = project
        ? project.normalizedConfig.testNamePattern
        : context.normalizedConfig.testNamePattern;
      row.runtimeConfig = serializableConfig({
        ...row.runtimeConfig,
        testNamePattern,
      });
    }
  };
  // The schedulers partition on the row itself: headless rows share one
  // headless scheduler, and each headed `(project, browser)` row opens its own
  // container window. `useHeadlessDirect` only skips resolving container assets
  // when no row is headed.
  const headedRows = projectRuntimeConfigs.filter((row) => !row.headless);
  const headlessRows = projectRuntimeConfigs.filter((row) => row.headless);
  const useHeadlessDirect = headedRows.length === 0;

  // `onSelected` receives one file entry per run of a file: browser projects
  // contribute one entry per row through the lanes' shared file→row expansion;
  // node projects keep a single unattributed entry. This is the reporter
  // run-start list.
  const rowsByProject = groupRowsByProject(projectRuntimeConfigs);
  // Core sees each row as its own project, named by `row.instanceName`: every
  // payload handed to core carries that name and no browser. Client payloads
  // name their `(project, browser)` row instead, so the host translates them
  // here and keys its own per-file maps by instance name too — a client
  // payload and the core payload it leads to then address the same entry.
  const rowOf = (file: { projectName: string; browserName?: string }) =>
    rowsByProject
      .get(file.projectName)
      ?.find((row) => row.browserName === file.browserName);
  const instanceNameOf = (file: {
    projectName: string;
    browserName?: string;
  }): string => rowOf(file)?.instanceName ?? file.projectName;
  const fileKeyOf = (file: {
    projectName: string;
    testPath: string;
    browserName?: string;
  }): string => reporterFileKey(instanceNameOf(file), file.testPath);
  const expandSelectedFiles = (
    files: { testPath: string; projectName: string }[],
  ): SelectedTestFile[] =>
    files.flatMap((file) => {
      if (!rowsByProject.has(file.projectName)) {
        return [toSelectedTestFile(file.testPath, file.projectName)];
      }
      return expandToRows([file], rowsByProject).map((expanded) =>
        toSelectedTestFile(file.testPath, expanded.row.instanceName),
      );
    });

  const browserSourceMapCache = new Map<string, SourceMapPayload | null>();
  const browserCoverageResources: BrowserV8CoverageResourceStore = {
    assetFiles: new Map(),
    sourceMaps: new Map(),
  };

  const loadBrowserCoverageResources = async (
    filenames: string[],
    resource: keyof BrowserV8CoverageResourceStore,
  ): Promise<Record<string, string>> => {
    const store = browserCoverageResources[resource];
    const loaded: Record<string, string> = {};
    for (const filename of filenames) {
      const value = store.get(filename);
      if (value !== undefined) {
        loaded[filename] = value;
      }
    }
    return loaded;
  };

  const loadBrowserCoverageAssetFiles = (filenames: string[]) =>
    loadBrowserCoverageResources(filenames, 'assetFiles');
  const loadBrowserCoverageSourceMaps = (filenames: string[]) =>
    loadBrowserCoverageResources(filenames, 'sourceMaps');

  const isHttpLikeFile = (file: string): boolean => /^https?:\/\//.test(file);
  let activeRuntime: BrowserRuntime | null = null;

  const isAllowedSourcemapUrl = (urlString: string): boolean => {
    if (!activeRuntime) {
      return false;
    }
    try {
      const origin = new URL(urlString).origin;
      for (const server of activeRuntime.projectServers.values()) {
        if (server.allowedOrigins.has(origin)) {
          return true;
        }
      }
      return false;
    } catch {
      return false;
    }
  };

  const resolveBrowserSourcemap = async (sourcePath: string) => {
    if (!isHttpLikeFile(sourcePath)) {
      return {
        handled: false,
        sourcemap: null,
      };
    }

    const normalizedUrl = normalizeJavaScriptUrl(sourcePath);
    if (!normalizedUrl || !isAllowedSourcemapUrl(normalizedUrl)) {
      return {
        handled: true,
        sourcemap: null,
      };
    }

    if (browserSourceMapCache.has(normalizedUrl)) {
      return {
        handled: true,
        sourcemap: browserSourceMapCache.get(normalizedUrl) ?? null,
      };
    }

    return {
      handled: true,
      sourcemap: await loadSourceMapWithCache({
        jsUrl: normalizedUrl,
        cache: browserSourceMapCache,
      }),
    };
  };

  const getBrowserSourcemap = async (
    sourcePath: string,
  ): Promise<SourceMapPayload | null> => {
    const result = await resolveBrowserSourcemap(sourcePath);
    return result.handled ? result.sourcemap : null;
  };

  /**
   * Build an error BrowserTestRunResult and call onTestRunEnd if needed.
   * Used for early-exit error paths to ensure errors reach the summary report.
   */
  const buildErrorResult = (
    error: Error,
    close?: () => Promise<void>,
  ): BrowserTestRunResult => {
    const elapsed = Math.max(0, Date.now() - buildStart);
    return {
      results: [],
      testResults: [],
      duration: { totalTime: elapsed, buildTime: elapsed, testTime: 0 },
      hasFailure: true,
      unhandledErrors: [error],
      getSourcemap: getBrowserSourcemap,
      resolveSourcemap: resolveBrowserSourcemap,
      close,
    };
  };

  const failWithError = async (
    error: Error,
    cleanup: () => Promise<void>,
  ): Promise<BrowserTestRunResult> => {
    // The error rides the returned result into the cycle outcome, and core's
    // `finalizeRunCycle` raises the exit code from it — on both commands.
    if (!isWatchMode) {
      return buildErrorResult(error, cleanup);
    }

    try {
      return buildErrorResult(error);
    } finally {
      await cleanup();
    }
  };

  const coverageConfig = browserProjects.find(
    (project) => project.normalizedConfig.coverage?.enabled,
  )?.normalizedConfig.coverage;
  const coverageProvider =
    !filesOnly && context.command !== 'list' && coverageConfig?.enabled
      ? await createCoverageProvider(coverageConfig, context.rootPath)
      : null;
  // Validation already guarantees a v8 run selects only chromium rows; the
  // capability check is about the installed provider version, so it reads no
  // browser rows of its own (a multi-run heuristic would go stale).
  const browserCoverageCapabilityError =
    !filesOnly &&
    context.command !== 'list' &&
    coverageConfig?.provider === 'v8' &&
    coverageProvider?.supportsBrowserCoverage !== true
      ? new Error(
          'The installed @rstest/coverage-v8 provider does not support Chromium Browser Mode coverage. ' +
            "Upgrade @rstest/coverage-v8 to the version matching @rstest/core, or use coverage.provider: 'istanbul'.",
        )
      : undefined;

  const containerDevServerEnv = process.env.RSTEST_CONTAINER_DEV_SERVER;
  let containerDevServer: string | undefined;
  let containerDistPath: string | undefined;

  if (!useHeadlessDirect) {
    if (containerDevServerEnv) {
      try {
        containerDevServer = new URL(containerDevServerEnv).toString();
        logger.debug(
          `[Browser UI] Using dev server for container: ${containerDevServer}`,
        );
      } catch (error) {
        const originalError = toError(error);
        originalError.message = `Invalid RSTEST_CONTAINER_DEV_SERVER value: ${originalError.message}`;
        throw originalError;
      }
    }

    if (!containerDevServer) {
      containerDistPath = resolveContainerDist();
    }
  }

  let projectEntries = await resolveProjectEntries(
    context,
    options?.shardedEntries,
    browserProjects,
    { applyFileFilters: !isWatchMode || filesOnly },
  );
  let totalTests = projectEntries.reduce(
    (total, item) => total + item.testFiles.length,
    0,
  );
  const createEmptyRunResult = (): BrowserTestRunResult => {
    const elapsed = Math.max(0, Date.now() - buildStart);
    return {
      results: [],
      testResults: [],
      duration: {
        totalTime: elapsed,
        buildTime: elapsed,
        testTime: 0,
      },
      hasFailure: false,
      getSourcemap: getBrowserSourcemap,
      resolveSourcemap: resolveBrowserSourcemap,
    };
  };

  if (
    totalTests === 0 &&
    !isWatchMode &&
    !hasUserRstestConfigPlugins(browserProjects)
  ) {
    return allowEmptyRun ? createEmptyRunResult() : undefined;
  }
  const enableCliShortcuts = isWatchMode && !context.embedded && isTTY('stdin');
  const browserTempOutputRoot = context.normalizedConfig.output.distPath.root;
  const tempDir =
    isWatchMode && watchContext.runtime
      ? watchContext.runtime.tempDir
      : isWatchMode
        ? join(context.rootPath, browserTempOutputRoot, 'browser', 'watch')
        : join(
            context.rootPath,
            browserTempOutputRoot,
            'browser',
            Date.now().toString(),
          );

  let runtime = isWatchMode ? watchContext.runtime : null;

  const watchSignals = createWatchSignals(onInvalidate);

  if (!runtime) {
    try {
      runtime = await createBrowserRuntime({
        context,
        projectEntries,
        browserProjects,
        launchSpecs,
        shardedEntries: options?.shardedEntries,
        freezeShardedEntries: options?.freezeShardedEntries,
        tempDir,
        isWatchMode,
        containerDistPath,
        containerDevServer,
        configOnly: filesOnly || Boolean(browserCoverageCapabilityError),
        appliedModifyRstestConfigEnvironments:
          options?.appliedModifyRstestConfigEnvironments,
      });
    } catch (error) {
      const cleanup = async () => {
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
      };
      // A compilation failure is a run outcome, the same as on the node side.
      // Unwrapped here, the one place the tag is read: the cycle reports the
      // error the bundler raised, and the driver ends the session after it.
      if (error instanceof CompileFailedError) {
        return {
          ...(await failWithError(error.error, cleanup)),
          failure: 'fatal',
        };
      }
      // Propagate startup failures so core converts them into a failure outcome.
      await cleanup();
      throw error;
    }

    // `filesOnly` is the config-hook discovery boot, which destroys its runtime
    // through the returned `close`. Caching it here would leave the real watch
    // session re-entering on a destroyed runtime.
    if (isWatchMode && !filesOnly && !browserCoverageCapabilityError) {
      watchContext.runtime = runtime;
    }
  }
  activeRuntime = runtime;

  const signal = options?.signal;
  let closePromise: Promise<void> | undefined;
  const closeRuntime = (): Promise<void> => {
    return (closePromise ??=
      isWatchMode && watchContext.runtime === runtime
        ? cleanupWatchRuntime()
        : destroyBrowserRuntime(runtime));
  };
  const onAbort = () => {
    void watchSignals
      .interrupt()
      .then(() => watchSignals.abort())
      .then(closeRuntime)
      .catch((error) => {
        logger.error(color.red(`Error during cleanup: ${error}`));
      });
  };
  // addEventListener does not fire for an already-aborted signal. An abort during
  // runtime creation (browser launch and dev-server compile) must close it here:
  // a throwing cycle never assigns the deferredClose used by non-watch close().
  if (signal?.aborted) {
    await closeRuntime();
    signal.throwIfAborted();
  }
  signal?.addEventListener('abort', onAbort, { once: true });
  const watchState = runtime.watchState;
  const failureScreenshotCleanups = new Map<string, Promise<void>>();
  const queueFailureScreenshotCleanup = async (
    testFile: TestFileInfo,
  ): Promise<void> => {
    // Watch deletions carry no browser name. Apply each instance's policy to
    // its own directory, just as when that instance starts running the file.
    const rows = rowsByProject.get(testFile.projectName) ?? [];
    await Promise.all(
      rows.map(async (row) => {
        const projectServer = runtime.projectServers.get(row.name);
        if (projectServer && !projectServer.permissions.allowWrite) {
          return;
        }
        if (
          (testFile.browserName && testFile.browserName !== row.browserName) ||
          (typeof row.screenshotFailures === 'object' &&
            row.screenshotFailures.clean === false)
        ) {
          return;
        }

        const key = reporterFileKey(row.instanceName, testFile.testPath);
        const directory = getFailureScreenshotDirectory(
          row.projectRoot,
          row.name,
          testFile.testPath,
          row.browserName,
        );
        const cleanup = (
          failureScreenshotCleanups.get(key) ?? Promise.resolve()
        )
          .then(() => fs.rm(directory, { recursive: true, force: true }))
          .catch((error) => {
            logger.warn(
              `Failed to remove stale browser test screenshots for ${testFile.testPath}`,
              error,
            );
          });
        failureScreenshotCleanups.set(key, cleanup);
        try {
          await cleanup;
        } finally {
          if (failureScreenshotCleanups.get(key) === cleanup) {
            failureScreenshotCleanups.delete(key);
          }
        }
      }),
    );
  };

  // Track initial test files for watch mode (unfiltered disk set, including
  // any updates applied by `modifyRstestConfig` during runtime creation).
  const filterWatchTestPaths = (testPaths: string[]): string[] =>
    context.fileFilters === undefined
      ? testPaths
      : filterFiles(testPaths, context.fileFilters, context.rootPath);
  const collectUnfilteredWatchEntries = () =>
    collectProjectEntries(context, browserProjects, {
      applyFileFilters: false,
    });

  if (isWatchMode) {
    watchState.lastTestFiles = collectWatchTestFiles(runtime.projectEntries);
    // Bind the runtime's long-lived watch plugins to THIS entry's trigger —
    // the runtime survives config-change restarts, this closure does not.
    watchState.triggerRerun = async () => {
      await watchSignals.runDispatchRerun();
    };
    watchState.removeFailureScreenshots = (testFiles) => {
      testFiles.forEach((testFile) => {
        void queueFailureScreenshotCleanup(testFile);
      });
    };
    watchState.awaitFailureScreenshotCleanups = async () => {
      await Promise.all(failureScreenshotCleanups.values());
    };
  }

  // A path-scoped shortcut must match a browser entry. Keep its paths on the
  // dispatch call instead of putting them in the shared compiler-change set:
  // an overlapping rebuild can drain that set before the shortcut is planned.
  const hasMatchingTestPath = (
    testPaths: string[],
    files: readonly TestFileInfo[] = watchState.lastTestFiles,
  ): boolean => {
    const wanted = new Set(testPaths.map(getTestPathKey));
    return files.some((file) => wanted.has(getTestPathKey(file.testPath)));
  };

  /**
   * Fold one watch rerun into the `ExecutorCycleOutcome` core's
   * `finalizeRunCycle` reduces. `context.reporterResults` is the cross-cycle
   * accumulator, so filtering it by the rerun's paths is what makes the outcome
   * cycle-scoped. `buildTime` is the drained duration of the change-triggered
   * compile(s) (zero for a shortcut-driven rerun, which compiles nothing).
   */
  const buildRerunOutcome = ({
    rerunTestPaths,
    executedFileKeys,
    testTime,
    rawCoverage,
    unhandledErrors,
  }: {
    rerunTestPaths: string[];
    executedFileKeys?: ReadonlySet<string>;
    testTime: number;
    rawCoverage: unknown[];
    unhandledErrors?: Error[];
  }): ExecutorCycleOutcome => {
    const deletedTestPaths = drainPendingDeletedTestPaths(watchState);
    const rerunPathSet = new Set(rerunTestPaths);
    const matchesCycle = (result: { project: string; testPath: string }) =>
      executedFileKeys
        ? executedFileKeys.has(reporterFileKey(result.project, result.testPath))
        : rerunPathSet.has(result.testPath);
    const rerunResults = context.reporterResults.results.filter(matchesCycle);
    // Watch coverage is per-cycle on both transports: only the files this
    // rerun executed are reported.
    const coverageMap = buildBrowserCoverageMap(rerunResults, coverageProvider);

    return {
      results: rerunResults,
      testResults: context.reporterResults.testResults.filter(matchesCycle),
      errors: unhandledErrors ?? [],
      testPaths: rerunTestPaths,
      deletedTestPaths,
      duration: {
        buildTime: drainPendingBuildTime(watchState),
        testTime,
      },
      coverage:
        coverageMap?.files().length || rawCoverage.length
          ? {
              map: coverageMap?.toJSON(),
              raw: rawCoverage,
              loadAssetFiles: loadBrowserCoverageAssetFiles,
              loadSourceMaps: loadBrowserCoverageSourceMaps,
            }
          : undefined,
      resolveSourcemap: resolveBrowserSourcemap,
    };
  };

  /**
   * The compile failure that ended this session, if one did. Session-wide, not
   * per cycle like `fatalErrorRef`; see `ExecutorCycleOutcome.failure`.
   */
  let fatalCompileError: Error | undefined;

  projectEntries = runtime.projectEntries;
  totalTests = projectEntries.reduce(
    (total, item) => total + item.testFiles.length,
    0,
  );

  const buildTime = Date.now() - buildStart;

  if (filesOnly) {
    return {
      results: [],
      testResults: [],
      duration: {
        totalTime: buildTime,
        buildTime,
        testTime: 0,
      },
      hasFailure: false,
      getSourcemap: getBrowserSourcemap,
      resolveSourcemap: resolveBrowserSourcemap,
      close: closeRuntime,
    };
  }

  if (totalTests === 0 && !isWatchMode) {
    await closeRuntime();
    return allowEmptyRun ? createEmptyRunResult() : undefined;
  }
  if (browserCoverageCapabilityError) {
    await closeRuntime();
    throw browserCoverageCapabilityError;
  }

  // The v8 provider resolves per collector; under a v8 run validation
  // guarantees every launch is chromium, so the default launch names both.
  const defaultLaunch = runtime.launchSpecs[0]!;

  // Collect all test files from project entries with project info
  // Normalize paths to posix format for cross-platform compatibility
  let allTestFiles: TestFileInfo[] = projectEntries.flatMap((entry) =>
    entry.testFiles.map((testPath) => ({
      testPath: normalize(testPath),
      projectName: entry.project.name,
    })),
  );
  if (isWatchMode && context.fileFilters !== undefined) {
    const matchedPaths = new Set(
      filterWatchTestPaths(allTestFiles.map((file) => file.testPath)).map(
        getTestPathKey,
      ),
    );
    allTestFiles = allTestFiles.filter((file) =>
      matchedPaths.has(getTestPathKey(file.testPath)),
    );
  }
  let runStartFailure: Error | undefined;
  try {
    runStartFailure = await options?.onSelected?.(
      expandSelectedFiles(allTestFiles),
    );
  } catch (error) {
    await destroyBrowserRuntime(runtime);
    throw error;
  }
  // A reporter failure aborted the run: core already recorded it, so this
  // cycle contributes an empty result instead of repeating the error.
  if (runStartFailure) {
    await closeRuntime();
    return createEmptyRunResult();
  }

  const maxTestTimeoutForRpc = getMaxTestTimeoutForRpc(browserProjects);
  const screenshotCountsByFile = new Map<
    string,
    Record<ScreenshotMatchOutcome | 'unmatched', number>
  >();
  const initialSnapshotUpdate =
    options?.updateSnapshot ?? context.snapshotManager.options.updateSnapshot;
  let currentUpdateSnapshot: SnapshotUpdateState = initialSnapshotUpdate;

  const projectRunnerUrls = Object.fromEntries(
    [...runtime.projectServers].map(([name, server]) => [
      name,
      `http://localhost:${server.port}`,
    ]),
  );
  const containerRunnerUrl = `http://localhost:${runtime.containerServer.port}`;
  const hostOptions: BrowserHostConfig = {
    rootPath: normalize(context.rootPath),
    projects: projectRuntimeConfigs.map(toWireRow),
    snapshot: {
      updateSnapshot: initialSnapshotUpdate,
    },
    // Container origin (fallback). Per-project runner origins below.
    runnerUrl: containerRunnerUrl,
    projectRunnerUrls,
    debug: isDebug(),
    rpcTimeout: NO_RPC_TIMEOUT,
  };

  const getAllowedExternalSnapshotFiles = async (
    projectName: string | undefined,
    canonicalRoots: readonly string[],
  ): Promise<string[]> => {
    const discoveredFiles = new Set<string>();
    const addProjectFiles = (files: readonly TestFileInfo[]) => {
      for (const file of files) {
        if (!projectName || file.projectName === projectName) {
          discoveredFiles.add(file.testPath);
        }
      }
    };
    addProjectFiles(allTestFiles);
    addProjectFiles(watchState.lastTestFiles);
    if (discoveredFiles.size === 0) {
      return [];
    }

    const canonicalTestPaths = await Promise.all(
      Array.from(discoveredFiles, async (testPath) => {
        try {
          return await resolveCanonicalPath(testPath);
        } catch {
          return null;
        }
      }),
    );
    const allowedExact: string[] = [];
    for (const canonicalTestPath of canonicalTestPaths) {
      if (
        !canonicalTestPath ||
        canonicalRoots.some((root) =>
          isPathStrictlyWithinRoot(canonicalTestPath, root),
        )
      ) {
        continue;
      }
      allowedExact.push(canonicalTestPath);
      // Allow ONLY the exact un-symlinked default snapshot path derived from
      // this host-discovered external test file (never arbitrary sibling files).
      const derivedSnap = normalize(
        resolveSnapshotPathDefault(
          canonicalTestPath,
          context.normalizedConfig.resolveSnapshotPath,
        ),
      );
      allowedExact.push(derivedSnap);
    }
    return allowedExact;
  };

  const resolveProjectSecurityContext = (projectName?: string) => {
    const project = projectName ? projectByName.get(projectName) : undefined;
    const server = projectName
      ? runtime.projectServers.get(projectName)
      : undefined;
    return project
      ? {
          projectName: project.name,
          baseRoot: project.rootPath,
          allowedRoots: [project.rootPath],
          allowWrite:
            server?.permissions.allowWrite ??
            runtime.containerServer.permissions.allowWrite,
        }
      : {
          projectName: undefined,
          baseRoot: context.rootPath,
          allowedRoots: Array.from(
            new Set([
              context.rootPath,
              ...browserProjects.map((item) => item.rootPath),
            ]),
          ),
          allowWrite: runtime.containerServer.permissions.allowWrite,
        };
  };

  const browserProviderProjects: BrowserProviderProject[] = browserProjects.map(
    (project) => ({
      name: project.name,
      rootPath: normalize(project.rootPath),
      provider: project.normalizedConfig.browser.provider,
    }),
  );
  const implementationByProvider = new Map<
    BrowserProvider,
    BrowserProviderImplementation
  >();
  for (const browserProject of browserProviderProjects) {
    if (!implementationByProvider.has(browserProject.provider)) {
      implementationByProvider.set(
        browserProject.provider,
        getBrowserProviderImplementation(browserProject.provider),
      );
    }
  }

  const browserName = defaultLaunch.browserName;
  const v8CoverageCollector: BrowserV8CoverageCollector | null =
    coverageConfig?.provider === 'v8'
      ? (implementationByProvider
          .get(defaultLaunch.provider)
          ?.createV8CoverageCollector?.({ browserName }) ?? null)
      : null;
  const v8Coverage = v8CoverageCollector
    ? {
        start: v8CoverageCollector.start,
        take: (
          page: BrowserProviderPage,
          projectRoot: string,
          projectName?: string,
        ) =>
          takeBrowserV8Coverage({
            collector: v8CoverageCollector,
            fetchTimeout: maxTestTimeoutForRpc,
            page,
            projectUrl:
              projectRunnerUrls[projectName ?? ''] ?? containerRunnerUrl,
            rootPath: normalize(projectRoot),
            sourceMapCache: browserSourceMapCache,
            resourceStore: browserCoverageResources,
          }),
      }
    : undefined;

  // Multi-lane runs install one headless resolver and one headed resolver per
  // container window; the lane is chosen from the REQUEST'S OWN data: a
  // session target names a headless runner page, and a runId names the headed
  // container whose registry minted it.
  const dispatchLanes: DispatchLanes = {
    headed: new Map(),
  };
  const setHeadlessDispatchPageResolver = (
    resolver: DispatchPageResolver,
  ): void => {
    dispatchLanes.headless = resolver;
  };
  const setHeadedDispatchPageResolver = (
    containerId: string,
    resolver: DispatchPageResolver,
  ): void => {
    dispatchLanes.headed!.set(containerId, resolver);
  };
  const resolveDispatchPages = (
    target?: BrowserDispatchRequest['target'],
    runId?: string,
  ): ReturnType<DispatchPageResolver> => {
    if (target?.sessionId) {
      return dispatchLanes.headless?.(target, runId) ?? {};
    }
    const headed = dispatchLanes.headed;
    if (!headed || headed.size === 0) {
      return {};
    }
    if (!runId) {
      return headed.size === 1
        ? headed.values().next().value!(target, runId)
        : {};
    }
    for (const resolve of headed.values()) {
      const resolved = resolve(target, runId);
      if (resolved.containerPage) {
        return resolved;
      }
    }
    return {};
  };

  const dispatchBrowserRpcRequest = async ({
    request,
    target,
    runId,
  }: {
    request: BrowserRpcRequest;
    target?: BrowserDispatchRequest['target'];
    runId?: string;
  }): Promise<unknown> => {
    const timeoutFallbackMs = maxTestTimeoutForRpc;
    const screenshotTimeout =
      request.kind === 'screenshot'
        ? (request.timeout ?? timeoutFallbackMs)
        : 0;
    const screenshotDeadline =
      screenshotTimeout > 0 ? Date.now() + screenshotTimeout : undefined;
    const authoritativeProjectName = target?.projectName ?? request.projectName;
    const projectSecurity = resolveProjectSecurityContext(
      authoritativeProjectName,
    );
    const provider = resolveProviderForTestPath({
      testPath: request.testPath,
      projectName: authoritativeProjectName,
      browserProjects: browserProviderProjects,
    });
    const implementation = implementationByProvider.get(provider);
    if (!implementation) {
      throw new Error(`Browser provider implementation not found: ${provider}`);
    }

    const screenshotProject =
      request.kind === 'screenshot'
        ? projectByName.get(authoritativeProjectName)
        : undefined;
    // `expect` is host-only config carried on the row itself; the request
    // resolves against its own (project, browser) row — falling back to the
    // run-wide default browser when a request omits its own.
    const requestedBrowserName = request.browserName ?? browserName;
    const screenshotRow = screenshotProject
      ? rowOf({
          projectName: screenshotProject.name,
          browserName: requestedBrowserName,
        })
      : undefined;
    const screenshotBrowserName = screenshotRow?.browserName ?? browserName;
    const screenshotConfig = screenshotRow?.expect?.toMatchScreenshot;
    const {
      comparatorOptions,
      screenshotDirectory,
      resolveScreenshotPath,
      ...matcherDefaults
    } = screenshotConfig ?? {};
    const assertionScreenshotOptions = request.args[1] as
      ScreenshotMatchOptions | undefined;
    const screenshotOptions =
      request.kind === 'screenshot'
        ? {
            ...matcherDefaults,
            ...comparatorOptions,
            ...assertionScreenshotOptions,
          }
        : undefined;
    if (
      screenshotOptions &&
      assertionScreenshotOptions?.maxDiffPixels !== undefined &&
      assertionScreenshotOptions.maxDiffPixelRatio === undefined
    ) {
      delete screenshotOptions.maxDiffPixelRatio;
    } else if (
      screenshotOptions &&
      assertionScreenshotOptions?.maxDiffPixelRatio !== undefined &&
      assertionScreenshotOptions.maxDiffPixels === undefined
    ) {
      delete screenshotOptions.maxDiffPixels;
    }
    const dispatchRequest =
      screenshotOptions && request.kind === 'screenshot'
        ? {
            ...request,
            args: [
              request.args[0],
              screenshotOptions,
              ...request.args.slice(2),
            ],
          }
        : request;

    const { runnerPage, containerPage, isRunCurrent } = resolveDispatchPages(
      target,
      runId,
    );

    if (target?.sessionId && !runnerPage) {
      throw new Error(
        `Runner page session not found for browser dispatch: ${target.sessionId}`,
      );
    }

    if (!runnerPage && !containerPage) {
      throw new Error('Browser container page is not initialized');
    }

    const dispatch = (
      matchesScreenshotReference?: (first: Buffer) => Promise<boolean>,
    ) =>
      implementation.dispatchRpc({
        containerPage: runnerPage ? undefined : containerPage,
        runnerPage,
        projectRoot: projectSecurity.baseRoot,
        request: screenshotDeadline
          ? {
              ...dispatchRequest,
              timeout: Math.max(1, screenshotDeadline - Date.now()),
            }
          : dispatchRequest,
        matchesScreenshotReference,
        isRequestCurrent: isRunCurrent,
        timeoutFallbackMs,
      });

    try {
      if (request.kind === 'screenshot') {
        if (request.method === 'captureFailure') {
          if (!projectSecurity.allowWrite) {
            logger.debug(
              `Skipped saving failed browser test screenshot for "${authoritativeProjectName}" because browser write access is disabled.`,
            );
            return;
          }
          const result = await dispatch();
          const project = projectByName.get(authoritativeProjectName);
          const testName = request.args[0];
          if (
            !project ||
            typeof testName !== 'string' ||
            typeof result !== 'string'
          ) {
            throw new Error('Invalid failed-test screenshot response.');
          }
          await failureScreenshotCleanups.get(fileKeyOf(request));
          const filepath = await saveFailureScreenshot({
            projectRoot: project.rootPath,
            projectName: authoritativeProjectName,
            testPath: request.testPath,
            testName,
            browserName: request.browserName,
            image: Buffer.from(result, 'base64'),
          });
          logger.info(`Saved failed browser test screenshot: ${filepath}`);
          return;
        }
        const [testName] = request.args;
        const screenshotAssertionOrdinal = request.args[2];
        if (typeof testName !== 'string') {
          throw new Error('Invalid screenshot matcher response.');
        }
        if (
          screenshotAssertionOrdinal !== undefined &&
          (typeof screenshotAssertionOrdinal !== 'number' ||
            !Number.isInteger(screenshotAssertionOrdinal) ||
            screenshotAssertionOrdinal < 1)
        ) {
          throw new Error('Invalid screenshot assertion ordinal.');
        }
        const outcome = await matchBrowserScreenshot({
          snapshotStore: {
            read: (filepath) =>
              snapshotRpcMethods.readSnapshotBinaryFile(
                filepath,
                authoritativeProjectName,
              ),
            save: (filepath, contentBase64, deadline) =>
              snapshotRpcMethods.saveSnapshotBinaryFile(
                filepath,
                contentBase64,
                deadline,
                authoritativeProjectName,
              ),
            remove: (filepath, deadline) =>
              snapshotRpcMethods.removeSnapshotBinaryFile(
                filepath,
                deadline,
                authoritativeProjectName,
              ),
          },
          testPath: request.testPath,
          rootPath: screenshotProject?.rootPath ?? context.rootPath,
          projectName: authoritativeProjectName,
          testName,
          // Reference paths differentiate per browser: the requesting page's
          // browser id, not the run-wide default, owns the reference directory.
          browserName: screenshotBrowserName,
          captureScreenshot: async (matchesReference) => {
            const result = await dispatch(matchesReference);
            if (result !== null && typeof result !== 'string') {
              throw new Error('Invalid screenshot matcher response.');
            }
            return result;
          },
          includeComparison: Boolean(containerPage && !runnerPage),
          allowWrite: projectSecurity.allowWrite,
          updateSnapshot: currentUpdateSnapshot,
          options: screenshotOptions,
          deadline: screenshotDeadline,
          screenshotAssertionOrdinal,
          screenshotDirectory,
          resolvePath: resolveScreenshotPath,
          platform: process.platform,
        });
        const key = fileKeyOf(request);
        const counts = screenshotCountsByFile.get(key) ?? {
          added: 0,
          updated: 0,
          matched: 0,
          unmatched: 0,
        };
        counts[outcome] += 1;
        screenshotCountsByFile.set(key, counts);
        return outcome;
      }

      return await dispatch();
    } catch (error) {
      if (error instanceof ScreenshotMismatchError) {
        const key = fileKeyOf(request);
        const counts = screenshotCountsByFile.get(key) ?? {
          added: 0,
          updated: 0,
          matched: 0,
          unmatched: 0,
        };
        counts.unmatched += 1;
        screenshotCountsByFile.set(key, counts);
        if (error.comparison) throw error;
      }
      // birpc serializes thrown Errors as `{}` over JSON; throw a string instead.
      if (error instanceof Error) {
        throw error.message;
      }
      throw String(error);
    }
  };

  runtime.dispatchHandlers.set(
    DISPATCH_NAMESPACE_BROWSER,
    async (dispatchRequest) => {
      const request = validateBrowserRpcRequest(dispatchRequest.args);
      return dispatchBrowserRpcRequest({
        request,
        target: dispatchRequest.target,
        runId: dispatchRequest.runId,
      });
    },
  );

  // Each headed scheduler registers its own per-container options under its
  // `containerId`; headless-only runs set the base options as a fallback.
  if (useHeadlessDirect) {
    runtime.setContainerOptions(hostOptions);
  }

  // Track test results from browser runners
  const reporterResults: TestFileResult[] = [];
  const caseResults: TestResult[] = [];
  const fatalErrorRef = { current: null as Error | null };

  // Runner lifecycle events flow through the shared RunnerEventSink (the same
  // pump the node pool uses), so browser mode feeds stateManager and fans out to
  // reporters via one implementation. One sink is bound per browser project up
  // front from the executor's own project plan (`browserProjects`) — never from
  // `context.projects`, which planning mutates to also contain node projects. The
  // previous lazy resolver fell back to `context.projects[0]`, so a browser event
  // could be attributed to a *node* project's config; binding per browser project
  // here removes that fallback and keeps per-project `onConsoleLog` filtering and
  // `resolveSnapshotPath` correct across browser projects that share a relative
  // test path.
  const runnerSinks = new Map<string, RunnerEventSink>(
    projectRuntimeConfigs.map((row) => [
      row.instanceName,
      createRunnerEventSink(context, {
        ...projectByName.get(row.name)!.normalizedConfig,
        name: row.instanceName,
      }),
    ]),
  );
  // Every per-file wire payload carries its owning project name, so routing
  // never derives a project from a test path — concurrent projects can run the
  // same file, and a path-keyed lookup would attribute events to the wrong one.
  // The client resolves its project from the host's own manifest, so a miss is
  // a protocol bug; fail loudly rather than route through another project's
  // config.
  const sinkForProjectName = (projectName: string): RunnerEventSink => {
    const sink = runnerSinks.get(projectName);
    if (!sink) {
      throw new Error(`No runner event sink for project "${projectName}"`);
    }
    return sink;
  };

  // Each project owns its silent-console buffer. Besides preserving each
  // project's config, this keeps concurrent projects that run the same test path
  // from sharing task-id keyed buffered logs. Controllers that are not using
  // `passed-only` never buffer, so lifecycle handlers can flush unconditionally.
  // `writeOriginalLog` is a host-side no-op: page logs have no host "original
  // stream" — the page console and headed terminal forwarding already show them,
  // so re-emitting here would double-print.
  const silentConsoleControllers = new Map<
    string,
    ReturnType<typeof createSilentConsoleController>
  >(
    projectRuntimeConfigs.map((row) => {
      const { silent, disableConsoleIntercept } = projectByName.get(
        row.name,
      )!.normalizedConfig;
      return [
        row.instanceName,
        createSilentConsoleController({
          runtimeConfig: { silent, disableConsoleIntercept },
          emitInterceptedLog: (log) =>
            sinkForProjectName(log.project).onConsoleLog(log),
          writeOriginalLog: () => {},
        }),
      ];
    }),
  );
  const silentConsoleControllerForProjectName = (projectName: string) => {
    const controller = silentConsoleControllers.get(projectName);
    if (!controller) {
      throw new Error(
        `No silent console controller for project "${projectName}"`,
      );
    }
    return controller;
  };

  const resolveSnapshotContainedPath = (
    projectName: string | undefined,
    filepath: unknown,
    operation: string,
    getAllowedExactFiles?: (
      canonicalRoots: readonly string[],
    ) => Promise<readonly string[]>,
  ): Promise<string> => {
    const security = resolveProjectSecurityContext(projectName);
    return resolveContainedPath({
      filepath,
      baseRoot: security.baseRoot,
      allowedRoots: security.allowedRoots,
      allowedExactFiles:
        getAllowedExactFiles ??
        ((canonicalRoots) =>
          getAllowedExternalSnapshotFiles(
            security.projectName,
            canonicalRoots,
          )),
      operation,
    });
  };

  const assertHostWriteAllowed = (
    projectName: string | undefined,
    operation: string,
    filepath: unknown,
    requireSnapshotUpdate = false,
  ): void => {
    const suffix =
      typeof filepath === 'string' && filepath.length > 0
        ? `: ${filepath}`
        : '';
    if (!resolveProjectSecurityContext(projectName).allowWrite) {
      throw new BrowserSecurityError(
        `Browser write access is disabled. Refused to ${operation}${suffix}.`,
      );
    }
    if (requireSnapshotUpdate && currentUpdateSnapshot === 'none') {
      throw new BrowserSecurityError(
        `Snapshot writes are disabled when updateSnapshot is "none". Refused to ${operation}${suffix}.`,
      );
    }
  };

  const assertScreenshotDeadline = (deadline: number | undefined): void => {
    if (deadline !== undefined && Date.now() >= deadline) {
      throw new Error('Screenshot assertion exceeded the active test timeout.');
    }
  };

  const removeContainedSnapshotFile = async (
    filepath: string,
    projectName: string | undefined,
    operation: string,
    requireSnapshotUpdate: boolean,
    deadline?: number,
  ): Promise<void> => {
    assertHostWriteAllowed(
      projectName,
      operation,
      filepath,
      requireSnapshotUpdate,
    );
    const containedPath = await resolveSnapshotContainedPath(
      projectName,
      filepath,
      operation,
    );
    assertScreenshotDeadline(deadline);
    try {
      await fs.unlink(containedPath);
    } catch {
      // ignore if file doesn't exist
    }
  };

  const snapshotRpcMethods = {
    async resolveSnapshotPath(
      testPath: string,
      projectName?: string,
    ): Promise<string> {
      const security = resolveProjectSecurityContext(projectName);
      let allowedExactPromise: Promise<string[]> | undefined;
      const getAllowedExactFiles = (canonicalRoots: readonly string[]) =>
        (allowedExactPromise ??= getAllowedExternalSnapshotFiles(
          security.projectName,
          canonicalRoots,
        ));
      const containedTestPath = await resolveSnapshotContainedPath(
        projectName,
        testPath,
        'resolve snapshot path',
        getAllowedExactFiles,
      );
      const resolved = resolveSnapshotPathDefault(
        containedTestPath,
        context.normalizedConfig.resolveSnapshotPath,
      );
      return resolveSnapshotContainedPath(
        projectName,
        resolved,
        'resolve snapshot path',
        getAllowedExactFiles,
      );
    },
    async readSnapshotFile(
      filepath: string,
      projectName?: string,
    ): Promise<string | null> {
      const containedPath = await resolveSnapshotContainedPath(
        projectName,
        filepath,
        'read snapshot file',
      );
      try {
        return await fs.readFile(containedPath, 'utf-8');
      } catch {
        return null;
      }
    },
    async readSnapshotBinaryFile(
      filepath: string,
      projectName?: string,
    ): Promise<string | null> {
      const containedPath = await resolveSnapshotContainedPath(
        projectName,
        filepath,
        'read snapshot binary file',
      );
      try {
        return (await fs.readFile(containedPath)).toString('base64');
      } catch {
        return null;
      }
    },
    async saveSnapshotFile(
      filepath: string,
      content: string,
      projectName?: string,
    ): Promise<void> {
      assertHostWriteAllowed(
        projectName,
        'write snapshot file',
        filepath,
        true,
      );
      if (typeof content !== 'string') {
        throw new BrowserSecurityError(
          'Invalid snapshot content: expected a string.',
          400,
        );
      }
      const containedPath = await resolveSnapshotContainedPath(
        projectName,
        filepath,
        'write snapshot file',
      );
      await fs.mkdir(dirname(containedPath), { recursive: true });
      await fs.writeFile(containedPath, content, 'utf-8');
    },
    async saveSnapshotBinaryFile(
      filepath: string,
      contentBase64: string,
      deadline?: number,
      projectName?: string,
    ): Promise<void> {
      assertHostWriteAllowed(
        projectName,
        'write snapshot binary file',
        filepath,
      );
      const containedPath = await resolveSnapshotContainedPath(
        projectName,
        filepath,
        'write snapshot binary file',
      );
      const dir = dirname(containedPath);
      await fs.mkdir(dir, { recursive: true });
      assertScreenshotDeadline(deadline);
      const temporaryPath = join(dir, `.${randomUUID()}.tmp`);
      try {
        await fs.writeFile(temporaryPath, Buffer.from(contentBase64, 'base64'));
        assertScreenshotDeadline(deadline);
        await fs.rename(temporaryPath, containedPath);
      } finally {
        await fs.rm(temporaryPath, { force: true });
      }
    },
    removeSnapshotFile: (filepath: string, projectName?: string) =>
      removeContainedSnapshotFile(
        filepath,
        projectName,
        'remove snapshot file',
        true,
      ),
    removeSnapshotBinaryFile: (
      filepath: string,
      deadline?: number,
      projectName?: string,
    ) =>
      removeContainedSnapshotFile(
        filepath,
        projectName,
        'remove snapshot binary file',
        false,
        deadline,
      ),
  };

  const handleTestFileStart = async (
    payload: TestFileStartPayload,
  ): Promise<void> => {
    await queueFailureScreenshotCleanup({
      projectName: payload.projectName,
      browserName: payload.browserName,
      testPath: payload.testPath,
    });
    const project = instanceNameOf(payload);
    const fileKey = reporterFileKey(project, payload.testPath);
    screenshotCountsByFile.delete(fileKey);
    if (phaseTrackers) {
      const tracker = new PhaseTracker({
        trace: { testPath: payload.testPath, project },
        pid: nextBrowserFilePid++,
      });
      tracker.transition('prepare');
      phaseTrackers.set(fileKey, tracker);
    }
    // The client sends `{ testPath, projectName, browserName }`; the sink
    // adapter builds the `TestFileInfo` the reporters and stateManager expect,
    // under the row's instance name.
    await sinkForProjectName(project).onTestFileStart({
      testId: getFileTaskId(payload.testPath),
      testPath: payload.testPath,
      project,
      tests: [],
    });
  };

  const handleTestFileReady = async (
    payload: TestFileReadyPayload,
  ): Promise<void> => {
    phaseTrackers
      ?.get(reporterFileKey(payload.project, payload.testPath))
      ?.transition('tests');
    await sinkForProjectName(payload.project).onTestFileReady(payload);
  };

  const handleTestSuiteStart = async (
    payload: TestSuiteStartPayload,
  ): Promise<void> => {
    phaseTrackers
      ?.get(reporterFileKey(payload.project, payload.testPath))
      ?.recordSuiteStart(payload);
    await sinkForProjectName(payload.project).onTestSuiteStart(payload);
  };

  const handleTestSuiteResult = async (
    payload: TestSuiteResultPayload,
  ): Promise<void> => {
    phaseTrackers
      ?.get(reporterFileKey(payload.project, payload.testPath))
      ?.recordSuiteResult(payload);
    await sinkForProjectName(payload.project).onTestSuiteResult(payload);

    silentConsoleControllerForProjectName(
      payload.project,
    ).flushBufferedLogsForTask({
      taskId: payload.testId,
      status: payload.status,
      taskParentNames: payload.parentNames,
      taskType: 'suite',
      testPath: payload.testPath,
    });
  };

  const handleTestCaseStart = async (
    payload: TestCaseStartPayload,
  ): Promise<void> => {
    phaseTrackers
      ?.get(reporterFileKey(payload.project, payload.testPath))
      ?.recordCaseStart(payload);
    // Fire-and-forget on both transports (the sink does not await case-start).
    sinkForProjectName(payload.project).onTestCaseStart(payload);
  };

  const handleTestCaseResult = async (
    payload: RawTestResult,
  ): Promise<void> => {
    const result = await sinkForProjectName(payload.project).onTestCaseResult(
      payload,
    );
    caseResults.push(result);
    phaseTrackers
      ?.get(reporterFileKey(payload.project, payload.testPath))
      ?.recordCaseResult(payload);

    silentConsoleControllerForProjectName(
      payload.project,
    ).flushBufferedLogsForTask({
      taskId: payload.testId,
      status: payload.status,
      taskParentNames: payload.parentNames,
      taskType: 'case',
      testPath: payload.testPath,
    });
  };

  const handleTestFileComplete = async (
    payload: RawTestFileResult,
  ): Promise<void> => {
    const key = reporterFileKey(payload.project, payload.testPath);
    const screenshotCounts = screenshotCountsByFile.get(key);
    screenshotCountsByFile.delete(key);
    if (screenshotCounts) {
      const snapshotResult = payload.snapshotResult ?? {
        filepath: payload.testPath,
        added: 0,
        fileDeleted: false,
        matched: 0,
        unchecked: 0,
        uncheckedKeys: [],
        unmatched: 0,
        updated: 0,
      };
      payload.snapshotResult = {
        ...snapshotResult,
        added: snapshotResult.added + screenshotCounts.added,
        updated: snapshotResult.updated + screenshotCounts.updated,
        matched: snapshotResult.matched + screenshotCounts.matched,
        unmatched: snapshotResult.unmatched + screenshotCounts.unmatched,
      };
    }
    if (phaseTrackers) {
      const tracker = phaseTrackers.get(key);
      if (tracker) {
        tracker.end();
        const events = tracker.getTraceEvents();
        if (events) onTraceEvents?.(events);
        phaseTrackers.delete(key);
      }
    }

    silentConsoleControllerForProjectName(
      payload.project,
    ).flushBufferedLogsForTask({
      taskId: payload.testId,
      status: payload.status,
      taskParentNames: payload.parentNames,
      taskType: 'file',
      testPath: payload.testPath,
    });

    const result = await sinkForProjectName(payload.project).onTestFileResult(
      payload,
    );
    reporterResults.push(result);
    context.updateReporterResultState([result], result.results);
  };

  const handleLog = async (payload: LogPayload): Promise<void> => {
    const log: RawUserConsoleLog = {
      content: payload.content,
      // Same colored level label as the node worker's CustomConsole.
      name: getPrettyConsoleName(payload.level),
      taskId: payload.taskId,
      taskName: payload.taskName,
      taskParentNames: payload.taskParentNames,
      taskType: payload.taskType,
      testPath: payload.testPath,
      project: instanceNameOf(payload),
      type: payload.type,
      trace: payload.trace,
    };
    silentConsoleControllerForProjectName(log.project).onConsoleLog(log);
  };

  // Every failing file and every fatal error reaches core through the cycle
  // outcome on both commands, so the exit code keeps a single writer:
  // `finalizeRunCycle`.
  const handleFatal = async (payload: FatalPayload): Promise<void> => {
    const error = new Error(payload.message);
    error.stack = payload.stack;
    fatalErrorRef.current = error;
  };

  function runSnapshotRpc<M extends SnapshotRpcMethod>(
    request: Extract<SnapshotRpcRequest, { method: M }>,
    target?: BrowserDispatchRequest['target'],
  ): Promise<SnapshotRpcMethodResult[M]>;
  async function runSnapshotRpc(
    request: SnapshotRpcRequest,
    target?: BrowserDispatchRequest['target'],
  ): Promise<unknown> {
    const projectName = target?.projectName;
    switch (request.method) {
      case 'resolveSnapshotPath':
        return snapshotRpcMethods.resolveSnapshotPath(
          request.args.testPath,
          projectName,
        );
      case 'readSnapshotFile':
        return snapshotRpcMethods.readSnapshotFile(
          request.args.filepath,
          projectName,
        );
      case 'readSnapshotBinaryFile':
        return snapshotRpcMethods.readSnapshotBinaryFile(
          request.args.filepath,
          projectName,
        );
      case 'saveSnapshotFile':
        return snapshotRpcMethods.saveSnapshotFile(
          request.args.filepath,
          request.args.content,
          projectName,
        );
      case 'removeSnapshotFile':
        return snapshotRpcMethods.removeSnapshotFile(
          request.args.filepath,
          projectName,
        );
      default: {
        // Exhaustiveness guard: a new SnapshotRpcRequest method without a case
        // here fails to compile rather than silently returning undefined.
        const _exhaustive: never = request;
        return _exhaustive;
      }
    }
  }

  const createDispatchRouter = (options?: HostDispatchRouterOptions) => {
    return createHostDispatchRouter({
      routerOptions: options,
      runnerCallbacks: {
        onTestFileStart: handleTestFileStart,
        onTestFileReady: handleTestFileReady,
        onTestSuiteStart: handleTestSuiteStart,
        onTestSuiteResult: handleTestSuiteResult,
        onTestCaseStart: handleTestCaseStart,
        onTestCaseResult: handleTestCaseResult,
        onTestFileComplete: handleTestFileComplete,
        onLog: handleLog,
        onFatal: handleFatal,
      },
      runSnapshotRpc,
      extensionHandlers: runtime.dispatchHandlers,
      onDuplicateNamespace: (namespace) => {
        logger.debug(
          `[Dispatch] Skip registering dispatch namespace "${namespace}" because it is already reserved`,
        );
      },
    });
  };

  const projectRoots = new Map(
    projectRuntimeConfigs.map((project) => [project.name, project.projectRoot]),
  );

  const headlessRowNames = new Set(headlessRows.map((row) => row.name));
  const headlessAllTestFiles = allTestFiles.filter((file) =>
    headlessRowNames.has(file.projectName),
  );

  // Always composed lanes: headless rows share one pool-backed lane, and each
  // headed `(project, browser)` row opens its own container window. Any
  // multi-lane run shares one file budget (`pool.maxWorkers`, or the headless
  // default); in watch mode the budget stays unclamped because added files can
  // expand future cycles.
  const totalLanes = (headlessRows.length > 0 ? 1 : 0) + headedRows.length;
  const fileLimiter =
    totalLanes > 1
      ? createConcurrencyLimiter(
          isWatchMode
            ? getHeadlessConcurrency(context, Number.POSITIVE_INFINITY)
            : getMixedLaneConcurrency(context, {
                headlessFiles: headlessAllTestFiles,
                headlessRows,
                headedFiles: allTestFiles,
                headedRows,
              }),
        )
      : undefined;
  const [headless, ...headedLanes] = await Promise.all([
    headlessRows.length > 0
      ? createHeadlessScheduler({
          context,
          launchPool: runtime.launchPool,
          projectServers: runtime.projectServers,
          v8Coverage,
          allTestFiles: headlessAllTestFiles,
          projectRuntimeConfigs: headlessRows,
          fileLimiter,
          hostOptions,
          watchState,
          isWatchMode,
          createDispatchRouter,
          handlers: { handleFatal, handleTestFileComplete },
          watchSignals,
          setDispatchPageResolver: setHeadlessDispatchPageResolver,
        })
      : undefined,
    ...headedRows.map((headedRow) =>
      createHeadedScheduler({
        context,
        runtime,
        headedRow,
        fileLimiter,
        allTestFiles,
        hostOptions,
        v8Coverage,
        projectRoots,
        isWatchMode,
        createDispatchRouter,
        handlers: { handleTestFileComplete },
        fatalErrorRef,
        watchSignals,
        setDispatchPageResolver: setHeadedDispatchPageResolver,
      }),
    ),
  ]).catch(async (error) => {
    // A browser launch failure surfaces from a lane, after the runtime exists.
    // A rejected non-watch cycle has no deferred close, so the runtime closes
    // here; in watch the cycle ends the session and this is its teardown.
    await closeRuntime();
    throw error;
  });
  const testTime = Math.max(
    headless?.testTime ?? 0,
    ...headedLanes.map((lane) => lane.testTime),
  );
  const rawCoverage = [
    ...(headless?.rawCoverage ?? []),
    ...headedLanes.flatMap((lane) => lane.rawCoverage ?? []),
  ];
  const watchSession = isWatchMode
    ? createBrowserWatchCoordinator({
        watchState,
        watchSignals,
        headlessLane: headless,
        headlessRows,
        headedLanes,
        collectProjectEntries: collectUnfilteredWatchEntries,
        filterWatchTestPaths,
        syncRuntimeConfig: (updateSnapshot) => {
          currentUpdateSnapshot = updateSnapshot;
          syncLiveRuntimeConfig();
        },
        onCycleEnd: () => {
          currentUpdateSnapshot = initialSnapshotUpdate;
        },
        logWatchReady: () => logWatchReadyMessage(context, enableCliShortcuts),
        hasMatchingTestPath,
        getFatalCompileError: () => fatalCompileError,
        fatalErrorRef,
        buildRerunOutcome,
      })
    : undefined;
  const close = isWatchMode
    ? undefined
    : async () => {
        await Promise.all([
          headless?.close?.(),
          ...headedLanes.map((lane) => lane.close?.()),
        ]);
        await closeRuntime();
      };

  // The first build must not trigger a duplicate cycle, but a fatal test cycle
  // does not invalidate the session the scheduler already established.
  watchState.hooksEnabled = watchSession !== undefined;

  // Record the error and signal an invalidation; `runCycle` turns it into the fatal outcome.
  watchState.signalFatalCompile = (error) => {
    fatalCompileError ??= error;
    void watchSignals.signalInvalidation([]);
  };

  // A fatal error the run reported outranks its results: it rides the returned
  // outcome into core's finalize, which raises the exit code from it.
  if (fatalErrorRef.current) {
    const errorResult = await failWithError(fatalErrorRef.current, async () => {
      await close?.();
    });
    return {
      ...errorResult,
      rawCoverage,
      loadAssetFiles: loadBrowserCoverageAssetFiles,
      loadSourceMaps: loadBrowserCoverageSourceMaps,
      watchSession,
    };
  }

  context.updateReporterResultState(reporterResults, caseResults);

  return {
    results: reporterResults,
    testResults: caseResults,
    duration: {
      totalTime: buildTime + testTime,
      buildTime,
      testTime,
    },
    hasFailure: reporterResults.some((result) => result.status === 'failed'),
    rawCoverage,
    loadAssetFiles: loadBrowserCoverageAssetFiles,
    loadSourceMaps: loadBrowserCoverageSourceMaps,
    getSourcemap: getBrowserSourcemap,
    resolveSourcemap: resolveBrowserSourcemap,
    // `close` is already `undefined` in watch mode: the watch runtime outlives
    // the cycle and is torn down through `executor.close()`.
    close,
    watchSession,
  };
};
// ============================================================================
// List Browser Tests
// ============================================================================

/**
 * Result from collecting browser tests.
 * This is the return type for listBrowserTests, designed for future extraction
 * to a separate browser package.
 */
export type ListBrowserTestsResult = {
  list: ListCommandResult[];
  close: () => Promise<void>;
};

/**
 * Collect test metadata from browser mode projects without running them.
 * This function creates a headless browser runtime, loads test files,
 * and collects their test structure (describe/test declarations).
 */
export const listBrowserTests = async (
  context: InternalContext,
  options?: ListBrowserTestsOptions,
): Promise<ListBrowserTestsResult> => {
  const browserProjects = options?.projects ?? getBrowserProjects(context);
  const projectEntries = await resolveProjectEntries(
    context,
    options?.shardedEntries,
    browserProjects,
  );
  const totalTests = projectEntries.reduce(
    (total, item) => total + item.testFiles.length,
    0,
  );

  if (totalTests === 0 && !hasUserRstestConfigPlugins(browserProjects)) {
    return {
      list: [],
      close: async () => {},
    };
  }

  const tempDir = join(
    context.rootPath,
    context.normalizedConfig.output.distPath.root,
    'browser',
    `list-${Date.now()}`,
  );

  // Collect projects the rows once: forced headless, so the launch plan and
  // every row's launch key agree.
  const { rows: projectRuntimeConfigs, launchSpecs } = buildBrowserRuntimeRows(
    browserProjects,
    {
      envOverlay: options?.env,
      forceHeadless: true, // Always use headless for list command
    },
  );

  // Create a simplified browser runtime for collect mode
  let runtime: BrowserRuntime;
  try {
    runtime = await createBrowserRuntime({
      context,
      projectEntries,
      browserProjects,
      launchSpecs,
      shardedEntries: options?.shardedEntries,
      freezeShardedEntries: options?.freezeShardedEntries,
      tempDir,
      isWatchMode: false,
      containerDistPath: undefined,
      containerDevServer: undefined,
      configOnly: options?.filesOnly,
      appliedModifyRstestConfigEnvironments:
        options?.appliedModifyRstestConfigEnvironments,
    });
  } catch (error) {
    const providers = [
      ...new Set(
        browserProjects.map((p) => p.normalizedConfig.browser.provider),
      ),
    ];
    logger.error(
      color.red(
        `Failed to initialize browser provider runtime (${providers.join(', ')}).`,
      ),
      error,
    );
    throw error;
  }

  if (options?.filesOnly) {
    const list = runtime.projectEntries.flatMap((entry) =>
      entry.testFiles.map((testPath) => ({
        testPath,
        project: entry.project.name,
        tests: [],
      })),
    );
    await destroyBrowserRuntime(runtime);
    return {
      list,
      close: async () => {},
    };
  }

  // Rows of projects that still have test files, in the plan's project order.
  const rows = projectRuntimeConfigs.filter((row) =>
    runtime.projectEntries.some(
      ({ project, testFiles }) =>
        project.name === row.name && testFiles.length > 0,
    ),
  );
  if (rows.length === 0) {
    await destroyBrowserRuntime(runtime);
    return {
      list: [],
      close: async () => {},
    };
  }

  const hostOptions: Omit<BrowserHostConfig, 'projects'> = {
    rootPath: normalize(context.rootPath),
    snapshot: {
      updateSnapshot: context.snapshotManager.options.updateSnapshot,
    },
    mode: 'collect',
    debug: isDebug(),
    rpcTimeout: NO_RPC_TIMEOUT,
  };

  // Per-page collect watchdog: a test file whose module evaluation stalls must
  // not hang `rstest list` forever.
  const collectTimeoutMs = 30_000;

  const collectFromPage = async (
    page: BrowserProviderPage,
    server: BrowserProjectServer,
    row: BrowserProjectRuntime,
  ): Promise<{
    results: ListCommandResult[];
    error: SerializedError | null;
  }> => {
    const results: ListCommandResult[] = [];
    let error: SerializedError | null = null;
    let collectCompleted = false;
    let resolveCollect: (() => void) | undefined;
    const collectPromise = new Promise<void>((resolve) => {
      resolveCollect = resolve;
    });

    // Expose dispatch function for browser client to send messages. The runner
    // stamps its run identity beside every message; collection ignores it (a
    // collect page is navigated directly, so there is no lease to check) and
    // reads the message the envelope carries.
    await page.exposeFunction(
      DISPATCH_MESSAGE_TYPE,
      (envelope: RunnerEnvelope) => {
        const message = envelope.message;
        switch (message.type) {
          case 'collect-result':
            results.push(message.payload);
            break;
          case 'collect-complete':
            collectCompleted = true;
            resolveCollect?.();
            break;
          case 'fatal': {
            error = message.payload;
            resolveCollect?.();
            break;
          }
          case 'ready':
          case 'log':
            // Ignore these messages during collection
            break;
          default:
            // Log unexpected messages for debugging
            logger.debug(`[List] Unexpected message: ${message.type}`);
        }
      },
    );

    await page.addInitScript(
      `window.__RSTEST_BROWSER_OPTIONS__ = ${serializeForInlineScript({
        ...hostOptions,
        projects: [toWireRow(row)],
        browserName: row.browserName,
      })};`,
    );

    // Navigate to this project's runner page
    await page.goto(`http://localhost:${server.port}/runner.html`, {
      waitUntil: 'load',
    });

    // Wait for collection to complete with the shared collect timeout.
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<void>((resolve) => {
      timeoutId = setTimeout(() => {
        if (!collectCompleted) {
          logger.warn(
            color.yellow(
              `[List] Browser test collection timed out after ${collectTimeoutMs}ms`,
            ),
          );
        }
        resolve();
      }, collectTimeoutMs);
    });

    await Promise.race([collectPromise, timeoutPromise]);

    // Clear timeout to prevent Node.js from waiting for it
    if (timeoutId) {
      clearTimeout(timeoutId);
    }

    return { results, error };
  };

  const cleanup = () => destroyBrowserRuntime(runtime);
  const limiter = createConcurrencyLimiter(
    getHeadlessConcurrency(context, rows.length),
  );
  // Each row evaluates the project's manifest in an isolated context, but
  // rows of the same project still share its build and dev server.
  const collections = rows.map((row) =>
    limiter.run(async () => {
      const server = runtime.projectServers.get(row.name)!;
      const lease = await runtime.launchPool.acquire(row.launchKey);
      try {
        const browserContext = await lease.browser.newContext({
          providerOptions: row.providerOptions,
          viewport: resolveViewport(row.viewport),
        });
        try {
          const page = await browserContext.newPage();
          return await collectFromPage(page, server, row);
        } finally {
          await browserContext.close().catch(() => {});
        }
      } finally {
        lease.release();
      }
    }),
  );
  const collected = await Promise.all(collections).catch(async (error) => {
    // Destroy the shared runtime first: closing the browsers and dev servers
    // settles in-flight siblings at once, and every task's finally (context
    // close, lease release) still completes before the rethrow.
    await cleanup();
    await Promise.allSettled(collections);
    throw error;
  });
  const collectResults = collected.flatMap((entry) => entry.results);
  const fatalError = collected.find((entry) => entry.error)?.error ?? null;

  if (fatalError) {
    await cleanup();
    // Return error in the result format instead of throwing
    const errorResult: ListCommandResult = {
      testPath: '',
      project: '',
      tests: [],
      errors: [
        {
          name: 'BrowserCollectError',
          message: fatalError.message,
          stack: fatalError.stack,
          cause: fatalError.cause,
        },
      ],
    };
    return {
      list: [errorResult],
      close: async () => {},
    };
  }

  return {
    list: collectResults,
    close: cleanup,
  };
};
