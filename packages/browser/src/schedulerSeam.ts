import type { TestSequencer } from '@rstest/core';
import {
  applyTestSequencer,
  type ExecutorCycleOutcome,
  type ExecutorRunCycleOptions,
  type RawTestFileResult,
} from '@rstest/core/internal/browser';
import type { SnapshotUpdateState } from '@vitest/snapshot';
import { getHeadlessConcurrency } from './concurrency';
import {
  getFileTaskId,
  type BrowserDispatchRequest,
  type BrowserProjectRuntime,
  type TestFileInfo,
} from './protocol';
import type { BrowserProviderContext, BrowserProviderPage } from './providers';

/**
 * The contract between the controller and whichever run branch executes a run.
 * It lives outside both so the schedulers never reach back into the controller
 * for a type: the controller owns the run's shape, the schedulers own the run.
 */

/**
 * The watch-session control surface a watch-mode controller run hands back with
 * its initial cycle. Every rerun trigger the host owns (dev rebuild, HMR, the
 * in-page rerun button) resolves its own scope and then signals core's
 * invalidation subscriber; core resets the cycle state and calls back into
 * {@link BrowserWatchSession.runCycle} to execute it. A trigger that resolves to
 * no work never signals, so a scope matching none of this host's files produces
 * no cycle and no cycle output.
 */
export type BrowserWatchSession = {
  /** Execute the scope the last trigger resolved, as one cycle outcome. */
  runCycle: (
    testPaths: string[],
    updateSnapshot: SnapshotUpdateState,
    onSelected?: ExecutorRunCycleOptions['onSelected'],
  ) => Promise<ExecutorCycleOutcome>;
  /** Explicit path-scoped rerun request (a CLI shortcut's browser fanout). */
  requestRerun: (
    testPaths?: string[],
    updateSnapshot?: SnapshotUpdateState,
  ) => Promise<void>;
};

export type BrowserV8CoverageRuntime = {
  start: (page: BrowserProviderPage) => Promise<void>;
  take: (
    page: BrowserProviderPage,
    projectRoot: string,
    projectName?: string,
  ) => Promise<unknown | null>;
};

/**
 * What the headless scheduler produces after its initial cycle. Watch
 * planning is owned by the controller-level coordinator; the lane exposes only
 * execution and lifecycle hooks.
 */
export type HeadlessLaneResult = {
  testTime: number;
  rawCoverage?: unknown[];
  runScope: (
    testPaths: string[],
    updateSnapshot: SnapshotUpdateState,
  ) => Promise<unknown[]>;
  close?: () => Promise<void>;
};

/**
 * What one headed container scheduler produces after its initial cycle. Each
 * headed `(project, browser)` row has its own lane and container window.
 */
export type HeadedLaneResult = {
  containerId: string;
  row: BrowserProjectRuntime;
  testTime: number;
  rawCoverage?: unknown[];
  runScope: (
    testPaths: string[],
    updateSnapshot: SnapshotUpdateState,
    testNamePatterns?: Map<string, string>,
  ) => Promise<unknown[]>;
  syncFileSet: (allCurrentTestFiles: readonly TestFileInfo[]) => Promise<void>;
  setUiRerunHandler: (
    handler: (file: TestFileInfo, testNamePattern?: string) => Promise<void>,
  ) => void;
  close?: () => Promise<void>;
};

/**
 * How the shared dispatch layer reaches the pages of whichever run branch is
 * live. Only the running branch knows its pages, so it installs the resolver
 * and the dispatch layer stays branch-agnostic.
 */
export type DispatchPageResolver = (
  target?: BrowserDispatchRequest['target'],
  runId?: string,
) => {
  runnerPage?: BrowserProviderPage;
  containerPage?: BrowserProviderPage;
  isRunCurrent?: () => boolean;
};

/**
 * The dispatch lanes a run's schedulers install, keyed by request shape: a
 * session target shot resolves in the headless lane's registry, a runId-named
 * shot resolves across the headed container lanes to the registry that minted
 * that runId. No cross-lane fallback — a request that misses its own lane
 * produces `{}` and the dispatch layer's existing errors surface instead.
 */
export type DispatchLanes = {
  headless?: DispatchPageResolver;
  headed?: Map<string, DispatchPageResolver>;
};

/**
 * One `(project, instanceName, testPath)` scheduling unit: plan-level files are
 * keyed by `(project, testPath)`, and the instance dimension is added once per
 * scheduling boundary so every consumer — page batches, sessions, page
 * options, coverage guards — sees the full unit and reads the row's
 * runtime-effective fields off it instead of a per-key side map.
 */
export type ScheduledTestFile = {
  testPath: string;
  projectName: string;
  row: BrowserProjectRuntime;
};

/**
 * Group rows by project name — the lookup `expandToRows` consumes. Lanes call
 * it with their own row subset so each lane expands against the rows it owns.
 */
