import type { RsbuildInstance } from '@rsbuild/core';
import { normalize } from 'pathe';
import { createPool } from '../../pool';
import type {
  EntryInfo,
  ExecutorCycleOutcome,
  ExecutorInvalidationCallback,
  ExecutorRunCycleOptions,
  TestExecutor,
} from '../../types';
import type {
  CoverageMap,
  CoverageProvider,
  RawCoverageResolveOptions,
} from '../../types/coverage';
import {
  color,
  filterFiles,
  isDebug,
  logger,
  matchesProjectFilter,
  toError,
  toSelectedTestFile,
  type TraceRun,
} from '../../utils';
import { fromSerializedError } from '../../utils/error';
import { writeBundleCoverageResults } from '../build/bundleCoverage';
import { ensureTestEnvironmentDependencies } from '../environment/envDependencies';
import {
  cycleFailureOutcome,
  shouldRunGlobalSetup,
  runGlobalSetup,
} from './globalSetup';
import { applyOnlyFailuresSelection } from './onlyFailures';
import type { ProjectPlan } from './projectPlan';
import type { RunTimer } from './runTimer';
import {
  CompileFailedError,
  createRsbuildServer,
  getInspectedConfig,
} from '../build/rsbuild';
import {
  readResultsCache,
  sequenceKey,
  writeResultsCache,
} from './resultsCache';
import type { Rstest } from '../rstest';
import type { SetupFileState } from '../config/setupFileState';
import {
  prepareTestEnvironmentModules,
  settleServerAndTestEnvironmentModules,
} from '../environment/testEnvironmentModule';
import { type SequenceHints, sortTestEntries } from './testSequencer';

type RsbuildStats = Awaited<
  ReturnType<Awaited<ReturnType<typeof createRsbuildServer>>['getRsbuildStats']>
>;

type NodeAssetResource = Pick<
  RsbuildStats,
  'assetNames' | 'getAssetFiles' | 'getSourceMaps'
>;
type CoverageResourceLoaders = Required<RawCoverageResolveOptions>;

export const createCoverageResourceLoaders = (
  items: NodeAssetResource[],
): CoverageResourceLoaders => {
  type Resource = Omit<NodeAssetResource, 'assetNames'>;
  type ResourceType = keyof Resource;

  const resourceByAssetName = new Map<
    string,
    { assetName: string; resource: Resource }
  >();
  const resourceEntries: { assetName: string; resource: Resource }[] = [];

  for (const item of items) {
    const resource = {
      getAssetFiles: item.getAssetFiles,
      getSourceMaps: item.getSourceMaps,
    };
    for (const assetName of item.assetNames) {
      const entry = { assetName, resource };
      resourceEntries.push(entry);
      resourceByAssetName.set(assetName, entry);
    }
  }

  for (const entry of resourceEntries) {
    const normalizedName = normalize(entry.assetName);
    const aliases = [normalizedName, normalizedName.toLowerCase()];
    let privateAlias: string | undefined;
    if (normalizedName.startsWith('/private/')) {
      privateAlias = normalizedName.slice('/private'.length);
    } else if (normalizedName.startsWith('/')) {
      privateAlias = `/private${normalizedName}`;
    }
    if (privateAlias) {
      aliases.push(privateAlias, privateAlias.toLowerCase());
    }

    for (const alias of aliases) {
      if (!resourceByAssetName.has(alias)) {
        resourceByAssetName.set(alias, entry);
      }
    }
  }

  const load = async (filenames: string[], resourceType: ResourceType) => {
    const requestsByResource = new Map<Resource, Map<string, string[]>>();

    for (const filename of new Set(filenames)) {
      const normalizedFilename = normalize(filename);
      const entry =
        resourceByAssetName.get(filename) ??
        resourceByAssetName.get(normalizedFilename) ??
        resourceByAssetName.get(normalizedFilename.toLowerCase());
      if (!entry) continue;

      const requestsByAssetName =
        requestsByResource.get(entry.resource) ?? new Map<string, string[]>();
      const requestedNames = requestsByAssetName.get(entry.assetName) ?? [];
      requestedNames.push(filename);
      requestsByAssetName.set(entry.assetName, requestedNames);
      requestsByResource.set(entry.resource, requestsByAssetName);
    }

    const resources: Record<string, string> = {};
    await Promise.all(
      Array.from(requestsByResource, async ([resource, requests]) => {
        const loaded = await resource[resourceType](
          Array.from(requests.keys()),
        );
        for (const [assetName, requestedNames] of requests) {
          const content = loaded[assetName];
          if (content == null) continue;
          const text =
            typeof content === 'string' ? content : content.toString('utf8');
          for (const requestedName of requestedNames) {
            resources[requestedName] = text;
          }
        }
      }),
    );
    return resources;
  };

  return {
    loadAssetFiles: (filenames: string[]) => load(filenames, 'getAssetFiles'),
    loadSourceMaps: (filenames: string[]) => load(filenames, 'getSourceMaps'),
  };
};

