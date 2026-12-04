import type { SnapshotUpdateState } from '@vitest/snapshot';
import { exitReporters } from '../../reporter';
import type {
  ExecutorCycleOutcome,
  SelectedTestFile,
  TestExecutor,
} from '../../types';
import type { CoverageProvider } from '../../types/coverage';
import {
  clearScreen,
  color,
  logger,
  toError,
  type TraceController,
  type TraceEvent,
  type TraceRun,
} from '../../utils';
import { logWatchReadyMessage, type setupCliShortcuts } from './cliShortcuts';
import {
  createRunStartBarrier,
  finalizeRunCycle,
  notifyReportersOnTestRunStart,
  runLifecycleStep,
} from '../execution/finalizeRun';
import {
  GLOBAL_TEARDOWN_ERROR,
  cycleFailureOutcome,
  runGlobalTeardown,
} from '../execution/globalSetup';
import { RunTimer } from '../execution/runTimer';
import type { Rstest } from '../rstest';
import {
  collectFailedTestPaths,
  collectUnmatchedSnapshotTestPaths,
  prepareWatchCycleState,
} from './watchState';

/**
 * What asked for a cycle. Two triggers fold into one cycle only when they are
 * the same kind asking the same thing (see {@link canFold}), so this is the
 * identity that decides it — not the option shape, which several kinds share.
 *
 * `'invalidation'` is a transport's own signal (a dev rebuild, an HMR update,
 * the browser host's file-set diff); the rest are the CLI shortcuts whose whole
 * request lives in the options object — on the node side. The browser host
 * resolves every trigger it owns through the same file-set diff, a shortcut's
 * `requestRerun` included, so every browser cycle arrives as `'invalidation'`;
 * cycle-specific state such as `updateSnapshot` still travels with that cycle.
 * The `t`/`p` shortcuts and the browser initial cycle carry no trigger and so
 * never fold: `t`/`p` bind a pattern or
 * filter that lives on `context`, outside the options a fold would union, so
 * two of them are not the same request even when their options match. (The node
 * initial cycle is not in that group — it arrives as `'invalidation'`, because
 * the initial compile is what signals it — but nothing can be queued behind an
 * executor before its first cycle, so it folds with nothing reachable either.)
 */
export type WatchCycleTrigger =
  'invalidation' | 'run-all' | 'run-failed' | 'update-snapshot';

export type WatchCycleSettledInfo = {
  reportersStarted: boolean;
  cancelled: boolean;
  closed: boolean;
};

export type WatchCycleOptions = {
  mode?: 'all' | 'on-demand';
  fileFilters?: string[];
  rawFileFilters?: boolean;
  projectFilter?: string[];
  trigger?: WatchCycleTrigger;
  outcome?: ExecutorCycleOutcome;
  /**
   * Only for a trigger that asks for one, which is the `u` shortcut. Left out,
   * a cycle takes the session's configured value. The `u` handler also flips
   * the live `snapshotManager` option for node snapshot APIs, but executors use
   * this cycle-scoped value so unrelated queued cycles cannot inherit the
   * update window.
   */
  updateSnapshot?: SnapshotUpdateState;
  /**
   * Post-globalSetup env change-set, produced by the core-owned pre-cycle
   * globalSetup stage. Set on the session's initial browser cycle only — that
   * cycle is the host launch, and the host keeps the change-set for the whole
   * session. The node executor ignores this field because its pool composes the
   * same context-local overlay at dispatch.
   */
  env?: Record<string, string | undefined>;
  /** Serialized pre-cycle hook (applies one-shot programmatic overrides). */
  beforeRun?: () => Promise<void> | void;
  /** Serialized post-cycle hook (restores one-shot programmatic overrides). */
  afterRun?: () => Promise<void> | void;
  /** Called synchronously inside the serial queue once the cycle settles. */
  onCycleSettled?: (info: WatchCycleSettledInfo) => void;
};

/**
 * The one place a watch cycle happens, for every executor and every trigger
 * (dev rebuild, HMR, CLI shortcut, in-page rerun button, programmatic API).
 */
