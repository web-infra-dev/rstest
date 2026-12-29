import type { RssTrace } from '../utils/traceRss';
import { fileURLToPath } from 'node:url';
import type { SnapshotUpdateState } from '@vitest/snapshot';
import { dirname, resolve } from 'pathe';
import type {
  CoverageMapData,
  EntryInfo,
  SerializedError,
  InternalContext,
  InternalProjectContext,
  RuntimeRPC,
  RawTestFileResult,
  RawTestInfo,
  RawTestResult,
  TestFileResult,
  TestResult,
  TestEnvironmentModuleReference,
  WorkerSourceMaps,
} from '../types';
import {
  getFileTaskId,
  isDeno,
  logger,
  resolveColorEnabled,
  toError,
} from '../utils';
import { toSerializedError } from '../utils/error';
import { type TraceEvent, type TraceSpan, noopTraceSpan } from '../utils/trace';
import {
  getHostExecArgv,
  getNumCpus,
  isVmPoolType,
  parseMemoryLimit,
  parseWorkers,
} from '../utils/workers';
import { assertWorkerEnvironmentOptions } from './workerOptions';
import { getEnvironmentKey } from '../core/environment/environmentGroups';
import { formatTestEnvironmentPrebundleFallbackWarning } from '../core/environment/envDependencies';
import { projectRuntimeConfig } from '../core/execution/runtimeConfigProjection';
import { composeWorkerEnv } from '../core/environment/workerEnv';
import {
  prepareAssetFilesForIPC,
  supportsBinaryWorkerIPC,
} from '../utils/assetFiles';
import {
  type BundleCoverageResult,
  isBundleCoverageDebugEnabled,
} from '../core/build/bundleCoverage';
import {
  createRunnerEventSink,
  type RunnerEventSink,
  sinkToRuntimeRpc,
} from '../core/execution/runnerEventSink';
import { getWorkerReporterOptions, reporterFileKey } from '../reporter/utils';
import { MAX_OOM_ATTEMPTS, Pool, PoolCycleCancelledError } from './pool';
import { WorkerOomKillError } from './poolRunner';
import type { PoolTask, PoolWorkerKind } from './types';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Loader failures abort the run; the `runTests` and `collectTests` catch
// handlers unwrap them instead of building worker crash results.
class AssetLoadError extends Error {
  constructor(cause: unknown) {
    super('Failed to load test assets', { cause });
  }
}

const getWorkerConfig = (
  context: InternalContext,
  project: InternalProjectContext,
) => {
  const runtimeConfig = projectRuntimeConfig(project, {
    envMode: 'inherit',
    env: composeWorkerEnv(context.workerEnv),
  });
  return {
    runtimeConfig,
    ...getWorkerReporterOptions(context.reporters),
    color: resolveColorEnabled(runtimeConfig.env),
    deletedEnvKeys: Object.keys(context.workerEnv).filter(
      (key) => context.workerEnv[key] === undefined,
    ),
  };
};

const WORKER_CACHE_MAX_BYTES = 64 * 1024 * 1024;

const getWorkerCacheLimit = (memoryLimit: number | undefined): number =>
  memoryLimit === undefined
    ? WORKER_CACHE_MAX_BYTES
    : Math.min(WORKER_CACHE_MAX_BYTES, Math.floor(memoryLimit / 4));

const getAssetNames = (
  entryInfo: EntryInfo,
  setupAssets: string[],
  allAssetNames: string[] | undefined,
  federation: boolean,
): string[] => {
  const entryAssetNames =
    federation && allAssetNames
      ? allAssetNames.filter((name) => !name.endsWith('.map'))
      : entryInfo.files!;

  return Array.from(new Set([...entryAssetNames, ...setupAssets]));
};

const getNodeExecArgv = () => {
  return [
    '--experimental-vm-modules',
    '--experimental-import-meta-resolve',
    '--disable-warning=ExperimentalWarning',
  ];
};

/** Shared parameter type for `runTests` and `collectTests`. */
type PoolDispatchParams = {
  testEnvironmentModule?: TestEnvironmentModuleReference;
  entries: EntryInfo[];
  assetNames: string[];
  getAssetFiles: (names: string[]) => Promise<Record<string, Buffer>>;
  getSourceMaps: (names: string[]) => Promise<Record<string, string>>;
  getCompressedSourceMaps?: (
    names: string[],
  ) => Promise<Record<string, Buffer>>;
  diskSourceMapPaths?: Record<string, string>;
  setupEntries: EntryInfo[];
  updateSnapshot: SnapshotUpdateState;
  project: InternalProjectContext;
  /** Per-compile id threaded to the worker for rebuild-boundary cache flushing (#1373). Defaults to `0`. */
  buildId?: number;
};

