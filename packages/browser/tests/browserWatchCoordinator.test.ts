import { describe, expect, it, rstest } from '@rstest/core';
import type { ExecutorCycleOutcome } from '@rstest/core/internal/browser';
import type { SnapshotUpdateState } from '@vitest/snapshot';
import type { BrowserRuntime } from '../src/browserRsbuild';
import { createBrowserWatchCoordinator } from '../src/browserWatchCoordinator';
import type { BrowserProjectRuntime, TestFileInfo } from '../src/protocol';
import type {
  HeadedLaneResult,
  HeadlessLaneResult,
} from '../src/schedulerSeam';
import { createWatchSignals } from '../src/watchSignals';

const makeRow = (
  name: string,
  browserName: BrowserProjectRuntime['browserName'],
  headless: boolean,
): BrowserProjectRuntime => ({
  name,
  browserName,
  instanceName: browserName,
  reportedName: `${name} (${browserName})`,
  headless,
  environmentName: name,
  projectRoot: `/root/${name}`,
  screenshotFailures: false,
  providerOptions: {},
  launchKey: `[playwright,${browserName},${headless}]`,
  runtimeConfig: {} as BrowserProjectRuntime['runtimeConfig'],
});

/**
 * Minimal replica of core's `createWatchCycleDriver` folding/queueing seam:
 * serializes cycles on `tail`, folds open queued cycles iff `updateSnapshot`
 * matches (returning the same cycle promise), and keeps differing snapshot
 * policies as distinct FIFO cycles.
 */
const createQueuedWatchDriver = (
  runCycle: (
    fileFilters: string[],
    updateSnapshot: SnapshotUpdateState,
    signal: AbortSignal,
  ) => Promise<void>,
  sessionUpdateSnapshot: SnapshotUpdateState = 'none',
) => {
  type Pending = {
    updateSnapshot: SnapshotUpdateState;
    fileFilters: string[];
    isOpen: boolean;
    cancelGeneration: number;
    cycle: Promise<void>;
  };
  let tail: Promise<void> = Promise.resolve();
  let queued: Pending | undefined;
  let cancelGeneration = 0;
  let activeAbort: AbortController | undefined;

  const enqueue = ({
    fileFilters = [],
    updateSnapshot,
  }: {
    fileFilters?: string[];
    updateSnapshot?: SnapshotUpdateState;
  }) => {
    const resolvedPolicy = updateSnapshot ?? sessionUpdateSnapshot;
    if (
      queued?.isOpen &&
      queued.cancelGeneration === cancelGeneration &&
      queued.updateSnapshot === resolvedPolicy
    ) {
      queued.fileFilters = [
        ...new Set([...queued.fileFilters, ...fileFilters]),
      ];
      return queued.cycle;
    }
    const entry: Pending = {
      updateSnapshot: resolvedPolicy,
      fileFilters: [...fileFilters],
      isOpen: true,
      cancelGeneration,
      cycle: Promise.resolve(),
    };
    entry.cycle = tail.then(async () => {
      entry.isOpen = false;
      if (entry.cancelGeneration < cancelGeneration) {
        return;
      }
      const abortController = new AbortController();
      activeAbort = abortController;
      try {
        await runCycle(
          entry.fileFilters,
          entry.updateSnapshot,
          abortController.signal,
        );
      } finally {
        if (activeAbort === abortController) {
          activeAbort = undefined;
        }
      }
    });
    queued = entry;
    tail = entry.cycle.catch(() => {});
    return entry.cycle;
  };

  const cancel = async () => {
    cancelGeneration += 1;
    const drain = tail;
    activeAbort?.abort();
    await drain;
  };

  return { enqueue, cancel };
};

const flushTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const createCoordinatorHarness = (options?: {
  filterWatchTestPaths?: (testPaths: string[]) => string[];
}) => {
  const chromiumRow = makeRow('web', 'chromium', false);
  const webkitRow = makeRow('web', 'webkit', false);
  const firefoxRow = makeRow('web', 'firefox', true);
  const fileA: TestFileInfo = {
    testPath: '/root/web/a.test.ts',
    projectName: 'web',
  };

  const watchState = {
    lastTestFiles: [fileA],
    hooksEnabled: true,
    autoRun: true,
    headedContainers: new Map(),
    invalidation: new Map(),
    pendingAffectedTestFiles: new Map(),
    pendingDeletedTestFiles: [],
    compileStartTimes: new Map(),
    pendingBuildTimeMs: 0,
  } as unknown as BrowserRuntime['watchState'];

  const executedCycles: Array<{
    updateSnapshot: SnapshotUpdateState;
    lanes: string[];
    patterns: Record<string, string | undefined>;
  }> = [];
  let currentCycleRecord: (typeof executedCycles)[number] | undefined;

  const releaseInitialCycle = Promise.withResolvers<void>();
  const initialCycleStarted = Promise.withResolvers<void>();
  let isFirstCycle = true;
  let cancelCount = 0;

  const headlessLane: HeadlessLaneResult = {
    testTime: 0,
    runScope: rstest.fn(
      async (
        _testPaths: string[],
        _updateSnapshot: SnapshotUpdateState,
        rowFilter?: (row: BrowserProjectRuntime) => boolean,
      ) => {
        if (!rowFilter || rowFilter(firefoxRow)) {
          currentCycleRecord?.lanes.push('web (firefox)');
        }
        if (isFirstCycle) {
          initialCycleStarted.resolve();
          await releaseInitialCycle.promise;
        }
        return [];
      },
    ),
    cancelActiveRun: rstest.fn(async () => {
      cancelCount += 1;
      releaseInitialCycle.resolve();
    }),
  };

  const makeHeadedLane = (row: BrowserProjectRuntime) => {
    let uiRerun:
      ((file: TestFileInfo, pattern?: string) => Promise<void>) | undefined;
    const syncedFileSets: string[][] = [];
    const lane: HeadedLaneResult = {
      containerId: row.reportedName,
      row,
      testTime: 0,
      runScope: rstest.fn(
        async (
          paths: string[],
          _updateSnapshot: SnapshotUpdateState,
          patterns?: Map<string, string>,
        ) => {
          currentCycleRecord?.lanes.push(row.reportedName);
          if (currentCycleRecord) {
            currentCycleRecord.patterns[row.reportedName] = patterns?.get(
              paths[0]!,
            );
          }
          return [];
        },
      ),
      cancelActiveRun: rstest.fn(async () => {
        cancelCount += 1;
      }),
      syncFileSet: async (files) => {
        syncedFileSets.push(files.map((file) => file.testPath));
      },
      setUiRerunHandler: (handler) => {
        uiRerun = handler;
      },
    };
    return {
      lane,
      syncedFileSets,
      triggerUiRerun: (file: TestFileInfo, pattern?: string) =>
        uiRerun!(file, pattern),
    };
  };

  const headedChromium = makeHeadedLane(chromiumRow);
  const headedWebkit = makeHeadedLane(webkitRow);

  let session!: ReturnType<typeof createBrowserWatchCoordinator>;
  const queuedDriver = createQueuedWatchDriver(
    async (fileFilters, updateSnapshot, signal) => {
      currentCycleRecord = { updateSnapshot, lanes: [], patterns: {} };
      executedCycles.push(currentCycleRecord);
      await session.runCycle({
        testPaths: fileFilters,
        updateSnapshot,
        fromInvalidation: true,
        signal,
      });
      isFirstCycle = false;
    },
  );
  const watchSignals = createWatchSignals(queuedDriver.enqueue);

  const interrupts: string[] = [];
  watchSignals.addInterrupt(() => {
    interrupts.push('headless');
  }, 'headless');
  watchSignals.addInterrupt(() => {
    interrupts.push(chromiumRow.reportedName);
  }, chromiumRow.reportedName);
  watchSignals.addInterrupt(() => {
    interrupts.push(webkitRow.reportedName);
  }, webkitRow.reportedName);

  let currentFiles: string[] = [fileA.testPath];
  const recordedBuildOutcomes: Array<{
    rerunTestPaths: string[];
    executedFileKeys?: ReadonlySet<string>;
    cancelled?: boolean;
  }> = [];

  session = createBrowserWatchCoordinator({
    rootPath: '/root',
    watchState,
    watchSignals,
    headlessLane,
    headlessRows: [firefoxRow],
    headedLanes: [headedChromium.lane, headedWebkit.lane],
    collectProjectEntries: async () => [
      { project: { name: 'web' } as any, testFiles: [...currentFiles] },
    ],
    filterWatchTestPaths: options?.filterWatchTestPaths,
    logWatchReady: () => {},
    hasMatchingTestPath: () => true,
    getFatalCompileError: () => undefined,
    fatalErrorRef: { current: null },
    buildRerunOutcome: ({
      rerunTestPaths,
      executedFileKeys,
      testTime,
      cancelled,
    }): ExecutorCycleOutcome => {
      recordedBuildOutcomes.push({
        rerunTestPaths,
        executedFileKeys,
        cancelled,
      });
      return {
        results: [],
        testResults: [],
        errors: [],
        testPaths: rerunTestPaths,
        duration: { buildTime: 0, testTime },
      };
    },
  });

  return {
    fileA,
    session,
    watchState,
    watchSignals,
    headedChromium,
    headlessLane,
    interrupts,
    executedCycles,
    recordedBuildOutcomes,
    setCurrentFiles: (files: string[]) => {
      currentFiles = files;
    },
    cancelActiveCycle: queuedDriver.cancel,
    getCancelCount: () => cancelCount,
    initialCycleStarted: initialCycleStarted.promise,
    releaseInitialCycle: () => releaseInitialCycle.resolve(),
  };
};