export interface WatchCycleDriver {
  runCycle(executor: TestExecutor, options?: WatchCycleOptions): Promise<void>;
  /**
   * Run one unified serialized cycle across zero, one, or multiple executors
   * (used by programmatic `watcher.rerun()` so mixed Node + Browser sessions
   * produce a single coherent `TestRunResult` and one reporter run).
   */
  runExecutorsCycle(
    executors: TestExecutor[],
    options?: WatchCycleOptions,
  ): Promise<void>;
  /**
   * Cancel the active cycle (and drop any earlier-queued cycles) without
   * tearing down the session. Resolves once the cancelled work has unwound.
   */
  cancelActiveRuns(): Promise<void>;
  /**
   * Run a maintenance task (baseline sync, coverage toggle) inside the same
   * serial queue so it never races an in-flight cycle.
   */
  runSerialized<T>(fn: () => Promise<T>): Promise<T>;
  /**
   * Mark executors as settled past startup (used by `initialRun: false` idle boot).
   */
  markSettled(executors: TestExecutor[]): void;
  /**
   * Await node startup, whose first cycle is started by a compiler callback.
   * Browser startup awaits runCycle directly.
   */
  firstCycle(executor: TestExecutor): Promise<void>;
  /**
   * Whether every one of `executors` has settled its first cycle of this
   * session. Shortcuts are installed before the first one so the ready banner
   * always has a stdin owner, which leaves a window where a rerun key would
   * reach executors that are still starting up — and the two sides of a mixed
   * run leave it independently. The node initial cycle landing says nothing about
   * the browser host, whose watch session does not exist until its own initial
   * cycle boots the runtime, so a shortcut is answerable only once every side of
   * the run is past startup.
   *
   * Settled, not succeeded: a failed test result still leaves its executor ready
   * for shortcuts. A first-cycle executor rejection instead rejects startup;
   * the caller closes the session rather than accepting further shortcuts.
   */
  hasSettledCycle(executors: TestExecutor[]): boolean;
}

type PendingCycle = {
  /**
   * Resolved once, when this trigger queued its cycle — never re-read at
   * dispatch. `updateSnapshot` is why: the `u` shortcut flips the live flag
   * around the cycles it asks for, so a cycle reading it at dispatch could
   * inherit a flag no trigger of its own set and rewrite the snapshots of every
   * file it happens to run.
   */
  options: WatchCycleOptions & { updateSnapshot: SnapshotUpdateState };
  cycle: Promise<void>;
  /**
   * Whether a further trigger may still fold into this cycle. Owned by the
   * entry rather than compared against a per-executor slot, so a cycle can only
   * ever close its own window: an earlier cycle reaching the queue's head after
   * a later trigger queued its own has no way to express closing that one.
   */
  isOpen: boolean;
  cancelGeneration: number;
};

/**
 * Whether a trigger may fold its request into a queued cycle instead of
 * queueing its own behind it, so a burst becomes one answer rather than the
 * same files run back to back with a summary each time.
 *
 * Two triggers fold when they are the same {@link WatchCycleTrigger} asking the
 * same thing: same `mode`, same resolved `updateSnapshot`, and agreeing on
 * whether they brought a file list. That covers the two bursts a user can
 * actually produce — quick saves (one `onAfterDevCompile` per browser project,
 * or two edits inside one cycle) and a held-down `a`/`f`/`u`, which is
 * fire-and-forget from the stdin owner and so queues one cycle per press.
 *
 * Different kinds never fold, and neither does a kind that carries no trigger.
 * A shortcut binds state to the file list it chose, so folding across kinds
 * would apply one kind's state to files the other selected — `u`'s
 * snapshot-update flag is the destructive case. `t`/`p` carry no trigger at all
 * because the pattern and filter they bind live on `context`, outside the
 * options object: two `t` presses can have identical options and still be
 * different requests, so identity here cannot see the difference.
 *
 * Folding is then a plain union of the file lists, the one thing two same-kind
 * triggers disagree on. Both lists have to be there to union: an absent list
 * means the executor resolves its own scope at cycle time, which is not the
 * broader scope it looks like — the node side pulls the entries its rebuild
 * affected, while the browser side reads it as no files at all.
 *
 * Keeping the kinds apart costs one empty summary in a narrow order: an
 * unfiltered shortcut cycle queued ahead of an invalidation cycle runs
 * everything and consumes the rebuild's diff on its way (the node side pulls
 * `calcEntriesToRerun` every cycle, and each pull advances the baseline),
 * leaving the invalidation cycle nothing to run. Accepted over a fold exception
 * for `mode: 'all'`, which would need exactly the executor-shape awareness this
 * predicate exists to avoid. The reverse order is unaffected.
 */
