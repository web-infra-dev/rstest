import {
  color,
  CompileFailedError,
  type ExecutorCycleOutcome,
  filterFiles,
  logger,
  matchesProjectFilter,
  reporterFileKey,
  type SelectedTestFile,
  toError,
  toSelectedTestFile,
} from '@rstest/core/internal/browser';
import type { SnapshotUpdateState } from '@vitest/snapshot';
import {
  type BrowserRuntime,
  drainPendingAffectedTestFiles,
} from './browserRsbuild';
import { getTestPathKey } from './pathUtils';
import type { BrowserProjectRuntime } from './protocol';
import {
  type BrowserWatchSession,
  expandToRows,
  groupRowsByProject,
  type HeadedLaneResult,
  type HeadlessLaneResult,
} from './schedulerSeam';
import { createSerialTaskQueue } from './serialTaskQueue';
import {
  collectWatchTestFiles,
  commitWatchFileSetUpdate,
  planWatchRerun,
} from './watchRerunPlanner';
import type { RequestedTestPaths, WatchSignals } from './watchSignals';

type BuildRerunOutcome = (options: {
  rerunTestPaths: string[];
  executedFileKeys?: ReadonlySet<string>;
  testTime: number;
  rawCoverage: unknown[];
  unhandledErrors?: Error[];
  drainBuildTime?: boolean;
  cancelled?: boolean;
}) => ExecutorCycleOutcome;

type BrowserWatchCoordinatorDeps = {
  rootPath: string;
  watchState: BrowserRuntime['watchState'];
  watchSignals: WatchSignals;
  waitForBuilds?: () => Promise<void>;
  headlessLane?: HeadlessLaneResult;
  headlessRows: readonly BrowserProjectRuntime[];
  headedLanes: readonly HeadedLaneResult[];
  collectProjectEntries: () => Promise<
    Parameters<typeof planWatchRerun>[0]['projectEntries']
  >;
  filterWatchTestPaths?: (testPaths: string[]) => string[];
  syncRuntimeConfig?: () => void;
  setUpdateSnapshot?: (updateSnapshot: SnapshotUpdateState | undefined) => void;
  logWatchReady: () => void;
  hasMatchingTestPath: (
    testPaths: string[],
    files?: readonly BrowserRuntime['watchState']['lastTestFiles'][number][],
  ) => boolean;
  getFatalCompileError: () => Error | undefined;
  fatalErrorRef: { current: Error | null };
  buildRerunOutcome: BuildRerunOutcome;
};

/**
 * Single controller-level owner of browser watch rerun planning and lane
 * coordination. Replaces per-scheduler watch planners so any mix of headless
 * and headed lanes (including multiple headed windows) shares one serialized
 * file-set diff, one invalidation pipeline, and parallel per-cycle execution.
 *
 * File changes and CLI shortcuts target every lane that owns the affected
 * paths; an in-page UI rerun button targets only the headed container window
 * where the user clicked, preserving per-file `testNamePattern` and keeping
 * sibling lanes untouched.
 */