export const groupRowsByProject = (
  rows: readonly BrowserProjectRuntime[],
): Map<string, BrowserProjectRuntime[]> => {
  const rowsByProject = new Map<string, BrowserProjectRuntime[]>();
  for (const row of rows) {
    const group = rowsByProject.get(row.name) ?? [];
    group.push(row);
    rowsByProject.set(row.name, group);
  }
  return rowsByProject;
};

export async function sequenceBrowserFiles(
  files: TestFileInfo[],
  sequencer: TestSequencer,
): Promise<TestFileInfo[]> {
  const filesByProject = new Map<string, TestFileInfo[]>();
  for (const file of files) {
    const group = filesByProject.get(file.projectName) ?? [];
    group.push(file);
    filesByProject.set(file.projectName, group);
  }

  const ordered = await Promise.all(
    Array.from(filesByProject, ([projectName, projectFiles]) =>
      applyTestSequencer(
        projectFiles,
        (file) => file.testPath,
        sequencer,
        projectName,
      ),
    ),
  );
  return ordered.flat();
}

const compareStrings = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

/**
 * Build the scheduling queue as `(project, browser)` row groups: the files of
 * each row come in plan order, and whole rows follow each other. The batch
 * loop needs same-row files consecutive (a non-isolated page reuses its
 * fixtures per row), so interleaving browsers — flatMap's natural file-major
 * order — would make every batch a single file. Concurrency keeps this fair
 * (workers drain from one queue), so grouping is a scheduling-order change,
 * not a serialization.
 */
export const expandToRows = (
  files: readonly {
    testPath: string;
    projectName: string;
  }[],
  rowsByProject: ReadonlyMap<string, BrowserProjectRuntime[]>,
): ScheduledTestFile[] => {
  const expanded = files
    .flatMap((file) =>
      (rowsByProject.get(file.projectName) ?? []).map((row) => ({
        testPath: file.testPath,
        projectName: file.projectName,
        row,
      })),
    )
    .sort(
      (a, b) =>
        compareStrings(a.row.name, b.row.name) ||
        compareStrings(a.row.instanceName, b.row.instanceName),
    );
  // Pack by launch (in order of first appearance, so row order still decides
  // which browser goes first): a capped pool finishes a browser before moving
  // to the next instead of reopening it. `sort` is stable.
  const launchOrder = new Map<string, number>();
  for (const { row } of expanded) {
    if (!launchOrder.has(row.launchKey)) {
      launchOrder.set(row.launchKey, launchOrder.size);
    }
  }
  return expanded.sort(
    (a, b) =>
      launchOrder.get(a.row.launchKey)! - launchOrder.get(b.row.launchKey)!,
  );
};

/**
 * Bailed files never run, so they carry no case results — mirror the node
 * pool's skip result (`runInPool.ts`) so the summary reports them as skipped
 * rather than dropping them silently.
 */
export const makeSkippedFileResult = (
  testPath: string,
  project: string,
): RawTestFileResult => ({
  testId: getFileTaskId(testPath),
  status: 'skipped',
  name: '',
  testPath,
  project,
  results: [],
});

/**
 * The shared file budget across multiple lanes (mixed headless+headed or
 * multiple headed windows): `pool.maxWorkers` (or the headless default)
 * clamped by the runs actually scheduled — `file x row` across all lanes —
 * so one file fanned out over several rows is not clamped to one slot.
 */
export const getMixedLaneConcurrency = (
  context: Parameters<typeof getHeadlessConcurrency>[0],
  lanes: {
    headlessFiles: readonly { testPath: string; projectName: string }[];
    headlessRows: readonly BrowserProjectRuntime[];
    headedFiles: readonly { testPath: string; projectName: string }[];
    headedRows: readonly BrowserProjectRuntime[];
  },
): number =>
  getHeadlessConcurrency(
    context,
    expandToRows(lanes.headlessFiles, groupRowsByProject(lanes.headlessRows))
      .length +
      expandToRows(lanes.headedFiles, groupRowsByProject(lanes.headedRows))
        .length,
  );

/**
 * Close pages added to `context` since `retainedPages` was snapshotted, bounded
 * by `timeoutMs` so a wedged same-origin popup cannot stall teardown or recovery.
 */
export const closeSecondaryPages = async (
  context: BrowserProviderContext,
  retainedPages: ReadonlySet<BrowserProviderPage>,
  timeoutMs: number,
): Promise<void> => {
  const pagesToClose = context
    .pages()
    .filter((page) => !retainedPages.has(page));
  if (pagesToClose.length === 0) {
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all(pagesToClose.map((page) => page.close())),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(
            new Error(
              `Secondary page cleanup did not finish within ${timeoutMs}ms`,
            ),
          );
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
};