const canFold = (
  queued: PendingCycle['options'],
  incoming: PendingCycle['options'],
): boolean =>
  queued.trigger !== undefined &&
  queued.trigger === incoming.trigger &&
  queued.mode === incoming.mode &&
  queued.updateSnapshot === incoming.updateSnapshot &&
  !!queued.fileFilters === !!incoming.fileFilters &&
  Boolean(queued.rawFileFilters) === Boolean(incoming.rawFileFilters);

export function createWatchCycleDriver({
  timer,
  context,
  coverageProvider = null,
  getCoverageProvider = () => coverageProvider,
  traceController,
  getTraceRun,
  setTraceRun,
  enableCliShortcuts,
  isSessionClosing,
}: {
  timer: RunTimer;
  context: Rstest;
  coverageProvider?: CoverageProvider | null;
  getCoverageProvider?: () => CoverageProvider | null;
  traceController: TraceController;
  getTraceRun: () => TraceRun;
  setTraceRun: (traceRun: TraceRun) => void;
  enableCliShortcuts: boolean;
  /**
   * Whether the session teardown has started. A queued cycle must stop before
   * touching shared state or a closed executor. A cycle already in flight when
   * teardown starts produces results about the teardown, not about the tests:
   * the node pool rejects its running task with a worker-stopped error as it
   * shuts down. Finalizing that would report a failure the user never caused —
   * and, on a config-change restart, the exit code it writes outlives the
   * session and fails the run that replaces it.
   */
  isSessionClosing: () => boolean;
}): WatchCycleDriver {
  let buildId = 0;
  let cancelGeneration = 0;
  let activeCycle:
    | {
        abortController: AbortController;
        cancelled: boolean;
      }
    | undefined;
  // The session's configured value, read before any cycle can run. A cycle
  // without an explicit update policy keeps this value even while `u` briefly
  // changes the live snapshot manager option for compatibility with node runs.
  const sessionUpdateSnapshot = context.snapshotManager.options.updateSnapshot;
  // Reads the *current* buffer at emit time, so a browser cycle's events land
  // in the run buffer this loop rotated in for it.
  const onTraceEvents = context.trace
    ? (events: TraceEvent[]) => getTraceRun().onEvents?.(events)
    : undefined;
  // Serializes cycles across every executor: a node rebuild landing while a
  // browser rerun is mid-flight must not interleave with it on the shared
  // `stateManager`, which each cycle resets. The two split watch paths used to
  // make that impossible by construction; one loop has to make it impossible by
  // queueing.
  let tail: Promise<unknown> = Promise.resolve();
  // Per executor, the cycle queued most recently that has not started reading
  // its scope yet — the one a further invalidation folds into instead of
  // queueing behind.
  const pending = new Map<TestExecutor, PendingCycle>();
  // Executors whose first cycle has settled, so a shortcut key can reach them.
  // Doubles as the first-cycle discriminator below: `tail` serializes every
  // cycle across every executor, so anything dispatched earlier has already
  // reached its `finally` by the time the next one asks.
  const settled = new Set<TestExecutor>();
  const firstCycles = new Map<
    TestExecutor,
    { promise: Promise<void>; resolve: (cycle: Promise<void>) => void }
  >();
  const firstCycle = (executor: TestExecutor) => {
    let first = firstCycles.get(executor);
    if (!first) {
      let resolve!: (cycle: Promise<void>) => void;
      const promise = new Promise<void>((accept) => {
        resolve = accept;
      });
      // runCycle callers may observe the same rejection directly.
      void promise.catch(() => {});
      first = { promise, resolve };
      firstCycles.set(executor, first);
    }
    return first;
  };

  const emptyCycleOutcome = (): ExecutorCycleOutcome => ({
    results: [],
    testResults: [],
    errors: [],
    testPaths: [],
    duration: { buildTime: 0, testTime: 0 },
  });

  const executeCycle = async (
    executors: TestExecutor[],
    entry: PendingCycle,
  ): Promise<void> => {
    const {
      mode = 'all',
      fileFilters,
      rawFileFilters,
      projectFilter,
      trigger,
      updateSnapshot,
      env,
      outcome: suppliedOutcome,
      beforeRun,
      afterRun,
      onCycleSettled,
    } = entry.options;
    if (isSessionClosing()) {
      onCycleSettled?.({
        reportersStarted: false,
        cancelled: false,
        closed: true,
      });
      return;
    }
    if (entry.cancelGeneration < cancelGeneration) {
      onCycleSettled?.({
        reportersStarted: false,
        cancelled: true,
        closed: false,
      });
      return;
    }
    // One id per cycle across all executors: consumers only require it to move
    // (the node pool flushes its worker cache on a change, the browser host
    // keys run-token staleness off it), never to be contiguous per executor.
    buildId += 1;
    // What a first cycle skips is the snapshot half only; see
    // `prepareWatchCycleState` for why the two halves part ways there.
    const isFirstCycle =
      executors.length > 0 &&
      executors.every((executor) => !settled.has(executor));
    // In mixed watch the browser starts after the node cycle has finished.
    const initialTimer = isFirstCycle
      ? buildId === 1
        ? timer
        : new RunTimer()
      : undefined;
    const cycleStart = Date.now();
    prepareWatchCycleState(context, { isFirstCycle });
    // The run opens lazily — see `InternalContext.openReporterRun`. A rebuild
    // that reaches no test then opens nothing and leaves the screen as it was.
    let runOpened: Promise<Error | undefined> | undefined;
    let selectedFiles: SelectedTestFile[] = [];
    let runStartFailure: Error | undefined;
    const openRun = () =>
      (runOpened ??= (async () => {
        // The first cycle and every shortcut clear on their own terms; only a
        // rebuild-driven rerun clears here, once it is known to be one.
        if (mode === 'on-demand') clearScreen();
        const failure = await notifyReportersOnTestRunStart(
          context,
          selectedFiles,
        );
        runStartFailure ??= failure;
        return failure;
      })());
    context.openReporterRun = openRun;
    const abortController = new AbortController();
    const currentCycle = {
      abortController,
      cancelled: false,
    };
    activeCycle = currentCycle;
    let settledNotified = false;
    const notifySettled = (info: WatchCycleSettledInfo): void => {
      if (settledNotified) return;
      settledNotified = true;
      onCycleSettled?.(info);
    };
    let didBeforeRun = false;
    try {
      await beforeRun?.();
      didBeforeRun = true;
      const onSelected = async (files: SelectedTestFile[]) => {
        selectedFiles = files;
        if (currentCycle.cancelled || abortController.signal.aborted) {
          return undefined;
        }
        const failure =
          files.length || mode === 'all' ? await openRun() : undefined;
        if (files.length && !failure) initialTimer?.startTests();
        return failure;
      };
      let outcomes: ExecutorCycleOutcome[];
      if (suppliedOutcome) {
        outcomes = [suppliedOutcome];
      } else if (executors.length === 0) {
        await onSelected([]);
        outcomes = [];
      } else if (executors.length === 1) {
        const executor = executors[0]!;
        let outcome: ExecutorCycleOutcome;
        try {
          outcome = await executor.runCycle({
            buildId,
            mode,
            fileFilters,
            rawFileFilters,
            projectFilter,
            signal: abortController.signal,
            fromInvalidation: trigger === 'invalidation',
            updateSnapshot,
            env,
            onTraceEvents,
            onSelected,
          });
        } catch (error) {
          outcome = abortController.signal.aborted
            ? emptyCycleOutcome()
            : cycleFailureOutcome([toError(error)]);
        }
        outcomes = [outcome];
      } else {
        const selections = createRunStartBarrier(executors.length, onSelected);
        const settledCycles = await Promise.allSettled(
          executors.map(async (executor, index) => {
            try {
              return await executor.runCycle({
                buildId,
                mode,
                fileFilters,
                rawFileFilters,
                projectFilter,
                signal: abortController.signal,
                fromInvalidation: trigger === 'invalidation',
                updateSnapshot,
                env,
                onTraceEvents,
                onSelected: selections[index],
              });
            } finally {
              await selections[index]?.([]);
            }
          }),
        );
        outcomes = settledCycles.map((cycle) => {
          if (cycle.status === 'fulfilled') return cycle.value;
          return abortController.signal.aborted
            ? emptyCycleOutcome()
            : cycleFailureOutcome([toError(cycle.reason)]);
        });
      }

      if (isSessionClosing()) {
        notifySettled({
          reportersStarted: false,
          cancelled: false,
          closed: true,
        });
        return;
      }

      const wasCancelled =
        currentCycle.cancelled || abortController.signal.aborted;
      // A cycle that ran nothing may still have something to report: an
      // error, or a retired file the summary must stop counting. A cancelled
      // cycle never opens a new reporter run if it had not opened one yet.
      if (
        !wasCancelled &&
        (mode === 'all' ||
          outcomes.some(
            (outcome) =>
              outcome.results.length ||
              outcome.errors.length ||
              outcome.deletedTestPaths?.length,
          ))
      ) {
        await openRun();
      }
      let sessionEndingError: Error | undefined;
      if (!wasCancelled) {
        const fatalOutcome = outcomes.find((o) => o.failure === 'fatal');
        const setupOutcomes = outcomes.filter((o) => o.failure === 'setup');
        if (runStartFailure && isFirstCycle) {
          // The failure is already recorded for the run; the first cycle only
          // ends the session with it, without adding it to the outcome again.
          sessionEndingError = runStartFailure;
        } else if (fatalOutcome) {
          sessionEndingError = fatalOutcome.errors[0];
        } else if (isFirstCycle && setupOutcomes.length > 0) {
          const setupErrors = setupOutcomes.flatMap((o) => o.errors);
          sessionEndingError =
            setupErrors.length === 1
              ? setupErrors[0]
              : new AggregateError(setupErrors, 'Run setup failed');
        }
      }
      const duration =
        initialTimer?.finish() ??
        (outcomes.length === 1
          ? {
              ...outcomes[0]!.duration,
              totalTime:
                outcomes[0]!.duration.buildTime +
                outcomes[0]!.duration.testTime,
            }
          : (() => {
              const buildTime = Math.max(
                0,
                ...outcomes.map((o) => o.duration.buildTime),
              );
              const testTime = Math.max(
                0,
                ...outcomes.map((o) => o.duration.testTime),
              );
              return {
                buildTime,
                testTime,
                totalTime: Math.max(
                  Date.now() - cycleStart,
                  buildTime + testTime,
                ),
              };
            })());
      await finalizeRunCycle(context, {
        outcomes,
        duration,
        mode,
        isWatchMode: true,
        isInterrupted: () => isSessionClosing(),
        cancelled: wasCancelled,
        reportersStarted: runOpened !== undefined,
        coverageProvider: getCoverageProvider(),
        reportOnFailure: context.normalizedConfig.coverage.reportOnFailure,
        traceRun: getTraceRun(),
      });
      setTraceRun(traceController.beginRun());
      context.exitCode.finishCycle();
      notifySettled({
        reportersStarted: runOpened !== undefined,
        cancelled: wasCancelled,
        closed: false,
      });
      if (sessionEndingError && !isFirstCycle) {
        try {
          await context.closeWatchSession?.();
        } finally {
          context.onFatalWatchFailure?.(sessionEndingError);
        }
      }
      if (sessionEndingError) {
        if (isFirstCycle) throw sessionEndingError;
        return;
      }
      // A cycle that opened no run leaves the screen as it was, banner included.
      if (runOpened && !wasCancelled) {
        logWatchReadyMessage(context, enableCliShortcuts);
      }
    } finally {
      if (activeCycle === currentCycle) {
        activeCycle = undefined;
      }
      if (didBeforeRun) {
        await afterRun?.();
      }
      // In `finally`, so a startup that failed still counts as past startup —
      // see {@link WatchCycleDriver.hasSettledCycle}. The caller keeps the
      // rejection; what must not happen is a rerun key gated on a cycle that
      // will never come back.
      for (const executor of executors) {
        settled.add(executor);
      }
    }
  };

  return {
    runCycle(executor, options = {}) {
      const resolved = {
        ...options,
        updateSnapshot: options.updateSnapshot ?? sessionUpdateSnapshot,
      };
      // Fold into this executor's queued cycle that has not begun rather than
      // appending a second one. Union, never latest-wins: the folded cycle must
      // still cover every file the burst asked for.
      const queued = pending.get(executor);
      if (
        queued?.isOpen &&
        queued.cancelGeneration === cancelGeneration &&
        canFold(queued.options, resolved)
      ) {
        const { fileFilters } = queued.options;
        if (fileFilters && resolved.fileFilters) {
          queued.options.fileFilters = [
            ...new Set([...fileFilters, ...resolved.fileFilters]),
          ];
        }
        // Absent on both sides (`canFold` requires they agree): no list to union.
        return queued.cycle;
      }

      const entry: PendingCycle = {
        options: resolved,
        cycle: undefined as never,
        isOpen: true,
        cancelGeneration,
      };
      entry.cycle = tail.then(() => {
        // Closed before the run, not after: from here the options are frozen,
        // so a trigger arriving mid-cycle queues its own cycle instead of
        // folding into one that has already read its scope.
        entry.isOpen = false;
        return executeCycle([executor], entry);
      });
      if (!pending.has(executor)) firstCycle(executor).resolve(entry.cycle);
      pending.set(executor, entry);
      // The caller still observes the rejection; the chain must not hand it to
      // the next trigger, which would wedge the session.
      tail = entry.cycle.catch(() => {});
      return entry.cycle;
    },
    runExecutorsCycle(executors, options = {}) {
      const resolved = {
        ...options,
        updateSnapshot: options.updateSnapshot ?? sessionUpdateSnapshot,
      };
      const entry: PendingCycle = {
        options: resolved,
        cycle: undefined as never,
        isOpen: false,
        cancelGeneration,
      };
      entry.cycle = tail.then(() => executeCycle(executors, entry));
      tail = entry.cycle.catch(() => {});
      return entry.cycle;
    },
    async cancelActiveRuns() {
      cancelGeneration += 1;
      const drainTarget = tail;
      const running = activeCycle;
      if (running) {
        running.cancelled = true;
        running.abortController.abort();
      }
      await drainTarget;
    },
    runSerialized<T>(fn: () => Promise<T>): Promise<T> {
      const next = tail.then(() => fn());
      tail = next.catch(() => {});
      return next;
    },
    markSettled(executors) {
      for (const executor of executors) {
        settled.add(executor);
      }
    },
    firstCycle: (executor) => firstCycle(executor).promise,
    hasSettledCycle: (executors) =>
      executors.every((executor) => settled.has(executor)),
  };
}

