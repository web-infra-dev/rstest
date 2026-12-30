import { describe, expect, it, rstest, type TestSequencer } from '@rstest/core';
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
  ) => Promise<void>,
  sessionUpdateSnapshot: SnapshotUpdateState = 'none',
) => {
  type Pending = {
    updateSnapshot: SnapshotUpdateState;
    fileFilters: string[];
    isOpen: boolean;
    cycle: Promise<void>;
  };
  let tail: Promise<void> = Promise.resolve();
  let queued: Pending | undefined;

  return ({
    fileFilters = [],
    updateSnapshot,
  }: {
    fileFilters?: string[];
    updateSnapshot?: SnapshotUpdateState;
  }) => {
    const resolvedPolicy = updateSnapshot ?? sessionUpdateSnapshot;
    if (queued?.isOpen && queued.updateSnapshot === resolvedPolicy) {
      queued.fileFilters = [
        ...new Set([...queued.fileFilters, ...fileFilters]),
      ];
      return queued.cycle;
    }
    const entry: Pending = {
      updateSnapshot: resolvedPolicy,
      fileFilters: [...fileFilters],
      isOpen: true,
      cycle: Promise.resolve(),
    };
    entry.cycle = tail.then(() => {
      entry.isOpen = false;
      return runCycle(entry.fileFilters, entry.updateSnapshot);
    });
    queued = entry;
    tail = entry.cycle.catch(() => {});
    return entry.cycle;
  };
};

const flushTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const createCoordinatorHarness = (sequencer?: TestSequencer) => {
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

  const headlessLane: HeadlessLaneResult = {
    testTime: 0,
    runScope: rstest.fn(async () => {
      currentCycleRecord?.lanes.push('web (firefox)');
      if (isFirstCycle) {
        initialCycleStarted.resolve();
        await releaseInitialCycle.promise;
      }
      return [];
    }),
  };

  const makeHeadedLane = (row: BrowserProjectRuntime) => {
    let uiRerun:
      ((file: TestFileInfo, pattern?: string) => Promise<void>) | undefined;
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
      syncFileSet: async () => {},
      setUiRerunHandler: (handler) => {
        uiRerun = handler;
      },
    };
    return {
      lane,
      triggerUiRerun: (file: TestFileInfo, pattern?: string) =>
        uiRerun!(file, pattern),
    };
  };

  const headedChromium = makeHeadedLane(chromiumRow);
  const headedWebkit = makeHeadedLane(webkitRow);

  let session!: ReturnType<typeof createBrowserWatchCoordinator>;
  const watchSignals = createWatchSignals(
    createQueuedWatchDriver(async (fileFilters, updateSnapshot) => {
      currentCycleRecord = { updateSnapshot, lanes: [], patterns: {} };
      executedCycles.push(currentCycleRecord);
      await session.runCycle(fileFilters, updateSnapshot);
      isFirstCycle = false;
    }),
  );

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

  session = createBrowserWatchCoordinator({
    watchState,
    watchSignals,
    sequencer,
    headlessLane,
    headlessRows: [firefoxRow],
    headedLanes: [headedChromium.lane, headedWebkit.lane],
    collectProjectEntries: async () => [
      { project: { name: 'web' } as any, testFiles: [fileA.testPath] },
    ],
    logWatchReady: () => {},
    hasMatchingTestPath: () => true,
    getFatalCompileError: () => undefined,
    fatalErrorRef: { current: null },
    buildRerunOutcome: ({
      rerunTestPaths,
      testTime,
      unhandledErrors,
    }): ExecutorCycleOutcome => ({
      results: [],
      testResults: [],
      errors: unhandledErrors ?? [],
      testPaths: rerunTestPaths,
      duration: { buildTime: 0, testTime },
    }),
  });

  return {
    fileA,
    watchState,
    headlessLane,
    headedWebkit,
    session,
    headedChromium,
    interrupts,
    executedCycles,
    initialCycleStarted: initialCycleStarted.promise,
    releaseInitialCycle: () => releaseInitialCycle.resolve(),
  };
};