/**
 * Build a `PoolTask` for a single entry.  Shared by `runTests` and
 * `collectTests` so the option-assembly logic lives in one place.
 */
const buildTask = async ({
  type,
  workerKind,
  entryInfo,
  index,
  context,
  project,
  workerConfig: {
    runtimeConfig,
    deletedEnvKeys,
    color,
    skipFileReady,
    skipSuiteEvents,
  },
  setupEntries,
  setupAssets,
  assetNames,
  updateSnapshot,
  getAssetFiles,
  getSourceMaps,
  getCompressedSourceMaps,
  diskSourceMapPaths: projectDiskSourceMapPaths,
  rpcMethods,
  getKnownCoverageStructures,
  traceSpan,
  testEnvironmentModule,
  buildId = 0,
  workerCacheLimit,
  captureBundleCoverage = false,
}: {
  type: 'run' | 'collect';
  workerKind: PoolWorkerKind;
  entryInfo: EntryInfo;
  index: number;
  context: InternalContext;
  project: InternalProjectContext;
  workerConfig: ReturnType<typeof getWorkerConfig>;
  setupEntries: EntryInfo[];
  setupAssets: string[];
  assetNames: string[];
  updateSnapshot: SnapshotUpdateState;
  getAssetFiles: PoolDispatchParams['getAssetFiles'];
  getSourceMaps: PoolDispatchParams['getSourceMaps'];
  getCompressedSourceMaps?: PoolDispatchParams['getCompressedSourceMaps'];
  diskSourceMapPaths?: PoolDispatchParams['diskSourceMapPaths'];
  rpcMethods: Omit<RuntimeRPC, 'getAssetsByEntry'>;
  getKnownCoverageStructures?: PoolTask['getKnownCoverageStructures'];
  traceSpan: TraceSpan;
  testEnvironmentModule?: TestEnvironmentModuleReference;
  buildId?: number;
  workerCacheLimit?: number;
  captureBundleCoverage?: boolean;
}): Promise<{
  task: PoolTask;
  bundleCoverageAssets?: Record<string, number>;
}> => {
  const bundleCoverageAssets: Record<string, number> | undefined =
    captureBundleCoverage ? {} : undefined;
  const taskAssetNames = getAssetNames(
    entryInfo,
    setupAssets,
    assetNames,
    project.normalizedConfig.federation,
  );
  // Bundle coverage records inputs through the host asset loader.
  let diskSourceMapPaths: Record<string, string> | undefined;
  if (projectDiskSourceMapPaths && !captureBundleCoverage) {
    diskSourceMapPaths = {};
    for (const name of taskAssetNames) {
      const mapPath = projectDiskSourceMapPaths[name];
      if (mapPath) diskSourceMapPaths[name] = mapPath;
    }
  }
  const loadWorkerSourceMaps: (names: string[]) => Promise<WorkerSourceMaps> =
    getCompressedSourceMaps && supportsBinaryWorkerIPC(workerKind)
      ? getCompressedSourceMaps
      : getSourceMaps;
  const getAssets = async (
    requestedAssetNames = taskAssetNames,
    requestedSourceMapNames = requestedAssetNames,
  ) => {
    const [neededFiles, neededSourceMaps] = await Promise.all([
      getAssetFiles(requestedAssetNames),
      loadWorkerSourceMaps(requestedSourceMapNames),
    ]);
    const assets = {
      assetFiles: neededFiles,
      sourceMaps: neededSourceMaps,
    };
    if (bundleCoverageAssets) {
      for (const [name, content] of Object.entries(assets.assetFiles)) {
        bundleCoverageAssets[name] = content.byteLength;
      }
    }
    return {
      ...assets,
      assetFiles: prepareAssetFilesForIPC(assets.assetFiles, workerKind),
    };
  };
  const traceArgs = {
    project: project.name,
    testPath: entryInfo.testPath,
    type,
  };

  const colorEnvKey = JSON.stringify({
    FORCE_COLOR: runtimeConfig.env.FORCE_COLOR,
    NO_COLOR: runtimeConfig.env.NO_COLOR,
  });
  // Known limit: the config portion is `stableJson`, so environment option
  // values JSON cannot express (an `html` ArrayBuffer, a `beforeParse`
  // function, a `virtualConsole` instance) collapse to identical bytes —
  // two projects differing only in such values may share a worker's
  // environment under `isolate: false`. Accepted as too narrow to guard;
  // if it ever matters, fall back to a project-scoped key when the config
  // is not JSON-representable instead of trying to serialize those values.
  const environmentKey = [
    getEnvironmentKey(runtimeConfig.testEnvironment, testEnvironmentModule),
    colorEnvKey,
  ].join('\0');

  return {
    task: {
      worker: workerKind,
      type,
      reuseKey: isVmPoolType(workerKind) ? colorEnvKey : environmentKey,
      getKnownCoverageStructures,
      // Bundle coverage bypasses the worker cache to capture every task's assets.
      loadAssets:
        !diskSourceMapPaths &&
        (workerCacheLimit === undefined || captureBundleCoverage) &&
        !project.normalizedConfig.federation
          ? () =>
              traceSpan('host:get-assets-by-entry', 'host', getAssets, {
                ...traceArgs,
                mode: 'eager',
              }).catch((error: unknown) => {
                throw new AssetLoadError(error);
              })
          : undefined,
      options: {
        entryInfo,
        assetNames: taskAssetNames,
        diskSourceMapPaths,
        environmentKey,
        context: {
          outputModule: project.outputModule,
          taskId: index + 1,
          buildId,
          project: project.name,
          pool: workerKind,
          rootPath: context.rootPath,
          projectRoot: project.rootPath,
          runtimeConfig,
          testEnvironmentModule,
          workerCacheLimit: captureBundleCoverage
            ? undefined
            : workerCacheLimit,
          trace: context.trace,
        },
        deletedEnvKeys,
        color,
        type,
        setupEntries,
        skipFileReady,
        skipSuiteEvents,
        updateSnapshot,
      },
      rpcMethods: {
        ...rpcMethods,
        // Reused workers use this path for their asset cache; federation
        // also requires lazy delivery.
        getAssetsByEntry: (requestedAssetNames, requestedSourceMapNames) =>
          traceSpan(
            'host:get-assets-by-entry',
            'host',
            () => getAssets(requestedAssetNames, requestedSourceMapNames),
            { ...traceArgs, mode: 'rpc' },
          ),
      },
    },
    bundleCoverageAssets,
  };
};