/**
 * The node side of the {@link TestExecutor} seam: the existing Rsbuild dev
 * server + worker pool, expressed as one executor the shared run loop drives.
 * Structural, not the adapter's concrete type — `runTests` depends on this and
 * fake executors satisfy it to drive the run loop in unit tests.
 *
 * The watch loop subscribes to this executor's invalidations, so `onInvalidate`
 * — optional on the seam, for executors with no watch trigger of their own — is
 * guaranteed here. `ensureRunResources` is the one member beyond the seam, and
 * it is there because *when* the node resources come up is core's ordering
 * decision, not the executor's.
 *
 * Promoting it onto the seam as an optional `prepare?()` was considered and
 * rejected: it buys the orchestrator nothing. An optional seam member is only
 * ever *called* through a type that re-requires it — that is how `collect`,
 * `onInvalidate`, and `requestRerun` are consumed — so `runTests` would go on
 * holding this same narrowed node type, which it needs for `onInvalidate`
 * anyway. What would change is that a member only one runtime implements joins
 * the contract `@rstest/browser` is version-locked to, and that the ordering
 * obligation invariant #7 rests on (node resources up before the browser
 * launch) becomes optional-chainable — a node side that stopped implementing it
 * would compile into a silent no-op instead of a build error.
 */
type NodeExecutor = TestExecutor &
  Required<Pick<TestExecutor, 'onInvalidate'>> & {
    /**
     * Start the dev server + worker pool up front (idempotent, in-flight
     * guarded). Watch calls this after subscribing to invalidations so the first
     * compile signals one and drives the initial run; non-watch runs let
     * `runCycle` trigger it lazily.
     */
    ensureRunResources(): Promise<unknown>;
    /**
     * Validate dependencies without starting the dev server, so mixed watch can
     * reject an invalid node project before browser globalSetup mutates state.
     */
    validateRunDependencies(): Promise<void>;
    /**
     * Advance the watch invalidation baseline without executing any tests.
     * Used for idle startup (`initialRun: false`) and paused auto-run compiles.
     */
    syncWatchBaseline(): Promise<void>;
  };

/**
 * Everything the node adapter needs from the planner. `setupFileState` and
 * `globTestSourceEntries` must arrive as the planner's own objects, never copies
 * — the planner's `TestPlanner` doc records what a snapshot of either breaks.
 */
type CreateNodeExecutorOptions = {
  timer: RunTimer;
  /** Already prepared and config-hooked by the planner. */
  rsbuildInstance: RsbuildInstance;
  setupFileState: SetupFileState;
  globTestSourceEntries: (name: string) => Promise<Record<string, string>>;
  getPlan: () => ProjectPlan;
  /** The single run-scoped provider, or null when coverage produces none. */
  coverageProvider: CoverageProvider | null;
  /** Optional live getter for dynamic watch coverage toggling. */
  getCoverageProvider?: () => CoverageProvider | null;
  /** Whether automatic file-change invalidations should run tests. */
  isAutoRunEnabled?: () => boolean;
  isWatchMode: boolean;
  /** Returns the cycle's active trace buffer (reallocated by core each cycle). */
  getTraceRun: () => TraceRun;
};