describe('browser watch coordinator concurrency invariants', () => {
  it('sequences a project once across headless and headed instances', async () => {
    const sequencer = rstest.fn(async (paths: string[]) => paths.toReversed());
    const harness = createCoordinatorHarness(sequencer);
    const { fileA, watchState, headlessLane, headedChromium, headedWebkit } =
      harness;
    const fileB = { ...fileA, testPath: '/root/web/b.test.ts' };
    watchState.lastTestFiles.push(fileB, {
      ...fileA,
      testPath: '/root/web/c.test.ts',
    });
    harness.releaseInitialCycle();

    const outcome = await harness.session.runCycle(
      [fileB.testPath, fileA.testPath],
      'none',
    );
    expect(outcome.errors).toEqual([]);

    expect(sequencer).toHaveBeenCalledTimes(1);
    expect(sequencer).toHaveBeenCalledWith([fileA.testPath, fileB.testPath], {
      projectName: 'web',
    });
    expect(headlessLane.runScope).toHaveBeenCalledWith([fileB, fileA], 'none');
    for (const { lane } of [headedChromium, headedWebkit]) {
      expect(lane.runScope).toHaveBeenCalledWith(
        [fileB.testPath, fileA.testPath],
        'none',
        undefined,
      );
    }
  });

  it('reports a sequencer rejection as a setup failure without dispatching files', async () => {
    const error = new Error('Sequencing failed');
    const { fileA, session, headlessLane, headedChromium } =
      createCoordinatorHarness(async () => {
        throw error;
      });
    const outcome = await session.runCycle([fileA.testPath], 'none');
    expect(outcome.failure).toBe('setup');
    expect(outcome.errors).toEqual([error]);
    expect(outcome.testPaths).toEqual([]);
    expect(headlessLane.runScope).not.toHaveBeenCalled();
    expect(headedChromium.lane.runScope).not.toHaveBeenCalled();
  });

  it('skips files removed while the sequencer is running', async () => {
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const harness = createCoordinatorHarness(async (paths) => {
      started.resolve();
      await resume.promise;
      return paths.reverse();
    });
    const { fileA, watchState, headlessLane } = harness;
    const fileB = { ...fileA, testPath: '/root/web/b.test.ts' };
    watchState.lastTestFiles.push(fileB);
    harness.releaseInitialCycle();

    const cycle = harness.session.runCycle(
      [fileA.testPath, fileB.testPath],
      'none',
    );
    await started.promise;
    watchState.lastTestFiles = [{ ...fileA }];
    resume.resolve();
    const outcome = await cycle;

    expect(outcome.errors).toEqual([]);
    expect(headlessLane.runScope).toHaveBeenCalledWith([fileA], 'none');
  });

  it('skips only the superseded container when a UI rerun interrupts sequencing', async () => {
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const harness = createCoordinatorHarness(async (paths) => {
      started.resolve();
      await resume.promise;
      return paths;
    });
    harness.releaseInitialCycle();

    const first = harness.session.requestRerun(
      [harness.fileA.testPath],
      'none',
    );
    await started.promise;
    const rerun = harness.headedChromium.triggerUiRerun(
      harness.fileA,
      'one case',
    );
    await flushTurn();
    resume.resolve();
    await Promise.all([first, rerun]);

    expect(harness.executedCycles).toEqual([
      expect.objectContaining({ lanes: ['web (firefox)', 'web (webkit)'] }),
      {
        updateSnapshot: 'none',
        lanes: ['web (chromium)'],
        patterns: { 'web (chromium)': 'one case' },
      },
    ]);
  });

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
    // Full-scope rerun interrupts every lane.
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
    // full-scope rerun with the same policy into the open queued cycle.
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
});