/**
 * One watch-mode execution target (node, browser, or any future runtime).
 * Shortcut handlers drive targets uniformly in order without branching on
 * runtime type.
 */
export interface WatchTarget {
  /** Schedule or execute a cycle over the given scope/policy. */
  rerun: (options?: WatchCycleOptions) => Promise<void>;
  /** Select this target's test entries matching `filters` (all when omitted). */
  globTestEntries: (filters?: string[]) => Promise<string[]>;
  /** Persist this target's resolved file selection for later invalidation cycles. */
  setFileFilters?: (fileFilters: string[] | undefined) => void;
}

/**
 * Build the watch-mode shortcut handlers — one runtime-agnostic implementation
 * across every watch shape (node-only, browser-only, and mixed).
 *
 * Returns the handler bag rather than installing it, so the caller keeps
 * `setupCliShortcuts` — the single stdin owner — as its own injection point.
 */
export function createWatchShortcutHandlers(
  context: Rstest,
  targets: readonly WatchTarget[],
  close: () => Promise<void>,
  /**
   * Whether every executor of this run is past its first cycle. Shortcuts are
   * installed before that (the ready banner must never appear without a stdin
   * owner), so until it lands a rerun key would reach a node side whose dev
   * server is still coming up — starting a second full startup run — or a
   * browser side whose watch session does not exist yet, which drops the
   * keystroke in silence. One gate covers every key, the prompt-opening `t`/`p`
   * included.
   */
  isArmed: () => boolean = () => true,
): Parameters<typeof setupCliShortcuts>[0] {
  const { snapshotManager } = context;
  let updateSnapshotHolds = 0;
  let updateSnapshotBeforeHold: SnapshotUpdateState;

  const canRerun = (): boolean => {
    if (isArmed()) {
      return true;
    }
    logger.log(
      color.yellow('\nInitial run in progress, try again once it lands.'),
    );
    return false;
  };

  const whenArmed = <A extends unknown[]>(
    handler: (...args: A) => Promise<void>,
  ): ((...args: A) => Promise<void>) => {
    return async (...args: A) => {
      if (!canRerun()) {
        return;
      }
      await handler(...args);
    };
  };

  // Multi-project configs give each project its own `normalizedConfig` object,
  // and both the node pool and browser host project runtime config per project.
  const setTestNamePattern = (pattern: string | undefined): void => {
    context.normalizedConfig.testNamePattern = pattern;
    for (const project of context.projects) {
      project.normalizedConfig.testNamePattern = pattern;
    }
  };

  const fanOut = async (options?: WatchCycleOptions): Promise<void> => {
    for (const target of targets) {
      await target.rerun(options);
    }
  };

  const runFilteredTargets = async (
    filters: string[] | undefined,
    { persist }: { persist: boolean },
  ): Promise<void> => {
    const entriesPerTarget = await Promise.all(
      targets.map((target) => target.globTestEntries(filters)),
    );
    if (persist) {
      targets.forEach((target, index) => {
        target.setFileFilters?.(filters ? entriesPerTarget[index] : undefined);
      });
    }

    if (entriesPerTarget.every((entries) => entries.length === 0)) {
      logger.log(
        filters
          ? color.yellow(
              `\nNo matching test files to run with current file filters: ${filters.join(',')}\n`,
            )
          : color.yellow('\nNo matching test files to run.\n'),
      );
      return;
    }

    for (const [index, target] of targets.entries()) {
      const entries = entriesPerTarget[index]!;
      if (entries.length > 0) {
        await target.rerun(filters ? { fileFilters: entries } : undefined);
      }
    }
  };

  return {
    closeServer: close,
    canRerun,
    runAll: whenArmed(async () => {
      clearScreen();
      setTestNamePattern(undefined);
      context.fileFilters = undefined;
      for (const target of targets) {
        target.setFileFilters?.(undefined);
        await target.rerun({ mode: 'all', trigger: 'run-all' });
      }
    }),
    runWithTestNamePattern: whenArmed(async (pattern: string | undefined) => {
      clearScreen();
      setTestNamePattern(pattern);

      if (pattern) {
        logger.log(
          `\n${color.dim('Applied testNamePattern:')} ${color.bold(pattern)}\n`,
        );
      } else {
        logger.log(`\n${color.dim('Cleared testNamePattern filter')}\n`);
      }

      if (context.fileFilters !== undefined) {
        await runFilteredTargets(context.fileFilters, { persist: false });
        return;
      }

      await fanOut();
    }),
    runWithFileFilters: whenArmed(async (filters: string[] | undefined) => {
      clearScreen();
      if (filters && filters.length > 0) {
        logger.log(
          `\n${color.dim('Applied file filters:')} ${color.bold(filters.join(', '))}\n`,
        );
      } else {
        logger.log(`\n${color.dim('Cleared file filters')}\n`);
      }

      context.fileFilters = filters;
      await runFilteredTargets(filters, { persist: true });
    }),
    runFailedTests: whenArmed(async () => {
      const failedTests = collectFailedTestPaths(context);

      if (!failedTests.length) {
        logger.log(
          color.yellow('\nNo failed tests were found that needed to be rerun.'),
        );
        return;
      }

      clearScreen();
      await fanOut({
        fileFilters: failedTests,
        mode: 'all',
        trigger: 'run-failed',
      });
    }),
    updateSnapshot: whenArmed(async () => {
      if (!snapshotManager.summary.unmatched) {
        logger.log(
          color.yellow('\nNo snapshots were found that needed to be updated.'),
        );
        return;
      }
      const unmatchedTests = collectUnmatchedSnapshotTestPaths(context);

      clearScreen();

      // The live flip is for the browser host alone, which re-reads the flag for
      // every page it loads; the node side takes it as a cycle option instead, so
      // it reaches only the files this trigger chose. It must span both cycles
      // and survive either throwing.
      //
      // Counted, because this handler is re-entrant: the stdin owner dispatches
      // fire-and-forget, so a second `u` pressed while the first still awaits
      // its cycles would save the flag the first one already flipped and restore
      // `'all'` over it — leaving every later cycle rewriting snapshots.
      if (updateSnapshotHolds++ === 0) {
        updateSnapshotBeforeHold = snapshotManager.options.updateSnapshot;
        snapshotManager.options.updateSnapshot = 'all';
      }
      try {
        await fanOut({
          fileFilters: unmatchedTests,
          trigger: 'update-snapshot',
          updateSnapshot: 'all',
        });
      } finally {
        if (--updateSnapshotHolds === 0) {
          snapshotManager.options.updateSnapshot = updateSnapshotBeforeHold;
        }
      }
    }),
  };
}