/**
 * Convert a worker crash or pool error into a fail-status `TestFileResult`.
 *
 * Returns the file result plus the synthetic `crashedResults` (the cases that
 * were running at crash time). The caller replays those through the live
 * `onTestCaseResult` reporter hook so incremental reporters stay consistent
 * with the final totals — they are already included in `fileResult.results`.
 */
const workerErrorToResult = (
  err: unknown,
  testPath: string,
  projectName: string,
  context: InternalContext,
): { fileResult: RawTestFileResult; crashedResults: RawTestResult[] } => {
  const error = toSerializedError(toError(err));

  error.fullStack = true;
  // A host-side stack would only point at rstest internals.
  if (
    err instanceof WorkerOomKillError ||
    error.message.includes('Worker exited unexpectedly')
  ) {
    delete error.stack;
  }

  const runningModule = context.stateManager.runningModules.get(
    reporterFileKey(projectName, testPath),
  );
  const runningTests = runningModule?.runningTests;
  const completedResults = runningModule?.results || [];

  let results: RawTestResult[] = completedResults;
  let crashedResults: RawTestResult[] = [];
  // The crash error stays at the file level unless we can attribute it to a
  // running case below, in which case it moves onto that case.
  let errors = [error];

  // When the worker dies mid-test, attribute the crash to the test case(s) that
  // were running so they surface as failed test cases in the `Tests` totals,
  // instead of the case silently vanishing from the counts (#1535).
  if (runningTests?.length) {
    crashedResults = runningTests.map((test) => ({
      testId: test.testId,
      status: 'failed',
      name: test.name,
      testPath: test.testPath,
      parentNames: test.parentNames,
      project: test.project,
      errors: [error],
    }));

    results = [...completedResults, ...crashedResults];
    // The error is attributed to the crashed case(s) above; keep it off the
    // file-level result so the failing-tests summary doesn't print it twice.
    errors = [];
  }

  return {
    fileResult: {
      testId: getFileTaskId(testPath),
      project: projectName,
      testPath,
      status: 'failed',
      name: '',
      results,
      errors,
    },
    crashedResults,
  };
};