describe('browser watch coordinator concurrency invariants', () => {
  it('interrupts only the clicked container on UI rerun and binds targets per queued cycle across snapshot policies', async () => {
    const harness = createCoordinatorHarness();

    // Cycle 0: start a full rerun and pause while it is in flight.
    const cycle0 = harness.session.requestRerun(
      [harness.fileA.testPath],
      'none',
    );
    await harness.initialCycleStarted;
    harness.interrupts.length = 0;

    // Queue Cycle 1: snapshot-update rerun (`updateSnapshot: 'all'`) for fileA.
    const cycle1 = harness.session.requestRerun(
      [harness.fileA.testPath],
      'all',
    );
    await flushTurn();
    // Full-scope CLI rerun interrupts every lane.
    expect(harness.interrupts).toEqual([
      'headless',
      'web (chromium)',
      'web (webkit)',
    ]);
    harness.interrupts.length = 0;

    // Queue Cycle 2: UI rerun in chromium (`updateSnapshot: 'none'`, cannot
    // fold into Cycle 1's `'all'`) while Cycle 0 is still active.
    const cycle2 = harness.headedChromium.triggerUiRerun(
      harness.fileA,
      'only chromium case',
    );
    await flushTurn();
    // UI rerun must interrupt ONLY the clicked container, leaving sibling
    // headed and headless lanes undisturbed.
    expect(harness.interrupts).toEqual(['web (chromium)']);

    harness.releaseInitialCycle();
    await Promise.all([cycle0, cycle1, cycle2]);

    // Cycle 1 ran every lane with updateSnapshot: 'all' and no pattern.
    expect(harness.executedCycles[1]).toEqual({
      updateSnapshot: 'all',
      lanes: ['web (firefox)', 'web (chromium)', 'web (webkit)'],
      patterns: { 'web (chromium)': undefined, 'web (webkit)': undefined },
    });
    // Cycle 2 kept its own target and pattern instead of being consumed by
    // Cycle 1 or falling back to `'all'`.
    expect(harness.executedCycles[2]).toEqual({
      updateSnapshot: 'none',
      lanes: ['web (chromium)'],
      patterns: { 'web (chromium)': 'only chromium case' },
    });
  });

  it('merges same-policy triggers folded into one cycle and clears stale testNamePattern on full rerun', async () => {
    const harness = createCoordinatorHarness();

    const cycle0 = harness.session.requestRerun(
      [harness.fileA.testPath],
      'none',
    );
    await harness.initialCycleStarted;

    // Queue a UI single-test rerun (`updateSnapshot: 'none'`), then fold a
    // full-scope `requestRerun` with the same policy into the open queued cycle.
    const uiTrigger = harness.headedChromium.triggerUiRerun(
      harness.fileA,
      'only one test',
    );
    await flushTurn();
    const fullTrigger = harness.session.requestRerun(
      [harness.fileA.testPath],
      'none',
    );
    await flushTurn();

    harness.releaseInitialCycle();
    await Promise.all([cycle0, uiTrigger, fullTrigger]);

    // Folded into a single follow-up cycle covering all lanes with the stale
    // single-test pattern cleared.
    expect(harness.executedCycles).toHaveLength(2);
    expect(harness.executedCycles[1]).toEqual({
      updateSnapshot: 'none',
      lanes: ['web (firefox)', 'web (chromium)', 'web (webkit)'],
      patterns: { 'web (chromium)': undefined, 'web (webkit)': undefined },
    });
  });

  it('cancels active lanes once via AbortSignal and preserves scopes queued after cancellation', async () => {
    const harness = createCoordinatorHarness();

    // Start Cycle 0 and queue Cycle 1 (all lanes) behind it.
    const cycle0 = harness.session.requestRerun(
      [harness.fileA.testPath],
      'none',
    );
    await harness.initialCycleStarted;
    const droppedCycle1 = harness.session.requestRerun(
      [harness.fileA.testPath],
      'all',
    );
    await flushTurn();

    // Cancel Cycle 0 + drop Cycle 1, then immediately queue a post-cancel UI rerun
    // targeting chromium only while cancellation is unwinding.
    const cancelling = harness.cancelActiveCycle();
    const postCancelUi = harness.headedChromium.triggerUiRerun(
      harness.fileA,
      'post cancel pattern',
    );
    await Promise.all([cancelling, cycle0, droppedCycle1, postCancelUi]);

    // Each of the 3 lanes was cancelled once (no double cancel).
    expect(harness.getCancelCount()).toBe(3);
    // Cycle 1 was dropped, and Cycle 2 retained its chromium-only target & pattern!
    expect(harness.executedCycles).toHaveLength(2);
    expect(harness.executedCycles[1]).toEqual({
      updateSnapshot: 'none',
      lanes: ['web (chromium)'],
      patterns: { 'web (chromium)': 'post cancel pattern' },
    });
  });

  it('filters programmatic reruns by reported browser instance name', async () => {
    const harness = createCoordinatorHarness();
    const selectedByCycle: Array<Array<{ project: string; testPath: string }>> =
      [];

    harness.releaseInitialCycle();
    await harness.session.runCycle({
      testPaths: [harness.fileA.testPath],
      updateSnapshot: 'none',
      fromInvalidation: false,
      projectFilter: ['web (firefox)'],
      onSelected: async (files) => {
        selectedByCycle.push(files);
        return undefined;
      },
    });
    await harness.session.runCycle({
      testPaths: [harness.fileA.testPath],
      updateSnapshot: 'none',
      fromInvalidation: false,
      projectFilter: ['web (chromium)'],
      onSelected: async (files) => {
        selectedByCycle.push(files);
        return undefined;
      },
    });

    expect(selectedByCycle).toEqual([
      [{ project: 'web (firefox)', testPath: harness.fileA.testPath }],
      [{ project: 'web (chromium)', testPath: harness.fileA.testPath }],
    ]);
  });

  it('queues auto-run invalidations behind an active manual rerun without interrupting it', async () => {
    const harness = createCoordinatorHarness();
    const fileB = '/root/web/b.test.ts';
    harness.setCurrentFiles([harness.fileA.testPath, fileB]);
    harness.watchState.lastTestFiles = [
      harness.fileA,
      { testPath: fileB, projectName: 'web' },
    ];

    // Start a manual programmatic rerun (`fromInvalidation: false`) that pauses in headlessLane.
    const manualRerun = harness.session.runCycle({
      testPaths: [harness.fileA.testPath],
      updateSnapshot: 'none',
      fromInvalidation: false,
    });
    await harness.initialCycleStarted;
    harness.interrupts.length = 0;

    // While the manual rerun is in flight, an auto-run compile affects fileB.
    harness.watchState.pendingAffectedTestFiles.set('web', new Set([fileB]));
    await harness.watchSignals.runDispatchRerun();
    await flushTurn();

    // Auto-run must NOT interrupt the in-flight manual rerun.
    expect(harness.interrupts).toEqual([]);

    harness.releaseInitialCycle();
    const manualOutcome = await manualRerun;
    await harness.watchSignals.awaitSignalledCycle();

    expect(manualOutcome.testPaths).toEqual([harness.fileA.testPath]);
    expect(harness.executedCycles).toHaveLength(1);
    expect(harness.executedCycles[0]).toEqual({
      updateSnapshot: 'none',
      lanes: ['web (firefox)', 'web (chromium)', 'web (webkit)'],
      patterns: { 'web (chromium)': undefined, 'web (webkit)': undefined },
    });
  });

  it('syncs lastTestFiles while autoRun is paused without scheduling reruns or replaying on resume', async () => {
    const harness = createCoordinatorHarness();
    const fileC = '/root/web/c.test.ts';
    harness.releaseInitialCycle();
    harness.session.setAutoRun(false);

    // Add fileC while paused and trigger the watch dispatch sync.
    harness.setCurrentFiles([harness.fileA.testPath, fileC]);
    await harness.watchSignals.runDispatchRerun();

    expect(harness.executedCycles).toHaveLength(0);
    expect(harness.watchState.lastTestFiles.map((f) => f.testPath)).toEqual([
      harness.fileA.testPath,
      fileC,
    ]);

    // Delete then recreate fileC while paused — pendingDeletedTestFiles must not retain recreated fileC.
    harness.setCurrentFiles([harness.fileA.testPath]);
    await harness.watchSignals.runDispatchRerun();
    expect(
      harness.watchState.pendingDeletedTestFiles.map((f) => f.testPath),
    ).toEqual([fileC]);

    harness.setCurrentFiles([harness.fileA.testPath, fileC]);
    await harness.watchSignals.runDispatchRerun();
    expect(harness.watchState.pendingDeletedTestFiles).toEqual([]);

    // Resume autoRun and edit only fileA — only fileA should rerun, not fileC.
    harness.session.setAutoRun(true);
    harness.watchState.pendingAffectedTestFiles.set(
      'web',
      new Set([harness.fileA.testPath]),
    );
    await harness.watchSignals.runDispatchRerun();
    await harness.watchSignals.awaitSignalledCycle();

    expect(harness.executedCycles).toHaveLength(1);
    expect(harness.recordedBuildOutcomes.at(-1)?.rerunTestPaths).toEqual([
      harness.fileA.testPath,
    ]);
  });

  it('passes cancelled: true while preserving executedFileKeys on aborted cycles so buildRerunOutcome strips stale coverage', async () => {
    const harness = createCoordinatorHarness();
    const controller = new AbortController();

    const manualRerun = harness.session.runCycle({
      testPaths: [harness.fileA.testPath],
      updateSnapshot: 'none',
      fromInvalidation: false,
      signal: controller.signal,
    });
    await harness.initialCycleStarted;
    controller.abort();
    await manualRerun;

    const lastOutcome = harness.recordedBuildOutcomes.at(-1);
    expect(lastOutcome?.cancelled).toBe(true);
    expect(lastOutcome?.executedFileKeys?.size).toBe(3);
  });

  it('does not launch lanes when signal aborts while awaiting failure screenshot cleanups', async () => {
    const harness = createCoordinatorHarness();
    const cleanupStarted = Promise.withResolvers<void>();
    const releaseCleanup = Promise.withResolvers<void>();
    harness.watchState.awaitFailureScreenshotCleanups = async () => {
      cleanupStarted.resolve();
      await releaseCleanup.promise;
    };

    const controller = new AbortController();
    const manualRerun = harness.session.runCycle({
      testPaths: [harness.fileA.testPath],
      updateSnapshot: 'none',
      fromInvalidation: false,
      signal: controller.signal,
    });
    await cleanupStarted.promise;
    controller.abort();
    releaseCleanup.resolve();
    await manualRerun;

    expect(harness.headlessLane.runScope).not.toHaveBeenCalled();
    expect(harness.headedChromium.lane.runScope).not.toHaveBeenCalled();
    expect(harness.recordedBuildOutcomes.at(-1)).toMatchObject({
      rerunTestPaths: [],
      cancelled: true,
    });
  });

  it('preserves active manual paths in headed visible files during paused file-set sync unless deleted on disk', async () => {
    const fileAlpha = '/root/web/alpha.test.ts';
    const fileBeta = '/root/web/beta.test.ts';
    const harness = createCoordinatorHarness({
      filterWatchTestPaths: (paths) =>
        paths.filter((path) => path.includes('alpha')),
    });
    harness.setCurrentFiles([fileAlpha, fileBeta]);
    harness.watchState.lastTestFiles = [
      { testPath: fileAlpha, projectName: 'web' },
      { testPath: fileBeta, projectName: 'web' },
    ];
    harness.session.setAutoRun(false);

    // Start a manual rerun targeting beta (outside the initial alpha filter).
    const manualRerun = harness.session.runCycle({
      testPaths: [fileBeta],
      updateSnapshot: 'none',
      fromInvalidation: false,
    });
    await harness.initialCycleStarted;
    expect(harness.headedChromium.syncedFileSets.at(-1)).toEqual([
      fileAlpha,
      fileBeta,
    ]);

    // Saving alpha mid-run triggers a paused file-set sync; beta must remain visible.
    await harness.watchSignals.runDispatchRerun();
    expect(harness.headedChromium.syncedFileSets.at(-1)).toEqual([
      fileAlpha,
      fileBeta,
    ]);

    // Deleting beta on disk during the run still removes beta from visible files.
    harness.setCurrentFiles([fileAlpha]);
    await harness.watchSignals.runDispatchRerun();
    expect(harness.headedChromium.syncedFileSets.at(-1)).toEqual([fileAlpha]);

    // Restore disk state, finish the manual run, and confirm subsequent sync
    // returns to the default alpha-only filter.
    harness.setCurrentFiles([fileAlpha, fileBeta]);
    harness.releaseInitialCycle();
    await manualRerun;
    await harness.watchSignals.runDispatchRerun();
    expect(harness.headedChromium.syncedFileSets.at(-1)).toEqual([fileAlpha]);
  });
});