/**
 * The single idempotent teardown for a watch session, shared by the `q`
 * shortcut, the fatal-signal handler, and the config-change restart hook — so
 * none of them can drop an executor the others close.
 */
export interface WatchTeardown {
  close(): Promise<void>;
  /**
   * Record a startup phase that runs before any executor can be closed
   * meaningfully — today the browser globalSetup stage. A close arriving while
   * one is in flight (a config-change restart, Ctrl+C) settles it first, so the
   * teardown that follows sees the state the phase produced instead of racing
   * it: a setup whose teardown callback is still being registered would
   * otherwise never be drained, and the replacement session would start on top
   * of it.
   */
  track<T>(pending: Promise<T>): Promise<T>;
  /**
   * Whether a close has been requested. A tracked phase must check this before
   * starting the next one — the close it lost the race to has already run.
   */
  isClosing(): boolean;
  /**
   * Release a process-level owner once teardown has settled, never before: the
   * stdin owner keeps the loop alive, while fatal-signal handlers must remain
   * answerable during cleanup without leaking into the next session.
   */
  addCleanup(cleanup: () => void): void;
}

export function createWatchTeardown({
  context,
  executors,
  traceController,
  getTraceRun,
}: {
  context: Rstest;
  /** Closed in order; the browser side goes first, as it always has. */
  executors: TestExecutor[];
  traceController: TraceController;
  getTraceRun: () => TraceRun;
}): WatchTeardown {
  let closePromise: Promise<void> | undefined;
  let closeRequested = false;
  let pending: Promise<unknown> | undefined;
  const cleanups: Array<() => void> = [];

  // Each step is isolated and the trace steps run in `finally`, so one
  // executor's close cannot leave the executors behind it — or the trace files —
  // untouched. Teardown is the last thing that runs; a step that throws is
  // reported, never allowed to cancel the rest.
  const step = async (label: string, fn: () => Promise<unknown>) => {
    try {
      await runLifecycleStep(label, fn);
    } catch (error) {
      logger.log(color.red(`Error during cleanup: ${error}`));
    }
  };

  const close = async (): Promise<void> => {
    try {
      await step('executor interrupt', () =>
        Promise.all(executors.map((executor) => executor.interrupt?.())),
      );
      // The phase's own rejection is the caller's to report; here it only has
      // to be settled.
      await pending?.catch(() => undefined);
      for (const executor of executors) {
        await step('executor cleanup', () => executor.close());
      }
      // The watch session owns the shared queue and drains it only after every
      // executor has closed.
      const teardownSucceeded = await runGlobalTeardown(context);
      if (!teardownSucceeded) {
        throw new Error(GLOBAL_TEARDOWN_ERROR);
      }
    } finally {
      try {
        await step('trace run finalize', () => getTraceRun().finalize());
        await step('trace controller cleanup', () => traceController.close());
      } finally {
        try {
          for (const cleanup of cleanups.splice(0)) {
            cleanup();
          }
        } finally {
          // API result capture must settle before onExit releases its listeners.
          context.exitCode.finishCycle();
          await exitReporters(context);
        }
      }
    }
  };

  return {
    close() {
      closeRequested = true;
      closePromise ??= close();
      return closePromise;
    },
    track(nextPending) {
      pending = nextPending;
      return nextPending;
    },
    isClosing: () => closeRequested,
    addCleanup(cleanup) {
      if (closePromise) {
        void closePromise.then(cleanup, cleanup);
      } else {
        cleanups.push(cleanup);
      }
    },
  };
}