export const createPool = async ({
  context,
  rss,
}: {
  context: InternalContext;
  rss?: RssTrace;
}): Promise<{
  readonly compileCacheDir: string | undefined;
  runTests: (
    params: PoolDispatchParams & {
      /** When provided, coverage data is passed to this callback immediately for caller-owned merging. */
      onCoverageResult?: (coverage: CoverageMapData) => void;
      onRawCoverageResult?: (coverage: unknown) => void;
      getKnownCoverageStructures?: PoolTask['getKnownCoverageStructures'];
      /** Perfetto trace events forwarded for caller-owned dumping. */
      onTraceEvents?: (events: TraceEvent[]) => void;
      /** Records host-side pool slices in the caller-owned Perfetto trace. */
      traceSpan: TraceSpan;
      /** Fired once every entry in this batch has entered the pool queue. */
      onEnqueued?: () => void;
      /** Per-cycle cancellation signal for session-preserving cancel. */
      signal?: AbortSignal;
    },
  ) => Promise<{
    results: TestFileResult[];
    testResults: TestResult[];
    bundleCoverage: BundleCoverageResult[];
  }>;
  collectTests: (params: PoolDispatchParams) => Promise<
    {
      tests: RawTestInfo[];
      testPath: string;
      errors?: SerializedError[];
      project: string;
    }[]
  >;
  /**
   * Tear down worker-scoped fixtures before a one-shot run is finalized.
   * Watch mode keeps workers alive across cycles and owns this at shutdown.
   */
  cleanupWorkerFixtures: () => Promise<Error[]>;
  /** Drain errors from reusable workers retired during a watch cycle. */
  drainWorkerStopErrors: () => Promise<Error[]>;
  /** Drop the idle retention floor once no more tasks will be submitted. */
  drainIdle: () => void;
  /** Wait for background-stopping runners (e.g. after cycle cancel) to release their slots. */
  drainStoppingRunners: () => Promise<void>;
  interrupt: () => void;
  close: () => Promise<void>;
}> => {
  const numCpus = getNumCpus();

  const {
    normalizedConfig: { pool: poolOptions, isolate },
  } = context;

  const workerKind: PoolWorkerKind = poolOptions.type ?? 'forks';

  const recommendCount =
    context.command === 'watch'
      ? Math.max(Math.floor(numCpus / 2), 1)
      : Math.max(numCpus - 1, 1);

  const maxWorkers = poolOptions.maxWorkers
    ? parseWorkers(poolOptions.maxWorkers, numCpus)
    : recommendCount;

  // Internal idle-runner floor for `isolate: false`. It is not user-tunable
  // (no public `pool.minWorkers`), so it can never exceed `maxWorkers`.
  const minWorkers = Math.min(maxWorkers, recommendCount);
  const memoryLimit = isVmPoolType(workerKind)
    ? parseMemoryLimit(poolOptions.memoryLimit ?? 1 / maxWorkers)
    : workerKind === 'forks' &&
        isolate === false &&
        poolOptions.memoryLimit !== undefined
      ? parseMemoryLimit(poolOptions.memoryLimit)
      : undefined;
  // Only a worker that runs more than one file can reuse its assets.
  const workerCacheLimit =
    isVmPoolType(workerKind) || isolate === false
      ? getWorkerCacheLimit(memoryLimit)
      : undefined;

  const { coverage } = context.normalizedConfig;
  // Deserialized bytecode can lose the precise source positions V8 coverage needs.
  const v8Coverage = coverage?.enabled && coverage.provider === 'v8';
  const pool = new Pool({
    prewarm:
      !v8Coverage && (workerKind === 'forks' || workerKind === 'threads')
        ? workerKind
        : undefined,
    workerEntry: resolve(__dirname, './worker.js'),
    // VM pools amortize worker startup while recreating the VM realm for every
    // file, so host worker reuse is independent of the user's isolate setting.
    // VM runtime lifecycle branches remain file-scoped by pool type.
    isolate: isVmPoolType(workerKind) ? false : isolate,
    // VM contexts can retain module and realm allocations until their worker
    // exits. Recycle from the worker's own V8 heap report, like Jest and
    // Vitest, while keeping the worker alive below the limit. The default
    // gives each VM worker an equal share of the machine memory.
    memoryLimit,
    maxWorkers,
    minWorkers,
    rss,
    // Node keeps the last value of a single-value flag, so user flags follow
    // host flags; rstest's required flags stay last so users cannot disable them.
    execArgv: [
      ...getHostExecArgv(workerKind, process.execArgv),
      ...(poolOptions?.execArgv ?? []),
      ...(isDeno ? [] : getNodeExecArgv()),
    ],
    onTestEnvironmentFallback: ({ packageName, reason }) => {
      logger.warn(
        formatTestEnvironmentPrebundleFallbackWarning(packageName, reason),
      );
    },
  });

  const createProjectSink = (
    project: InternalProjectContext,
  ): RunnerEventSink =>
    createRunnerEventSink(context, project.normalizedConfig);
  const captureBundleCoverage = isBundleCoverageDebugEnabled();

  return {
    compileCacheDir: pool.compileCacheDir,
    runTests: async ({
      testEnvironmentModule,
      entries,
      assetNames,
      getAssetFiles,
      getSourceMaps,
      getCompressedSourceMaps,
      diskSourceMapPaths,
      setupEntries,
      project,
      updateSnapshot,
      buildId,
      onCoverageResult,
      onRawCoverageResult,
      getKnownCoverageStructures,
      onTraceEvents,
      traceSpan,
      onEnqueued,
      signal,
    }) => {
      const projectName = project.name;
      const workerConfig = getWorkerConfig(context, project);
      assertWorkerEnvironmentOptions(
        workerConfig.runtimeConfig.testEnvironment.options,
        workerKind,
      );
      const sink = createProjectSink(project);
      const rpcMethods = sinkToRuntimeRpc(sink);
      const setupAssets = setupEntries.flatMap((entry) => entry.files || []);

      // Preserve perf-sorted slot claims even if task preparation finishes out
      // of order. Asset reads begin only after dispatch acquires a runner.
      let dispatchGate: Promise<void> = Promise.resolve();

      const entryPromises = entries.map(async (entryInfo, index) => {
        const gate = dispatchGate;
        let releaseGate!: () => void;
        dispatchGate = new Promise<void>((r) => {
          releaseGate = r;
        });

        try {
          if (pool.closing || signal?.aborted) return;
          const traceArgs = {
            project: projectName,
            testPath: entryInfo.testPath,
          };
          const { task, bundleCoverageAssets } = await traceSpan(
            'host:build-task',
            'host',
            () =>
              buildTask({
                type: 'run',
                workerKind,
                entryInfo,
                index,
                context,
                project,
                workerConfig,
                setupEntries,
                setupAssets,
                assetNames,
                updateSnapshot,
                getAssetFiles,
                getSourceMaps,
                getCompressedSourceMaps,
                diskSourceMapPaths,
                rpcMethods,
                getKnownCoverageStructures,
                traceSpan,
                testEnvironmentModule,
                buildId,
                workerCacheLimit,
                captureBundleCoverage,
              }),
            traceArgs,
          );

          task.signal = signal;
          task.onRetry = (attempt, ceiling) => {
            rss?.record('worker:retry', {
              ...traceArgs,
              attempt,
              ceiling,
              signal: 'SIGKILL',
            });
            sink.discardAttempt(entryInfo.testPath);
            logger.warn(
              `${entryInfo.testPath}: worker killed by SIGKILL (likely OOM), attempt ${attempt}/${MAX_OOM_ATTEMPTS}; re-running with concurrency ceiling ${ceiling}`,
            );
          };
          await gate;
          if (pool.closing || signal?.aborted) return;
          // `pool.runTest` claims a slot (or parks in `slotWaiters`)
          // synchronously before its first await, and `traceSpan` invokes
          // its callback synchronously, so releasing after this returns
          // preserves the exact enqueue order.
          const resultPromise = traceSpan(
            'host:pool-run-test',
            'host',
            () => pool.runTest(task),
            { ...traceArgs, worker: task.worker },
          );
          releaseGate();

          const result = await resultPromise.catch(async (err: unknown) => {
            if (err instanceof AssetLoadError) throw err.cause;
            // Closing or cycle cancel deliberately rejects queued and running
            // tasks. They must not become worker-crash results during cancellation.
            if (
              pool.closing ||
              signal?.aborted ||
              err instanceof PoolCycleCancelledError
            ) {
              return;
            }
            const { fileResult, crashedResults } = workerErrorToResult(
              err,
              entryInfo.testPath,
              projectName,
              context,
            );
            // Each crashed case already fired `onTestCaseStart`; complete the
            // pair with a live `onTestCaseResult` so incremental reporters
            // (dot, custom accounting) render it, matching the final totals.
            // Counting stays sourced from `fileResult.results`, so the state
            // manager is intentionally not touched here to avoid
            // double-counting.
            for (const caseResult of crashedResults) {
              await sink.emitTestCaseResult(caseResult);
            }
            return fileResult;
          });

          if (!result || pool.closing || signal?.aborted) return;

          if (result.coverage) {
            onCoverageResult?.(result.coverage);
            delete result.coverage;
          }
          const bundleCoverage: BundleCoverageResult | undefined =
            bundleCoverageAssets
              ? {
                  project: projectName,
                  testPath: entryInfo.testPath,
                  assets: bundleCoverageAssets,
                  rawV8: result.coverageRaw ?? null,
                }
              : undefined;
          if (result.coverageRaw != null) {
            onRawCoverageResult?.(result.coverageRaw);
            delete result.coverageRaw;
          }
          if (result.traceEvents) {
            onTraceEvents?.(result.traceEvents);
            delete result.traceEvents;
          }
          const enrichedResult = await sink.onTestFileResult(result);
          return { result: enrichedResult, bundleCoverage };
        } finally {
          // Unblock the next entry even if `buildTask` threw before the
          // dispatch above ran — otherwise the whole chain would deadlock.
          // A second call after the in-`try` release is a harmless no-op
          // (a Promise's resolve settles once).
          releaseGate();
        }
      });
      if (onEnqueued) {
        void dispatchGate.then(onEnqueued);
      }
      const dispatchedResults = await Promise.all(entryPromises);

      const results = dispatchedResults.filter(
        (result) => result !== undefined,
      );
      const fileResults = results.map(({ result }) => result);
      const testResults = fileResults.flatMap((r) => r.results);

      return {
        results: fileResults,
        testResults,
        project,
        bundleCoverage: results.flatMap(({ bundleCoverage }) =>
          bundleCoverage ? [bundleCoverage] : [],
        ),
      };
    },
    collectTests: async ({
      testEnvironmentModule,
      entries,
      assetNames,
      getAssetFiles,
      getSourceMaps,
      getCompressedSourceMaps,
      diskSourceMapPaths,
      setupEntries,
      project,
      updateSnapshot,
    }) => {
      const workerConfig = getWorkerConfig(context, project);
      assertWorkerEnvironmentOptions(
        workerConfig.runtimeConfig.testEnvironment.options,
        workerKind,
      );
      const projectName = project.normalizedConfig.name;
      const rpcMethods = sinkToRuntimeRpc(createProjectSink(project));
      const setupAssets = setupEntries.flatMap((entry) => entry.files || []);

      return Promise.all(
        entries.map(async (entryInfo, index) => {
          const { task } = await buildTask({
            type: 'collect',
            workerKind,
            entryInfo,
            index,
            context,
            project,
            workerConfig,
            setupEntries,
            setupAssets,
            assetNames,
            updateSnapshot,
            getAssetFiles,
            getSourceMaps,
            getCompressedSourceMaps,
            diskSourceMapPaths,
            rpcMethods,
            // `collect` does not participate in tracing.
            traceSpan: noopTraceSpan,
            testEnvironmentModule,
            workerCacheLimit,
          });

          return pool.collectTests(task).catch((err: unknown) => {
            if (err instanceof AssetLoadError) throw err.cause;
            const error = toSerializedError(err);
            error.fullStack = true;
            return {
              project: projectName,
              testPath: entryInfo.testPath,
              tests: [],
              errors: [error],
            };
          });
        }),
      );
    },
    cleanupWorkerFixtures: () => pool.cleanupWorkerFixtures(),
    drainWorkerStopErrors: () => pool.drainWorkerStopErrors(),
    drainIdle: () => pool.drainIdle(),
    drainStoppingRunners: () => pool.drainStoppingRunners(),
    interrupt: () => pool.interrupt(),
    close: () => pool.close(),
  };
};