export function createNodeExecutor(
  context: Rstest,
  {
    rsbuildInstance,
    setupFileState,
    globTestSourceEntries,
    getPlan,
    coverageProvider: initialCoverageProvider,
    getCoverageProvider = () => initialCoverageProvider,
    isAutoRunEnabled = () => true,
    isWatchMode,
    getTraceRun,
    timer,
  }: CreateNodeExecutorOptions,
): NodeExecutor {
  const { rootPath } = context;

  // Lazily created on first runCycle (so a run with no node tests to run never
  // pays for a server + pool — the browser-only cold-start path).
  let runResources:
    | {
        getRsbuildStats: (options: {
          environmentName: string;
          fileFilters?: string[];
          updateInvalidation?: boolean;
        }) => Promise<RsbuildStats>;
        closeServer: () => Promise<void>;
        pool: Awaited<ReturnType<typeof createPool>>;
        testEnvironmentModules: Awaited<
          ReturnType<typeof prepareTestEnvironmentModules>
        >;
      }
    | undefined;
  // In-flight guard: in watch mode the dev server's first compile fires
  // `onAfterDevCompile` -> core's `run()` -> `runCycle` -> `ensureRunResources`
  // *before* the initial `ensureRunResources` (which starts that server) has
  // returned. Memoizing the promise makes the re-entrant call await the same
  // start instead of creating a second server + pool.
  let runResourcesPromise:
    Promise<NonNullable<typeof runResources>> | undefined;
  let runDependencyValidationPromise: Promise<void> | undefined;
  let entryFiles: string[] = [];
  let didClose = false;
  let interrupted = false;
  let cancelPendingBuilds: (() => void) | undefined;
  // When a dev compile starts. Paired with the compile's end into a completed
  // span below; on its own it is not a build time, because cycles are queued
  // and the wait for the queue is not build work.
  let compileStart: number | undefined;
  // A finished rebuild's measured duration, published when the compile ends and
  // claimed by exactly one cycle: the invalidation-driven one that same compile
  // queued. Publishing at the end rather than the start keeps a cycle running
  // mid-compile from reporting an unfinished rebuild's elapsed time, and the
  // claim being restricted to invalidation-driven cycles keeps a shortcut rerun
  // that was already sitting in the queue from taking the rebuild's span with it
  // when it dispatches first.
  let pendingBuildTime: number | undefined;
  let notifyCompileFailed:
    ((hint: { isFirstCompile: boolean }) => void) | undefined;
  const pendingDeletedEntries = new Set<string>();
  const inFlightGlobalSetups = new Set<Promise<unknown>>();

  const validateRunDependencies = (): Promise<void> => {
    runDependencyValidationPromise ??= ensureTestEnvironmentDependencies(
      getPlan().nodeProjectsToRun,
      rootPath,
      { confirm: context.packageInstallerConfirm },
    );
    return runDependencyValidationPromise;
  };

  const ensureRunResources = (): Promise<NonNullable<typeof runResources>> => {
    if (!runResourcesPromise) {
      runResourcesPromise = createRunResources();
    }
    return runResourcesPromise;
  };

  const createRunResources = async (): Promise<
    NonNullable<typeof runResources>
  > => {
    const { nodeProjectsToRun: projects, entriesCache } = getPlan();
    await validateRunDependencies();
    const { rss } = getTraceRun();
    if (rss) {
      const compiling = new Set<string>();
      const recordCompile = (
        name: string,
        event: 'compile:start' | 'compile:end',
      ) => {
        if (event === 'compile:start') compiling.add(name);
        else compiling.delete(name);
        const project = getPlan().projects.find(
          (p) => p.environmentName === name,
        );
        rss.record(event, {
          project: project?.name ?? name,
          compiling: compiling.size,
        });
      };
      rsbuildInstance.onBeforeEnvironmentCompile(({ environment }) =>
        recordCompile(environment.name, 'compile:start'),
      );
      rsbuildInstance.onAfterEnvironmentCompile(({ environment }) =>
        recordCompile(environment.name, 'compile:end'),
      );
    }
    const pool = await createPool({ context, rss });
    // The prebundle runs in a child process and `createRsbuildServer` does not
    // await the first compile, so build them together. Watch projects stay
    // prepared even before they have entries: adding a matching file must reuse
    // the existing pool with the correct dependency.
    const {
      server: { getRsbuildStats, closeServer },
      testEnvironmentModules,
    } = await settleServerAndTestEnvironmentModules({
      modules: prepareTestEnvironmentModules({
        projects,
        rootPath,
        compileCacheDir: pool.compileCacheDir,
        onPrebundle: timer.recordPrebundle,
      }),
      server: createRsbuildServer({
        inspectedConfig: getInspectedConfig(context, projects),
        isWatchMode,
        globTestSourceEntries,
        setupFiles: setupFileState.setupFiles,
        globalSetupFiles: setupFileState.globalSetupFiles,
        rsbuildInstance,
        onCompileFailed: (hint) => notifyCompileFailed?.(hint),
      }),
    }).catch(async (error) => {
      await pool.close();
      throw error;
    });

    try {
      entryFiles = Array.from(entriesCache.values()).reduce<string[]>(
        (acc, entry) => acc.concat(Object.values(entry.entries) || []),
        [],
      );

      runResources = {
        getRsbuildStats,
        closeServer,
        pool,
        testEnvironmentModules,
      };
      return runResources;
    } catch (error) {
      try {
        await Promise.all([pool.close(), closeServer()]);
      } finally {
        await testEnvironmentModules.cleanup();
      }
      throw error;
    }
  };

  const syncWatchBaseline = async (): Promise<void> => {
    const { getRsbuildStats } = await ensureRunResources();
    const { nodeProjectsToRun: projects } = getPlan();
    const statsList = await Promise.all(
      projects.map((p) =>
        getRsbuildStats({
          environmentName: p.environmentName,
          updateInvalidation: true,
        }),
      ),
    );
    for (const stats of statsList) {
      for (const entry of stats.entries) {
        pendingDeletedEntries.delete(entry.testPath);
      }
      for (const deletedPath of stats.deletedEntries) {
        pendingDeletedEntries.add(deletedPath);
      }
    }
    pendingBuildTime = undefined;
  };

  const runCycle = async (
    opts: ExecutorRunCycleOptions,
  ): Promise<ExecutorCycleOutcome> => {
    const {
      buildId,
      mode,
      fileFilters,
      rawFileFilters,
      projectFilter,
      signal,
      fromInvalidation,
      updateSnapshot,
    } = opts;
    const coverageProvider = getCoverageProvider();
    const runTimer = !isWatchMode && !opts.onSelected ? timer : undefined;
    // Consume-once, and only by a cycle a rebuild triggered: a shortcut-driven
    // rerun compiles nothing, so it reports its own span and leaves a published
    // one for the cycle whose compile produced it, wherever in the queue that
    // cycle sits.
    let rebuildTime: number | undefined;
    if (fromInvalidation) {
      rebuildTime = pendingBuildTime;
      pendingBuildTime = undefined;
    }
    const cycleStart = Date.now();
    if (
      isWatchMode &&
      fromInvalidation &&
      mode === 'on-demand' &&
      !isAutoRunEnabled()
    ) {
      try {
        await syncWatchBaseline();
      } catch (error) {
        if (error instanceof CompileFailedError) {
          return {
            results: [],
            testResults: [],
            errors: [error.error],
            failure: 'fatal',
            testPaths: [],
            duration: {
              buildTime: rebuildTime ?? Date.now() - cycleStart,
              testTime: 0,
            },
          };
        }
        throw error;
      }
      return {
        results: [],
        testResults: [],
        errors: [],
        testPaths: [],
        duration: {
          buildTime: 0,
          testTime: 0,
        },
      };
    }
    const { getRsbuildStats, pool, testEnvironmentModules } =
      await ensureRunResources();
    const allNodeProjects = getPlan().nodeProjectsToRun;
    const projects = projectFilter
      ? allNodeProjects.filter((p) =>
          matchesProjectFilter(p.name, projectFilter),
        )
      : allNodeProjects;
    const updateInvalidation = Boolean(
      fromInvalidation ||
      mode === 'on-demand' ||
      (fileFilters === undefined && !projectFilter),
    );

    let testStart: number | undefined;
    const currentEntries: EntryInfo[] = [];
    const currentDeletedEntries: string[] = [];

    // `stateManager.reset()` is owned by core (top-of-run for non-watch, and
    // `prepareWatchCycleState` per watch cycle), never here.
    context.stateManager.testFiles = isWatchMode ? undefined : entryFiles;

    const resultsCache = await readResultsCache(rootPath);
    const sequenceHints: SequenceHints = new Map(
      Object.entries(resultsCache?.files ?? {}),
    );

    const mergedCoverageMap: CoverageMap | undefined = coverageProvider
      ? coverageProvider.createCoverageMap()
      : undefined;
    const rawCoverageResults: unknown[] = [];
    const foldCoverage = (fold: () => void) => {
      try {
        fold();
      } catch (error) {
        logger.stderr('Failed to merge coverage data:', error);
        context.exitCode.raise(1);
      }
    };
    const mergeRawCoverage =
      coverageProvider?.mergeRawCoverage?.bind(coverageProvider);
    const foldRawCoverage =
      coverageProvider?.foldRawCoverage?.bind(coverageProvider) ??
      ((payloads: unknown[], raw: unknown) => {
        payloads.push(raw);
      });
    const onRawCoverageResult =
      mergeRawCoverage && mergedCoverageMap
        ? (raw: unknown) =>
            foldCoverage(() => mergeRawCoverage(mergedCoverageMap, raw))
        : (raw: unknown) =>
            foldCoverage(() => foldRawCoverage(rawCoverageResults, raw));

    const traceRun = getTraceRun();
    const { span } = traceRun;

    const { bail, onlyFailures, testNamePattern, shard } =
      context.normalizedConfig;
    const isExplicitlyScoped =
      fileFilters !== undefined || context.fileFilters !== undefined;
    const dispatchAsReady =
      projects.length > 1 &&
      !isWatchMode &&
      mode === 'all' &&
      !opts.onSelected &&
      !bail &&
      !onlyFailures &&
      !coverageProvider &&
      !isExplicitlyScoped &&
      !context.relatedMode &&
      !testNamePattern &&
      !shard &&
      // Node global setup can change the shared environment for other workers.
      projects.every(
        (project) => project.normalizedConfig.globalSetup.length === 0,
      );

    const projectFailures = new Set<unknown>();
    const enqueuedProjects = new Set<string>();
    const markProjectEnqueued = (environmentName: string) => {
      if (isWatchMode || enqueuedProjects.has(environmentName)) return;
      enqueuedProjects.add(environmentName);
      if (enqueuedProjects.size === projects.length) {
        pool.drainIdle();
      }
    };
    const runProjects = async () => {
      const pendingPlans = projects.map(async (p) => {
        const projectFileFilters =
          rawFileFilters && fileFilters !== undefined
            ? filterFiles(
                Object.values(await globTestSourceEntries(p.environmentName)),
                fileFilters,
                rootPath,
              )
            : fileFilters;
        const {
          assetNames,
          entries,
          setupEntries,
          globalSetupEntries,
          getAssetFiles,
          getSourceMaps,
          getCompressedSourceMaps,
          diskSourceMapPaths,
          affectedEntries,
          deletedEntries,
        } = await span(
          'host:get-rsbuild-stats',
          'host',
          () =>
            getRsbuildStats({
              environmentName: p.environmentName,
              fileFilters: projectFileFilters,
              updateInvalidation,
            }),
          { project: p.name, testPath: '<project>' },
        );

        testStart ??= Date.now();

        currentDeletedEntries.push(...deletedEntries);

        // The first cycle that runs global setup covers the whole project.
        const onlyAffected =
          mode === 'on-demand' &&
          !shouldRunGlobalSetup(p, entries.length, globalSetupEntries.length);
        const finalEntries = onlyAffected ? affectedEntries : entries;

        if (isDebug && onlyAffected) {
          if (affectedEntries.length === 0) {
            logger.debug(
              color.yellow(
                `No test files need re-run in project(${p.environmentName}).`,
              ),
            );
          } else {
            logger.debug(
              color.yellow(
                `Test files to re-run in project(${p.environmentName}):\n`,
              ) +
                affectedEntries.map((e) => e.testPath).join('\n') +
                '\n',
            );
          }
        } else if (isDebug && mode !== 'on-demand') {
          logger.debug(
            color.yellow(
              fileFilters?.length
                ? `Run filtered tests in project(${p.environmentName}).\n`
                : `Run all tests in project(${p.environmentName}).\n`,
            ),
          );
        }

        const execute = async (selectedEntries: EntryInfo[]) => {
          const emptyProjectResult = () => ({
            results: [],
            testResults: [],
            errors: [],
            bundleCoverage: [],
            assetNames,
            getAssetFiles,
            getSourceMaps,
          });
          try {
            if (didClose || signal?.aborted) {
              return emptyProjectResult();
            }
            if (
              shouldRunGlobalSetup(
                p,
                selectedEntries.length,
                globalSetupEntries.length,
              )
            ) {
              const files = globalSetupEntries.flatMap((e) => e.files!);
              const globalSetupTraceArgs = {
                project: p.name,
                testPath: '<globalSetup>',
              };
              const [assetFiles, sourceMaps] = await span(
                'host:global-setup-assets',
                'host',
                () => Promise.all([getAssetFiles(files), getSourceMaps(files)]),
                globalSetupTraceArgs,
              );
              if (didClose || signal?.aborted) {
                return emptyProjectResult();
              }

              const setupPromise = span(
                'host:global-setup',
                'host',
                () =>
                  runGlobalSetup(context, p, {
                    globalSetupEntries,
                    assetFiles,
                    sourceMaps,
                    interopDefault: true,
                    outputModule: p.outputModule,
                    federation: p.normalizedConfig.federation,
                  }),
                globalSetupTraceArgs,
              );
              inFlightGlobalSetups.add(setupPromise);
              const { success, errors } = await setupPromise.finally(() => {
                inFlightGlobalSetups.delete(setupPromise);
              });
              if (didClose || signal?.aborted) {
                return emptyProjectResult();
              }
              if (!success) {
                return {
                  ...cycleFailureOutcome(
                    (errors ?? []).map(fromSerializedError),
                  ),
                  bundleCoverage: [],
                  assetNames,
                  getAssetFiles,
                  getSourceMaps,
                };
              }
            }

            const sortedEntries = sortTestEntries(
              selectedEntries,
              sequenceHints,
              (testPath) => sequenceKey(p.name, rootPath, testPath),
            );

            currentEntries.push(...sortedEntries);
            const { results, testResults, bundleCoverage } =
              await pool.runTests({
                testEnvironmentModule: testEnvironmentModules.modules.get(
                  p.environmentName,
                ),
                entries: sortedEntries,
                assetNames,
                getSourceMaps,
                getCompressedSourceMaps,
                setupEntries,
                getAssetFiles,
                diskSourceMapPaths,
                project: p,
                buildId,
                updateSnapshot,
                onCoverageResult: (coverage) =>
                  foldCoverage(() => mergedCoverageMap?.merge(coverage)),
                onRawCoverageResult,
                getKnownCoverageStructures: () =>
                  mergedCoverageMap
                    ? coverageProvider?.getKnownCoverageStructures?.(
                        mergedCoverageMap,
                      )
                    : undefined,
                onTraceEvents: traceRun.onEvents,
                traceSpan: span,
                onEnqueued: () => {
                  traceRun.rss?.record('pool:enqueued', {
                    project: p.name,
                    files: sortedEntries.length,
                  });
                  markProjectEnqueued(p.environmentName);
                },
                signal,
              });

            return {
              results,
              testResults,
              errors: [],
              bundleCoverage,
              assetNames,
              getAssetFiles,
              getSourceMaps,
            };
          } finally {
            markProjectEnqueued(p.environmentName);
          }
        };

        return { p, finalEntries, execute };
      });

      if (dispatchAsReady) {
        // A later build can fail with workers already running. Keep their
        // results and wait for them before closing the pool and running teardown.
        let buildsRemaining = pendingPlans.length;
        // Closing the dev server can leave an unfinished build's stats pending.
        const cancelledBuild = new Promise<undefined>((resolve) => {
          cancelPendingBuilds = () => resolve(undefined);
          if (interrupted || didClose) cancelPendingBuilds();
        });
        const settled = await Promise.allSettled(
          pendingPlans.map(async (pending, index) => {
            const environmentName = projects[index]!.environmentName;
            try {
              const plan = await Promise.race([
                pending,
                cancelledBuild,
              ]).finally(() => {
                if (--buildsRemaining === 0) runTimer?.finishBuild();
              });
              if (!plan || interrupted || didClose) return undefined;
              const finishGroup = plan.finalEntries.length
                ? runTimer?.startTestGroup()
                : undefined;
              try {
                return await plan.execute(plan.finalEntries);
              } finally {
                finishGroup?.();
              }
            } finally {
              markProjectEnqueued(environmentName);
            }
          }),
        );
        cancelPendingBuilds = undefined;
        return settled.flatMap((result) => {
          if (result.status === 'rejected') {
            if (!interrupted && !didClose) projectFailures.add(result.reason);
            return [];
          }
          return result.value ? [result.value] : [];
        });
      }

      const projectPlans = await Promise.all(pendingPlans);
      if (
        onlyFailures &&
        !isWatchMode &&
        !context.relatedMode &&
        !testNamePattern &&
        mode !== 'on-demand' &&
        !isExplicitlyScoped
      ) {
        applyOnlyFailuresSelection(projectPlans, {
          resultsCache,
          sequenceHints,
          rootPath,
        });
      }

      const runStartFailure = await opts.onSelected?.(
        projectPlans.flatMap(({ p, finalEntries }) =>
          finalEntries.map(({ testPath }) =>
            toSelectedTestFile(testPath, p.name),
          ),
        ),
      );

      // A run-start hook can yield to cancellation before setup or workers begin.
      if (runStartFailure || didClose || signal?.aborted) return;
      if (projectPlans.some(({ finalEntries }) => finalEntries.length)) {
        runTimer?.startTests();
      }

      return Promise.all(
        projectPlans.map((plan) => plan.execute(plan.finalEntries)),
      );
    };

    const returns = await runProjects().catch((error: unknown) => {
      if (error instanceof CompileFailedError) return error;
      throw error;
    });
    if (signal?.aborted) {
      await pool.drainStoppingRunners();
    }
    if (!returns || returns instanceof CompileFailedError) {
      const compileFailed = returns instanceof CompileFailedError;
      return {
        results: [],
        testResults: [],
        errors: compileFailed ? [returns.error] : [],
        failure: compileFailed ? 'fatal' : undefined,
        testPaths: [],
        duration: {
          buildTime: rebuildTime ?? Date.now() - cycleStart,
          testTime: 0,
        },
      };
    }

    if (!signal?.aborted && pendingDeletedEntries.size > 0) {
      const existingPaths = new Set<string>(
        currentEntries.map((entry) => entry.testPath),
      );
      for (const project of allNodeProjects) {
        for (const testPath of Object.values(
          await globTestSourceEntries(project.environmentName),
        )) {
          existingPaths.add(testPath);
        }
      }
      const deletedSet = new Set(currentDeletedEntries);
      for (const deletedPath of pendingDeletedEntries) {
        if (!existingPaths.has(deletedPath) && !deletedSet.has(deletedPath)) {
          currentDeletedEntries.push(deletedPath);
          deletedSet.add(deletedPath);
        }
      }
      pendingDeletedEntries.clear();
    }

    const workerCleanupErrors = signal?.aborted
      ? []
      : !isWatchMode
        ? await pool.cleanupWorkerFixtures()
        : context.normalizedConfig.isolate === false
          ? await pool.drainWorkerStopErrors()
          : [];
    const poolCloseErrors: Error[] = [];
    if (!isWatchMode) {
      // Release idle workers before finalize so their heaps do not overlap with
      // host coverage resolution, report generation, or sibling executors.
      try {
        await pool.close();
      } catch (error) {
        if (error instanceof AggregateError) {
          poolCloseErrors.push(...error.errors.map(toError));
        } else {
          poolCloseErrors.push(toError(error));
        }
      }
    }

    await writeBundleCoverageResults(
      rootPath,
      returns.flatMap((result) => result.bundleCoverage),
    );

    // A cycle no rebuild triggered measures its own build: the span from
    // dispatch to the moment the first test starts.
    testStart ??= Date.now();
    const buildTime = rebuildTime ?? testStart - cycleStart;
    const testTime = Date.now() - testStart;

    const coverageResourceLoaders = createCoverageResourceLoaders(returns);

    // Persist node results for next-run ordering. Skip partial runs
    // (cancellation closes the executor; filters and bail omit tests)
    // so the perf-first cache is never poisoned. This is node-internal and does
    // not depend on the shared finalize, so it stays here.
    const bailAborted =
      bail > 0 && context.stateManager.getCountOfFailedTests() >= bail;
    if (
      !interrupted &&
      !signal?.aborted &&
      !didClose &&
      !context.normalizedConfig.testNamePattern &&
      !bailAborted &&
      projectFailures.size === 0
    ) {
      await writeResultsCache(
        rootPath,
        returns.flatMap((r) => r.results),
        currentDeletedEntries,
      );
    }

    const failures = [...projectFailures];
    const hasCompileFailure = failures.some(
      (error) => error instanceof CompileFailedError,
    );
    return {
      results: returns.flatMap((r) => r.results),
      testResults: returns.flatMap((r) => r.testResults),
      errors: [
        ...returns.flatMap((r) => r.errors),
        ...workerCleanupErrors,
        ...poolCloseErrors,
        ...failures.map((error) =>
          error instanceof CompileFailedError ? error.error : toError(error),
        ),
      ],
      failure: hasCompileFailure
        ? 'fatal'
        : failures.length ||
            returns.some((r) => 'failure' in r && r.failure === 'setup')
          ? 'setup'
          : undefined,
      testPaths: currentEntries.map((e) => e.testPath),
      deletedTestPaths: currentDeletedEntries,
      duration: { buildTime, testTime },
      coverage: {
        map: mergedCoverageMap?.toJSON(),
        raw: rawCoverageResults,
        loadAssetFiles: coverageResourceLoaders.loadAssetFiles,
        loadSourceMaps: coverageResourceLoaders.loadSourceMaps,
      },
      resolveSourcemap: async (sourcePath) => {
        const sourceMap = (
          await coverageResourceLoaders.loadSourceMaps([sourcePath])
        )[sourcePath];
        return {
          handled: sourceMap != null,
          sourcemap: sourceMap ? JSON.parse(sourceMap) : null,
        };
      },
    };
  };

  /**
   * The node transport's watch signal is the dev server's compile cycle, so the
   * hooks are wired here rather than in the orchestrator: the compile's start
   * time can only be read when the compile begins, a moment only this side
   * observes (the callback fires after it).
   *
   * `onAfterDevCompile` returns the cycle rather than signalling and moving on,
   * and unlike the browser transport it has to. The affected-entry set does not
   * ride on the hook: the cycle pulls it, and the pull is destructive —
   * `calcEntriesToRerun` diffs the dev server's stats against a per-environment
   * baseline that `applyWatchInvalidation` advances in the same call, so a
   * compile's changes can be consumed exactly once. Holding the hook is what
   * keeps a second compile from starting before this one's changes have been
   * consumed, since the bundler starts none while it is pending. Signal and
   * return, and two compiles land against one baseline: a single pull takes both
   * their changes and the other cycle diffs a baseline already past them, so a
   * real edit is silently never re-run — and nothing is printed to say so.
   * Which cycle consumes the changes is a separate question the hook does not
   * answer — one queued ahead of the rebuild's can, and `canFold` in
   * `watchSession.ts` records that as an accepted cost. So the await is not
   * back-pressure and cannot go for the reason the browser side's went — see
   * {@link ExecutorInvalidationCallback} for what holding it costs and the
   * shape that would close it.
   */
  const onInvalidate = (cb: ExecutorInvalidationCallback): void => {
    const onCompileEnd = async (isFirstCompile: boolean) => {
      if (compileStart !== undefined) {
        pendingBuildTime = Date.now() - compileStart;
        compileStart = undefined;
      }
      try {
        await cb({ isFirstBuild: isFirstCompile });
      } catch (error) {
        // The driver delivers initial rejection through its first-cycle Promise.
        // Compiler callbacks must not also turn it into a failed compilation.
        if (!isFirstCompile) throw error;
      }
    };
    rsbuildInstance.onBeforeDevCompile(() => {
      compileStart = Date.now();
    });
    rsbuildInstance.onAfterDevCompile(({ isFirstCompile }) =>
      onCompileEnd(isFirstCompile),
    );
    notifyCompileFailed = ({ isFirstCompile }) => {
      // Failed compiles have no baseline to consume, so this hook need not be held.
      void onCompileEnd(isFirstCompile);
    };
  };

  // Idempotent: the single `executors.close()` exit path may race a signal
  // handler, and closing a pool/server twice throws.
  const close = async (): Promise<void> => {
    if (didClose) {
      return;
    }
    didClose = true;
    cancelPendingBuilds?.();
    notifyCompileFailed = undefined;
    if (runDependencyValidationPromise) {
      await runDependencyValidationPromise.catch(() => undefined);
    }
    // Settle an in-flight resource start first: a close racing startup (e.g. a
    // config-change restart during watch boot) must tear down the server and
    // pool that start is about to produce, not skip them.
    if (runResourcesPromise) {
      await runResourcesPromise.catch(() => undefined);
    }
    // Settle any in-flight Node globalSetup before returning so watch teardown
    // sees every registered teardown callback instead of draining an empty queue.
    while (inFlightGlobalSetups.size > 0) {
      await Promise.allSettled([...inFlightGlobalSetups]);
    }
    if (runResources) {
      const resources = runResources;
      runResources = undefined;
      runResourcesPromise = undefined;
      try {
        await resources.pool.close();
      } finally {
        try {
          await resources.closeServer();
        } finally {
          await resources.testEnvironmentModules.cleanup();
        }
      }
    }
  };

  return {
    name: 'node',
    get projects() {
      return getPlan().nodeProjectsToRun;
    },
    // Nothing left to initialize: the planner fired the node
    // `modifyRstestConfig` hooks and resolved the plan before this executor was
    // constructed, and everything else this side owns is started by
    // `ensureRunResources` at the moment core chooses. It stays because
    // `TestExecutor.init` is required, and it has to stay empty: core calls it
    // for every node build the planner returns, a run whose node side globbed
    // no test files included, so starting the server here would boot a dev
    // server and pool that the run then never uses.
    init: async () => {},
    runCycle,
    onInvalidate,
    interrupt: async () => {
      interrupted = true;
      cancelPendingBuilds?.();
      runResources?.pool.interrupt();
    },
    close,
    // Watch: start the dev server (and pool) up front so its first compile fires
    // the invalidation that drives the initial run. In non-watch runs `runCycle`
    // triggers this lazily instead.
    ensureRunResources,
    validateRunDependencies,
    syncWatchBaseline,
  };
}