export const createBrowserWatchCoordinator = ({
  rootPath,
  watchState,
  watchSignals,
  waitForBuilds,
  headlessLane,
  headlessRows,
  headedLanes,
  collectProjectEntries,
  filterWatchTestPaths,
  syncRuntimeConfig,
  setUpdateSnapshot,
  logWatchReady,
  hasMatchingTestPath,
  getFatalCompileError,
  fatalErrorRef,
  buildRerunOutcome,
}: BrowserWatchCoordinatorDeps): BrowserWatchSession => {
  const headlessRowsByProject = groupRowsByProject(headlessRows);

  // FIFO queue of per-cycle lane targets and per-container test-name patterns,
  // bound to the raw cycle handle returned by core's `onInvalidate`. When core
  // folds two triggers into one queued cycle it returns the same promise handle
  // (so targets merge); when it keeps two triggers as separate cycles (e.g.
  // differing `updateSnapshot` policies) it returns a new handle (so each
  // queued cycle keeps its own isolated targets and patterns).
  type QueuedCycleScope = {
    rawCycle: unknown;
    kind: 'auto' | 'explicit';
    targets: Map<string, Set<string> | 'all'>;
    testNamePatterns: Map<string, Map<string, string>>;
  };
  const pendingCycleScopes: QueuedCycleScope[] = [];
  let activeManualCycle = false;
  let activeManualPaths: string[] = [];

  const getOrCreateCycleScope = (
    rawCycle: unknown,
    kind: 'auto' | 'explicit',
  ): QueuedCycleScope => {
    const last = pendingCycleScopes.at(-1);
    if (rawCycle !== undefined && last && last.rawCycle === rawCycle) {
      if (kind === 'explicit') {
        last.kind = 'explicit';
      }
      return last;
    }
    const created: QueuedCycleScope = {
      rawCycle,
      kind,
      targets: new Map(),
      testNamePatterns: new Map(),
    };
    pendingCycleScopes.push(created);
    // If core drops or cancels this queued cycle before it calls `runCycle`,
    // remove ONLY this scope when its cycle promise settles — never wipe
    // scopes belonging to newer triggers queued after cancellation.
    if (
      rawCycle !== null &&
      (typeof rawCycle === 'object' || typeof rawCycle === 'function') &&
      'then' in rawCycle &&
      typeof (rawCycle as PromiseLike<unknown>).then === 'function'
    ) {
      const removeScope = () => {
        const index = pendingCycleScopes.indexOf(created);
        if (index !== -1) {
          pendingCycleScopes.splice(index, 1);
        }
      };
      (rawCycle as PromiseLike<unknown>).then(removeScope, removeScope);
    }
    return created;
  };

  const recordPathsForAll = (
    rawCycle: unknown,
    paths: readonly string[],
    kind: 'auto' | 'explicit' = 'auto',
  ): void => {
    const scope = getOrCreateCycleScope(rawCycle, kind);
    for (const testPath of paths) {
      const key = getTestPathKey(testPath);
      scope.targets.set(key, 'all');
      for (const patterns of scope.testNamePatterns.values()) {
        patterns.delete(key);
      }
    }
  };

  const recordPathForContainer = (
    rawCycle: unknown,
    testPath: string,
    containerId: string,
    testNamePattern?: string,
  ): void => {
    const scope = getOrCreateCycleScope(rawCycle, 'explicit');
    const key = getTestPathKey(testPath);
    const existing = scope.targets.get(key);
    if (existing !== 'all') {
      if (existing) {
        existing.add(containerId);
      } else {
        scope.targets.set(key, new Set([containerId]));
      }
    }
    let patterns = scope.testNamePatterns.get(containerId);
    if (!patterns) {
      patterns = new Map();
      scope.testNamePatterns.set(containerId, patterns);
    }
    if (testNamePattern === undefined) {
      patterns.delete(key);
    } else {
      patterns.set(key, testNamePattern);
    }
  };

  const buildTargetPlan = (
    testPaths: string[],
    options?: {
      targets?: Map<string, Set<string> | 'all'>;
      testNamePatterns?: Map<string, Map<string, string>>;
      projectFilter?: string[];
    },
  ) => {
    const { targets, testNamePatterns, projectFilter } = options ?? {};
    const headlessRowFilter = projectFilter
      ? (row: BrowserProjectRuntime) =>
          matchesProjectFilter([row.name, row.reportedName], projectFilter)
      : undefined;
    const activeHeadlessRowsByProject = headlessRowFilter
      ? groupRowsByProject(headlessRows.filter(headlessRowFilter))
      : headlessRowsByProject;
    const headlessPaths: string[] = [];
    const headedPathsByContainer = new Map<string, string[]>(
      headedLanes.map((lane) => [lane.containerId, []]),
    );
    const selectedFiles: SelectedTestFile[] = [];
    const executedFileKeys = new Set<string>();
    const seenKeys = new Set<string>();
    const matchedPaths: string[] = [];

    for (const testPath of testPaths) {
      const key = getTestPathKey(testPath);
      if (seenKeys.has(key)) {
        continue;
      }
      seenKeys.add(key);

      const target = targets?.get(key) ?? 'all';

      const matchingFiles = watchState.lastTestFiles.filter(
        (file) => getTestPathKey(file.testPath) === key,
      );
      let pathMatchedAnyLane = false;

      if (target === 'all' && headlessLane) {
        let hasHeadlessMatch = false;
        for (const file of matchingFiles) {
          if (!activeHeadlessRowsByProject.has(file.projectName)) {
            continue;
          }
          hasHeadlessMatch = true;
          for (const expanded of expandToRows(
            [file],
            activeHeadlessRowsByProject,
          )) {
            selectedFiles.push(
              toSelectedTestFile(file.testPath, expanded.row.reportedName),
            );
            executedFileKeys.add(
              reporterFileKey(expanded.row.reportedName, file.testPath),
            );
          }
        }
        if (hasHeadlessMatch) {
          headlessPaths.push(testPath);
          pathMatchedAnyLane = true;
        }
      }

      for (const lane of headedLanes) {
        if (target !== 'all' && !target.has(lane.containerId)) {
          continue;
        }
        if (
          projectFilter &&
          !matchesProjectFilter(
            [lane.row.name, lane.row.reportedName],
            projectFilter,
          )
        ) {
          continue;
        }
        const match = matchingFiles.find(
          (file) => file.projectName === lane.row.name,
        );
        if (!match) {
          continue;
        }
        headedPathsByContainer.get(lane.containerId)!.push(testPath);
        selectedFiles.push(
          toSelectedTestFile(match.testPath, lane.row.reportedName),
        );
        executedFileKeys.add(
          reporterFileKey(lane.row.reportedName, match.testPath),
        );
        pathMatchedAnyLane = true;
      }

      if (pathMatchedAnyLane) {
        matchedPaths.push(testPath);
      }
    }

    return {
      headlessPaths,
      headlessRowFilter,
      headedPathsByContainer,
      testNamePatterns,
      selectedFiles,
      executedFileKeys,
      matchedPaths,
    };
  };

  const claimCycleTargets = (testPaths: string[]) => {
    const cycleScope = pendingCycleScopes.shift();
    return {
      cycleScope,
      ...buildTargetPlan(testPaths, {
        targets: cycleScope?.targets,
        testNamePatterns: cycleScope?.testNamePatterns,
      }),
    };
  };

  const syncHeadedVisibleFiles = async (extraPaths: string[] = []) => {
    if (headedLanes.length === 0) {
      return;
    }
    let visibleFiles = watchState.lastTestFiles;
    if (filterWatchTestPaths) {
      const visiblePaths = new Set(
        [
          ...filterWatchTestPaths(
            watchState.lastTestFiles.map((file) => file.testPath),
          ),
          ...activeManualPaths,
          ...extraPaths,
        ].map(getTestPathKey),
      );
      visibleFiles = watchState.lastTestFiles.filter((file) =>
        visiblePaths.has(getTestPathKey(file.testPath)),
      );
    }
    await Promise.all(
      headedLanes.map((lane) => lane.syncFileSet(visibleFiles)),
    );
  };

  const runDispatchRerunOnce = async (
    updateSnapshot?: SnapshotUpdateState,
    requestedTestPaths?: RequestedTestPaths,
  ): Promise<void> => {
    const isAutoTrigger = requestedTestPaths === undefined;
    const pausedAutoSync = isAutoTrigger && !watchState.autoRun;
    try {
      const newProjectEntries = await collectProjectEntries();
      const rerunPlan = planWatchRerun({
        projectEntries: newProjectEntries,
        previousTestFiles: watchState.lastTestFiles,
        affectedTestFiles: pausedAutoSync
          ? []
          : drainPendingAffectedTestFiles(watchState),
        requestedTestPaths,
        filterTestPaths: filterWatchTestPaths,
      });

      commitWatchFileSetUpdate(rerunPlan.fileSetUpdate, watchState);
      watchState.removeFailureScreenshots?.(
        rerunPlan.fileSetUpdate?.deletedTestFiles ?? [],
      );
      const failureScreenshotCleanup =
        watchState.awaitFailureScreenshotCleanups?.() ?? Promise.resolve();

      await syncHeadedVisibleFiles(
        !pausedAutoSync && rerunPlan.decision.kind === 'rerun'
          ? rerunPlan.decision.testPaths
          : [],
      );

      if (pausedAutoSync) {
        await failureScreenshotCleanup;
        return;
      }

      const scopeKind: 'auto' | 'explicit' = isAutoTrigger
        ? 'auto'
        : 'explicit';
      if (rerunPlan.decision.kind === 'idle') {
        void failureScreenshotCleanup.then(() => {
          logger.log(color.cyan(rerunPlan.decision.message));
          logWatchReady();
          if (rerunPlan.deferredTestPaths) {
            const deferredPaths = rerunPlan.deferredTestPaths;
            watchSignals.queueInvalidationAfter(
              Promise.resolve(),
              deferredPaths,
              undefined,
              (rawCycle) =>
                recordPathsForAll(rawCycle, deferredPaths, scopeKind),
            );
          }
        });
        return;
      }

      void failureScreenshotCleanup.then(() => {
        logger.log(color.cyan(rerunPlan.decision.message));
      });
      const targetPaths =
        rerunPlan.decision.kind === 'empty' ? [] : rerunPlan.decision.testPaths;
      const { cycle } = await watchSignals.signalInvalidation(
        targetPaths,
        (rawCycle) => recordPathsForAll(rawCycle, targetPaths, scopeKind),
        updateSnapshot,
        isAutoTrigger && activeManualCycle ? 'none' : 'all',
      );
      if (rerunPlan.deferredTestPaths) {
        const deferredPaths = rerunPlan.deferredTestPaths;
        watchSignals.queueInvalidationAfter(
          cycle,
          deferredPaths,
          undefined,
          (rawCycle) => recordPathsForAll(rawCycle, deferredPaths, scopeKind),
        );
      }
    } catch (error) {
      logWatchReady();
      throw error;
    }
  };

  // Serialized against itself: each per-project compiler fires its own
  // `onAfterDevCompile`, and two interleaved planning passes would race on
  // the drain-once affected set and the file-set commit.
  const dispatchRerunQueue = createSerialTaskQueue();
  watchSignals.setDispatchRerun((updateSnapshot, requestedTestPaths) =>
    dispatchRerunQueue.enqueue(() =>
      runDispatchRerunOnce(updateSnapshot, requestedTestPaths),
    ),
  );

  for (const lane of headedLanes) {
    lane.setUiRerunHandler(async (file, testNamePattern) => {
      const { cycle } = await watchSignals.signalInvalidation(
        [file.testPath],
        (rawCycle) =>
          recordPathForContainer(
            rawCycle,
            file.testPath,
            lane.containerId,
            testNamePattern,
          ),
        undefined,
        // Interrupt only the clicked container's queue so sibling headed and
        // headless lanes finish their in-flight work undisturbed.
        lane.containerId,
      );
      // Await the cycle THIS signal started — not whichever signal last wrote
      // the shared slot, which a concurrent rebuild trigger can overwrite
      // between the signal and the wait.
      await cycle;
    });
  }

  const emptyOutcome = (): ExecutorCycleOutcome => ({
    results: [],
    testResults: [],
    errors: [],
    testPaths: [],
    duration: { buildTime: 0, testTime: 0 },
  });

  const cancelActiveLanes = async (): Promise<void> => {
    await Promise.allSettled([
      headlessLane?.cancelActiveRun(),
      ...headedLanes.map((lane) => lane.cancelActiveRun()),
    ]);
  };

  const setAutoRun = (enabled: boolean): void => {
    watchState.autoRun = enabled;
    if (!enabled) {
      watchState.pendingAffectedTestFiles.clear();
      watchState.pendingBuildTimeMs = 0;
    }
  };

  return {
    runCycle: async ({
      testPaths: inputPaths,
      updateSnapshot,
      onSelected,
      fromInvalidation = true,
      rawFileFilters = false,
      projectFilter,
      signal,
    }) => {
      const fatalCompileError = getFatalCompileError();
      if (fatalCompileError) {
        pendingCycleScopes.length = 0;
        return {
          ...buildRerunOutcome({
            rerunTestPaths: [],
            testTime: 0,
            rawCoverage: [],
            unhandledErrors: [fatalCompileError],
            drainBuildTime: fromInvalidation,
          }),
          failure: 'fatal',
        };
      }

      let headlessPaths: string[];
      let headlessRowFilter:
        ((row: BrowserProjectRuntime) => boolean) | undefined;
      let headedPathsByContainer: Map<string, string[]>;
      let testNamePatterns: Map<string, Map<string, string>> | undefined;
      let selectedFiles: SelectedTestFile[];
      let executedFileKeys: Set<string>;
      let rerunTestPaths: string[];

      let cancelPromise: Promise<void> | undefined;
      const onAbort = () => {
        cancelPromise ??= cancelActiveLanes();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      if (!fromInvalidation) {
        activeManualCycle = true;
      }

      try {
        if (fromInvalidation) {
          // Claim target lanes synchronously before the first await so concurrent
          // triggers landing while `onSelected` or execution is pending bind to
          // their own queued cycle instead of mutating this one.
          const claimed = claimCycleTargets(inputPaths ?? []);
          if (claimed.cycleScope?.kind === 'auto' && !watchState.autoRun) {
            return emptyOutcome();
          }
          headlessPaths = claimed.headlessPaths;
          headlessRowFilter = claimed.headlessRowFilter;
          headedPathsByContainer = claimed.headedPathsByContainer;
          testNamePatterns = claimed.testNamePatterns;
          selectedFiles = claimed.selectedFiles;
          executedFileKeys = claimed.executedFileKeys;
          rerunTestPaths = inputPaths ?? [];
        } else {
          try {
            await waitForBuilds?.();
          } catch (error) {
            const normalized =
              error instanceof CompileFailedError
                ? error.error
                : toError(error);
            return {
              ...buildRerunOutcome({
                rerunTestPaths: [],
                testTime: 0,
                rawCoverage: [],
                unhandledErrors: [normalized],
                drainBuildTime: false,
              }),
              failure: 'fatal',
            };
          }
          if (signal?.aborted) {
            return emptyOutcome();
          }
          let candidatePaths: string[] = [];
          await dispatchRerunQueue.enqueue(async () => {
            if (signal?.aborted) {
              return;
            }
            const newProjectEntries = await collectProjectEntries();
            const allCurrentPaths = [
              ...new Map(
                collectWatchTestFiles(newProjectEntries).map((file) => [
                  getTestPathKey(file.testPath),
                  file.testPath,
                ]),
              ).values(),
            ];
            const requestedTestPaths: RequestedTestPaths =
              rawFileFilters && inputPaths !== undefined
                ? filterFiles(allCurrentPaths, inputPaths, rootPath)
                : inputPaths !== undefined
                  ? inputPaths
                  : 'all';
            const rerunPlan = planWatchRerun({
              projectEntries: newProjectEntries,
              previousTestFiles: watchState.lastTestFiles,
              affectedTestFiles: [],
              requestedTestPaths,
              filterTestPaths: filterWatchTestPaths,
            });
            commitWatchFileSetUpdate(rerunPlan.fileSetUpdate, watchState);
            watchState.removeFailureScreenshots?.(
              rerunPlan.fileSetUpdate?.deletedTestFiles ?? [],
            );
            if (signal?.aborted) {
              return;
            }
            candidatePaths =
              rerunPlan.decision.kind === 'rerun'
                ? rerunPlan.decision.testPaths
                : [];
            activeManualPaths = candidatePaths;
            await syncHeadedVisibleFiles(candidatePaths);
          });
          if (signal?.aborted) {
            return emptyOutcome();
          }
          const planned = buildTargetPlan(candidatePaths, { projectFilter });
          headlessPaths = planned.headlessPaths;
          headlessRowFilter = planned.headlessRowFilter;
          headedPathsByContainer = planned.headedPathsByContainer;
          testNamePatterns = planned.testNamePatterns;
          selectedFiles = planned.selectedFiles;
          executedFileKeys = planned.executedFileKeys;
          rerunTestPaths = planned.matchedPaths;
        }

        if (signal?.aborted) {
          return emptyOutcome();
        }

        const runStartFailure = await onSelected?.(selectedFiles);
        if (runStartFailure || signal?.aborted) {
          fatalErrorRef.current = null;
          return buildRerunOutcome({
            rerunTestPaths: [],
            executedFileKeys: new Set(),
            testTime: 0,
            rawCoverage: [],
            drainBuildTime: fromInvalidation,
            cancelled: Boolean(signal?.aborted),
          });
        }

        const rerunStartTime = Date.now();
        fatalErrorRef.current = null;
        syncRuntimeConfig?.();
        setUpdateSnapshot?.(updateSnapshot);
        await watchState.awaitFailureScreenshotCleanups?.();
        if (signal?.aborted) {
          return buildRerunOutcome({
            rerunTestPaths: [],
            executedFileKeys: new Set(),
            testTime: 0,
            rawCoverage: [],
            drainBuildTime: fromInvalidation,
            cancelled: true,
          });
        }

        const laneTasks: Promise<unknown[]>[] = [];
        if (headlessLane && headlessPaths.length > 0) {
          laneTasks.push(
            headlessLane.runScope(
              headlessPaths,
              updateSnapshot,
              headlessRowFilter,
            ),
          );
        }
        for (const lane of headedLanes) {
          const lanePaths = headedPathsByContainer.get(lane.containerId)!;
          if (lanePaths.length > 0) {
            laneTasks.push(
              lane.runScope(
                lanePaths,
                updateSnapshot,
                testNamePatterns?.get(lane.containerId),
              ),
            );
          }
        }

        let rerunError: Error | undefined;
        const rawCoverage: unknown[] = [];
        const settled = await Promise.allSettled(laneTasks);
        for (const entry of settled) {
          if (entry.status === 'fulfilled') {
            rawCoverage.push(...entry.value);
          } else if (!rerunError) {
            rerunError = toError(entry.reason);
          }
        }

        const cancelled = Boolean(signal?.aborted);
        const unhandledError = cancelled
          ? undefined
          : (rerunError ?? fatalErrorRef.current ?? undefined);
        return buildRerunOutcome({
          rerunTestPaths,
          executedFileKeys,
          testTime: Math.max(0, Date.now() - rerunStartTime),
          rawCoverage: cancelled ? [] : rawCoverage,
          unhandledErrors: unhandledError ? [unhandledError] : undefined,
          drainBuildTime: fromInvalidation,
          cancelled,
        });
      } finally {
        if (!fromInvalidation) {
          activeManualCycle = false;
          activeManualPaths = [];
        }
        signal?.removeEventListener('abort', onAbort);
        setUpdateSnapshot?.(undefined);
        await cancelPromise;
      }
    },
    requestRerun: async (testPaths, updateSnapshot) => {
      if (testPaths && !hasMatchingTestPath(testPaths)) {
        const freshFiles = collectWatchTestFiles(await collectProjectEntries());
        if (!hasMatchingTestPath(testPaths, freshFiles)) {
          return;
        }
      }
      await watchSignals.runDispatchRerun(updateSnapshot, testPaths ?? 'all');
      await watchSignals.awaitSignalledCycle();
    },
    setAutoRun,
  };
};
