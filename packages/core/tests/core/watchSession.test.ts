import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, rs } from '@rstest/core';
import { createResultReporter } from '../../src/api/result';
import { isCliShortcutsEnabled } from '../../src/core/watch/cliShortcuts';
import { createRunnerEventSink } from '../../src/core/execution/runnerEventSink';
import { RunTimer } from '../../src/core/execution/runTimer';
import { Rstest } from '../../src/core/rstest';
import {
  createWatchCycleDriver,
  createWatchShortcutHandlers,
  createWatchTeardown,
} from '../../src/core/watch/watchSession';
import type {
  ExecutorCycleOutcome,
  ExecutorRunCycleOptions,
  TestExecutor,
} from '../../src/types';
import type { TraceController, TraceRun } from '../../src/utils';
import { emptyFileSummary } from '../reporter/helpers';

const rootPath = join(__dirname, 'fixtures/watch-session');

beforeAll(() => {
  rs.spyOn(console, 'log').mockImplementation(() => {});
});

afterAll(() => {
  rs.restoreAllMocks();
});

const emptyOutcome = (): ExecutorCycleOutcome => ({
  results: [],
  testResults: [],
  errors: [],
  testPaths: [],
  duration: { buildTime: 0, testTime: 0 },
});

const createContext = (): Rstest => {
  const context = new Rstest(
    {
      cwd: rootPath,
      command: 'watch',
      projects: [{ config: { root: rootPath, name: 'node-a' } }],
    },
    {},
  );
  // An embedded host owns the process lifecycle, so nothing here registers
  // fatal-signal handlers that would outlive the test worker.
  context.embedded = true;
  context.reporters = [];
  return context;
};

const createFakeExecutor = (
  name: string,
  onCycle?: (
    options: ExecutorRunCycleOptions,
  ) => void | ExecutorCycleOutcome | Promise<void | ExecutorCycleOutcome>,
): TestExecutor & { cycles: ExecutorRunCycleOptions[] } => {
  const cycles: ExecutorRunCycleOptions[] = [];
  return {
    name,
    projects: [],
    cycles,
    init: async () => {},
    close: async () => {},
    runCycle: async (options) => {
      await options.onSelected?.([]);
      cycles.push(options);
      return (await onCycle?.(options)) ?? emptyOutcome();
    },
  };
};

/**
 * An executor whose first cycle parks until released, so a test can put further
 * triggers on either side of the moment that cycle reads its scope — which is
 * what decides whether they fold into the queued cycle or queue behind it.
 */
const createGatedExecutor = (name: string) => {
  let release: () => void = () => {};
  const parked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const executor = createFakeExecutor(name, async () => {
    if (executor.cycles.length === 1) {
      await parked;
    }
  });
  const started = async (): Promise<void> => {
    for (let i = 0; i < 100 && executor.cycles.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  };
  return { executor, release: () => release(), started };
};

describe('isCliShortcutsEnabled', () => {
  it('disables shortcuts for an embedded watcher in a TTY host', () => {
    const context = createContext();
    const stdinIsTTY = process.stdin.isTTY;
    const ci = process.env.CI;
    Object.defineProperty(process.stdin, 'isTTY', {
      configurable: true,
      value: true,
    });
    delete process.env.CI;

    try {
      expect(isCliShortcutsEnabled(context)).toBe(false);
      context.embedded = false;
      expect(isCliShortcutsEnabled(context)).toBe(true);
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', {
        configurable: true,
        value: stdinIsTTY,
      });
      if (ci === undefined) {
        delete process.env.CI;
      } else {
        process.env.CI = ci;
      }
    }
  });
});

const createDriver = (
  context: Rstest,
  isSessionClosing: () => boolean = () => false,
) => {
  let activeTraceRun = { finalize: async () => {} } as TraceRun;
  const traceController = {
    beginRun: () => ({ finalize: async () => {} }) as TraceRun,
    close: async () => {},
  } as unknown as TraceController;

  return createWatchCycleDriver({
    timer: new RunTimer(),
    context,
    coverageProvider: null,
    traceController,
    getTraceRun: () => activeTraceRun,
    setTraceRun: (run) => {
      activeTraceRun = run;
    },
    enableCliShortcuts: false,
    isSessionClosing,
  });
};

describe('createWatchTeardown', () => {
  it('closes in lifecycle order', async () => {
    const events: string[] = [];
    const context = createContext();
    context.exitCode.onCycleEnd(() => events.push('finishCycle'));
    context.reporters = [
      {
        onExit: () => {
          events.push('onExit');
        },
      },
    ];
    context.globalTeardownCallbacks.push(async () => {
      events.push('globalTeardown');
      return true;
    });
    const executor = createFakeExecutor('browser');
    executor.interrupt = async () => {
      expect(teardown.isClosing()).toBe(true);
      events.push('interrupt');
    };
    executor.close = async () => {
      events.push('close');
    };
    const teardown = createWatchTeardown({
      context,
      executors: [executor],
      getTraceRun: () => ({ finalize: async () => {} }) as TraceRun,
    });

    await teardown.close();

    expect(events).toEqual([
      'interrupt',
      'close',
      'globalTeardown',
      'finishCycle',
      'onExit',
    ]);
  });

  it('defers a cleanup registered while close is in flight', async () => {
    const context = createContext();
    let releaseClose: () => void = () => {};
    let markCloseStarted: () => void = () => {};
    const closeStarted = new Promise<void>((resolve) => {
      markCloseStarted = resolve;
    });
    const closeBlocked = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    const executor = createFakeExecutor('node');
    executor.close = async () => {
      markCloseStarted();
      await closeBlocked;
    };
    const teardown = createWatchTeardown({
      context,
      executors: [executor],
      getTraceRun: () => ({ finalize: async () => {} }) as TraceRun,
    });

    const closing = teardown.close();
    await closeStarted;
    let cleanups = 0;
    teardown.addCleanup(() => {
      cleanups += 1;
    });

    expect(cleanups).toBe(0);
    releaseClose();
    await closing;
    expect(cleanups).toBe(1);
  });

  it('rejects every close call when global teardown fails', async () => {
    const context = createContext();
    context.globalTeardownCallbacks.push(async () => false);
    let finalized = 0;
    const teardown = createWatchTeardown({
      context,
      executors: [createFakeExecutor('node')],
      getTraceRun: () =>
        ({
          finalize: async () => {
            finalized += 1;
          },
        }) as TraceRun,
    });

    const firstClose = teardown.close();
    expect(teardown.close()).toBe(firstClose);
    await expect(firstClose).rejects.toThrow('Global teardown failed.');
    await expect(teardown.close()).rejects.toThrow('Global teardown failed.');
    expect(finalized).toBe(1);
  });
});

describe('createWatchCycleDriver', () => {
  it('clears the failed-test count even on a first cycle, so bail stays cycle-scoped', async () => {
    // The other half of the mixed-watch startup order: the browser's first
    // cycle must not inherit the node initial cycle's failures, or a `bail`
    // limit already reached drains every browser file as skipped before the
    // browser session has run a test.
    const context = createContext();
    const driver = createDriver(context);
    const node = createFakeExecutor('node', () => {
      context.stateManager.onTestFileResult({
        testId: '/fail.test.ts',
        name: '/fail.test.ts',
        fullName: '/fail.test.ts',
        status: 'failed',
        testPath: '/fail.test.ts',
        relativeTestPath: 'fail.test.ts',
        project: 'node-a',
        results: [],
        summary: emptyFileSummary,
      });
    });
    const seen: number[] = [];
    const browser = createFakeExecutor('browser', () => {
      seen.push(context.stateManager.getCountOfFailedTests());
    });

    await driver.runCycle(node, { mode: 'all' });
    expect(context.stateManager.getCountOfFailedTests()).toBe(1);

    await driver.runCycle(browser, { mode: 'all' });

    expect(seen).toEqual([0]);
  });

  it('does not let one executor’s first cycle clear another’s summary', async () => {
    // The mixed-watch startup order: the node initial cycle finalizes, then the
    // browser initial cycle runs. `u` reads the summary the node cycle left.
    const context = createContext();
    const driver = createDriver(context);
    const node = createFakeExecutor('node');
    const browser = createFakeExecutor('browser');

    await driver.runCycle(node, { mode: 'all' });
    context.snapshotManager.summary.unmatched = 2;
    await driver.runCycle(browser, { mode: 'all' });

    expect(context.snapshotManager.summary.unmatched).toBe(2);
  });

  it('opens a reporter run only for a cycle with something to report, and always as a pair', async () => {
    const context = createContext();
    const hooks: string[] = [];
    context.reporters = [
      {
        onTestRunStart: () => {
          hooks.push('start');
        },
        onTestFileStart: () => {
          hooks.push('file');
        },
        onTestRunEnd: () => {
          hooks.push('end');
        },
      },
    ];
    const driver = createDriver(context);
    // The route every per-file event takes on both transports; it is what
    // opens the run ahead of the first one.
    const sink = createRunnerEventSink(
      context,
      context.projects[0]!.normalizedConfig,
    );
    const executor = createFakeExecutor('node', async (options) => {
      const [file] = options.fileFilters ?? [];
      if (file === '/run.test.ts') {
        await sink.onTestFileStart({
          testId: file,
          testPath: file,
          project: 'node-a',
          tests: [],
        });
      }
      return file === '/gone.test.ts'
        ? { ...emptyOutcome(), deletedTestPaths: [file] }
        : undefined;
    });

    const cycles: Array<{
      why: string;
      options: Parameters<typeof driver.runCycle>[1];
      expected: string[];
    }> = [
      {
        why: 'a chosen scope reports even when empty',
        options: { mode: 'all' },
        expected: ['start', 'end'],
      },
      {
        why: 'a rebuild that reached no test is not a run',
        options: { mode: 'on-demand' },
        expected: [],
      },
      {
        why: 'a rebuild that runs a file opens the run before its events',
        options: { mode: 'on-demand', fileFilters: ['/run.test.ts'] },
        expected: ['start', 'file', 'end'],
      },
      {
        why: 'a rebuild that only retired a file still repaints the summary',
        options: { mode: 'on-demand', fileFilters: ['/gone.test.ts'] },
        expected: ['start', 'end'],
      },
    ];
    for (const { why, options, expected } of cycles) {
      hooks.length = 0;
      await driver.runCycle(executor, options);
      expect(hooks, why).toEqual(expected);
    }
  });

  it('folds a burst of invalidations into the queued cycle instead of appending', async () => {
    const context = createContext();
    const driver = createDriver(context);
    const { executor, release, started } = createGatedExecutor('browser');

    const inFlight = driver.runCycle(executor, {
      mode: 'on-demand',
      fileFilters: ['/a.test.ts'],
      trigger: 'invalidation',
    });
    await started();

    // Both land while the first cycle is running, so they share one queued
    // cycle rather than each running the same files over again.
    const burstA = driver.runCycle(executor, {
      mode: 'on-demand',
      fileFilters: ['/b.test.ts'],
      trigger: 'invalidation',
    });
    const burstB = driver.runCycle(executor, {
      mode: 'on-demand',
      fileFilters: ['/c.test.ts'],
      trigger: 'invalidation',
    });
    // A second signal for a file already in the queued scope adds nothing: it
    // is the same cycle that will run it, which is what lets the headed host
    // hand that cycle a per-file test-name pattern.
    const burstC = driver.runCycle(executor, {
      mode: 'on-demand',
      fileFilters: ['/b.test.ts'],
      trigger: 'invalidation',
    });
    expect(burstA).toBe(burstB);
    expect(burstA).toBe(burstC);

    release();
    await Promise.all([inFlight, burstA, burstB, burstC]);

    expect(executor.cycles).toHaveLength(2);
    // The union, not the last one in: neither trigger's file is dropped.
    expect(executor.cycles[1]!.fileFilters?.slice().sort()).toEqual([
      '/b.test.ts',
      '/c.test.ts',
    ]);
  });

  it('folds only same-kind triggers, and never one that carries no kind', async () => {
    const context = createContext();
    const driver = createDriver(context);
    const { executor, release, started } = createGatedExecutor('node');

    const inFlight = driver.runCycle(executor, { mode: 'all' });
    await started();

    // `a` then `f`: different requests that happen to share `mode: 'all'`.
    const runAll = driver.runCycle(executor, {
      mode: 'all',
      trigger: 'run-all',
    });
    const runFailed = driver.runCycle(executor, {
      mode: 'all',
      fileFilters: ['/failed.test.ts'],
      trigger: 'run-failed',
    });
    // Two `t` presses. Identical options, different patterns — the pattern lives
    // on `context` and is written there before dispatch, so folding by option
    // identity would run the merged cycle under the second press's pattern and
    // never answer the first press at all, after announcing that it would.
    const pattern = driver.runCycle(executor, {});
    const laterPattern = driver.runCycle(executor, {});

    expect(runFailed).not.toBe(runAll);
    expect(laterPattern).not.toBe(pattern);

    release();
    await Promise.all([inFlight, runAll, runFailed, pattern, laterPattern]);

    expect(executor.cycles).toHaveLength(5);
  });

  it('never folds an explicit trigger together with an invalidation', async () => {
    const context = createContext();
    const driver = createDriver(context);
    const { executor, release, started } = createGatedExecutor('node');

    const inFlight = driver.runCycle(executor, { mode: 'all' });
    await started();

    // A rebuild, then the `p` shortcut's scoped cycle, then another rebuild.
    const rebuild = driver.runCycle(executor, {
      mode: 'on-demand',
      trigger: 'invalidation',
    });
    const scoped = driver.runCycle(executor, { fileFilters: ['/a.test.ts'] });
    const laterRebuild = driver.runCycle(executor, {
      mode: 'on-demand',
      trigger: 'invalidation',
    });

    release();
    await Promise.all([inFlight, rebuild, scoped, laterRebuild]);

    // Each cycle runs exactly the scope its own trigger asked for. A merge
    // would either hand the shortcut's file list to a rebuild, or replace the
    // list the shortcut chose with the rebuild's cycle-time scope.
    expect(
      executor.cycles.map((cycle) => [cycle.mode, cycle.fileFilters]),
    ).toEqual([
      ['all', undefined],
      ['on-demand', undefined],
      ['all', ['/a.test.ts']],
      ['on-demand', undefined],
    ]);
  });

  it('keeps a snapshot update inside the files its own trigger chose', async () => {
    // The `u` shortcut asks for the flag on its own cycle and separately flips
    // the live one, which the browser host re-reads per page. Nothing it did not
    // ask for may run under that flag on either side of the flip: rewriting
    // every snapshot file a rebuild happened to touch destroys data the user
    // never offered up.
    const context = createContext();
    const driver = createDriver(context);
    const { executor, release, started } = createGatedExecutor('node');
    const originalUpdateSnapshot =
      context.snapshotManager.options.updateSnapshot;

    const inFlight = driver.runCycle(executor, { mode: 'all' });
    await started();

    // A save lands while the first cycle runs, queueing a rebuild cycle...
    const before = driver.runCycle(executor, {
      mode: 'on-demand',
      trigger: 'invalidation',
    });
    // ...then the user presses `u`, which opens the flipped window...
    context.snapshotManager.options.updateSnapshot = 'all';
    const update = driver.runCycle(executor, {
      fileFilters: ['/snap.test.ts'],
      trigger: 'update-snapshot',
      updateSnapshot: 'all',
    });
    // ...and another save lands inside it. Queue position is the whole point:
    // reading the live flag at either end would hand this cycle `'all'`.
    const inside = driver.runCycle(executor, {
      mode: 'on-demand',
      trigger: 'invalidation',
    });

    release();
    try {
      await Promise.all([inFlight, before, update, inside]);
    } finally {
      context.snapshotManager.options.updateSnapshot = originalUpdateSnapshot;
    }

    expect(executor.cycles).toHaveLength(4);
    // Only the `u` cycle carries the flag, and only over the files it chose.
    expect(
      executor.cycles.map((cycle) => [cycle.updateSnapshot, cycle.fileFilters]),
    ).toEqual([
      [originalUpdateSnapshot, undefined],
      [originalUpdateSnapshot, undefined],
      ['all', ['/snap.test.ts']],
      [originalUpdateSnapshot, undefined],
    ]);
  });

  it('keeps an earlier cycle from closing a later one’s fold window', async () => {
    // Both are queued before either reaches the head, so `pending` holds the
    // second while the first dequeues. Deleting by executor rather than by entry
    // drops the second's window on the first's way past, and the burst the
    // window exists for appends instead of folding.
    const context = createContext();
    const driver = createDriver(context);
    const { executor, release, started } = createGatedExecutor('node');

    const first = driver.runCycle(executor, { mode: 'all' });
    const second = driver.runCycle(executor, {
      mode: 'on-demand',
      fileFilters: ['/a.test.ts'],
      trigger: 'invalidation',
    });
    await started();

    const folded = driver.runCycle(executor, {
      mode: 'on-demand',
      fileFilters: ['/b.test.ts'],
      trigger: 'invalidation',
    });
    expect(folded).toBe(second);

    release();
    await Promise.all([first, second, folded]);

    expect(executor.cycles).toHaveLength(2);
    expect(executor.cycles[1]!.fileFilters).toEqual([
      '/a.test.ts',
      '/b.test.ts',
    ]);
  });

  it('queues rather than folds once the cycle has read its scope', async () => {
    const context = createContext();
    const driver = createDriver(context);
    const { executor, release, started } = createGatedExecutor('node');

    const inFlight = driver.runCycle(executor, {
      mode: 'on-demand',
      fileFilters: ['/a.test.ts'],
      trigger: 'invalidation',
    });
    await started();

    // The running cycle has already read its scope, so this signal cannot fold
    // into it — it has to run on its own.
    const next = driver.runCycle(executor, {
      mode: 'on-demand',
      fileFilters: ['/b.test.ts'],
      trigger: 'invalidation',
    });
    expect(next).not.toBe(inFlight);

    release();
    await Promise.all([inFlight, next]);

    expect(executor.cycles.map((cycle) => cycle.fileFilters)).toEqual([
      ['/a.test.ts'],
      ['/b.test.ts'],
    ]);
  });

  it('drops a queued cycle when teardown finishes before it starts', async () => {
    const context = createContext();
    let runStarts = 0;
    context.reporters.push({
      onTestRunStart() {
        runStarts++;
      },
    });
    const { executor, release, started } = createGatedExecutor('node');
    const teardown = createWatchTeardown({
      context,
      executors: [executor],
      getTraceRun: () => ({ finalize: async () => {} }) as TraceRun,
    });
    const driver = createDriver(context, teardown.isClosing);

    const inFlight = driver.runCycle(executor, { mode: 'all' });
    await started();
    const queued = driver.runCycle(executor, { mode: 'all' });

    await teardown.close();
    release();
    await Promise.all([inFlight, queued]);

    expect(executor.cycles).toHaveLength(1);
    expect(runStarts).toBe(1);
  });

  it('delivers a rejected rerun as an error result and keeps the queue live', async () => {
    const context = createContext();
    const onResult = rs.fn();
    context.reporters.push(
      createResultReporter(context, { onResult }).reporter,
    );
    const driver = createDriver(context);
    const executor = createFakeExecutor('node', (options) => {
      if (options.mode === 'on-demand') {
        throw new Error('cycle blew up');
      }
    });

    await driver.runCycle(executor, { mode: 'all' });
    await driver.runCycle(executor, { mode: 'on-demand' });
    expect(onResult).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        status: 'error',
        unhandledErrors: [
          expect.objectContaining({ message: 'cycle blew up' }),
        ],
      }),
    );

    // The next trigger still runs.
    await driver.runCycle(executor, { mode: 'all' });
    expect(executor.cycles).toHaveLength(3);
    expect(onResult).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ status: 'passed' }),
    );
  });

  it('reports the session snapshot and identifies the files rerun this cycle', async () => {
    const context = createContext();
    const onResult = rs.fn();
    context.reporters.push(
      createResultReporter(context, { onResult }).reporter,
    );
    const driver = createDriver(context);
    const cycleResults = [
      {
        testId: '/failed.test.ts',
        name: '/failed.test.ts',
        fullName: '/failed.test.ts',
        status: 'failed' as const,
        testPath: '/failed.test.ts',
        relativeTestPath: 'failed.test.ts',
        project: 'node-a',
        results: [],
        summary: emptyFileSummary,
      },
      {
        testId: '/passed.test.ts',
        name: '/passed.test.ts',
        fullName: '/passed.test.ts',
        status: 'passed' as const,
        testPath: '/passed.test.ts',
        relativeTestPath: 'passed.test.ts',
        project: 'node-a',
        results: [],
        summary: emptyFileSummary,
      },
    ];
    let cycle = 0;
    const executor = createFakeExecutor('node', () => {
      const result = cycleResults[cycle++]!;
      return {
        ...emptyOutcome(),
        results: [result],
        testPaths: [result.testPath],
      };
    });

    await driver.runCycle(executor, { mode: 'all' });
    await driver.runCycle(executor, { mode: 'on-demand' });

    expect(onResult).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        status: 'failed',
        results: cycleResults,
        summary: expect.objectContaining({ files: { total: 2, failed: 1 } }),
        rerunTestPaths: ['/passed.test.ts'],
      }),
    );
  });

  it('arms a shortcut only once every executor it reaches has settled', async () => {
    // Mixed watch starts the node side first, so its cycle finalizes while the
    // browser host is still booting the runtime its rerun requests need. A
    // single driver-wide flag reads as armed there, and the `a`/`f`/`u` fanout
    // then reruns the node side and drops the browser half in silence.
    const context = createContext();
    const driver = createDriver(context);
    const node = createFakeExecutor('node');
    const browser = createFakeExecutor('browser');

    await driver.runCycle(node, { mode: 'all' });

    expect(driver.hasSettledCycle([node])).toBe(true);
    expect(driver.hasSettledCycle([node, browser])).toBe(false);

    await driver.runCycle(browser, { mode: 'all' });

    expect(driver.hasSettledCycle([node, browser])).toBe(true);
  });

  it('records settlement while propagating a first-cycle rejection', async () => {
    // The startup caller owns closing the session after this rejection.
    const context = createContext();
    const driver = createDriver(context);
    const node = createFakeExecutor('node');
    const launchError = new Error('browser launch failed');
    const browser = createFakeExecutor('browser', () => {
      throw launchError;
    });

    await driver.runCycle(node, { mode: 'all' });
    await expect(driver.runCycle(browser, { mode: 'all' })).rejects.toBe(
      launchError,
    );

    expect(driver.hasSettledCycle([node, browser])).toBe(true);
  });
});

describe('createWatchShortcutHandlers arming', () => {
  const targetsOf = (cycles: string[]) => [
    {
      rerun: async () => {
        cycles.push('node');
      },
      globTestEntries: async () => ['/a.test.ts'],
      setFileFilters: () => {},
    },
    {
      rerun: async () => {
        cycles.push('browser');
      },
      globTestEntries: async () => ['/b.test.ts'],
    },
  ];

  it('drops rerun keys until a cycle has finalized, then honors them', async () => {
    // Shortcuts install before the first cycle so the ready banner always has a
    // stdin owner. An `a` in that window would start the node dev server through
    // its own cycle and leave the first compile to enqueue a second startup run,
    // while the browser side has no watch session to answer at all.
    const cycles: string[] = [];
    let armed = false;
    const handlers = createWatchShortcutHandlers(
      createContext(),
      targetsOf(cycles),
      async () => {},
      () => armed,
    );

    await handlers.runAll!();
    expect(cycles).toEqual([]);

    armed = true;
    await handlers.runAll!();
    expect(cycles).toEqual(['node', 'browser']);
  });

  it('restores the live snapshot flag after a `u` burst, not over it', async () => {
    // The flip is for the browser host, which re-reads the flag per page load, so
    // it has to outlive the calls that queue the cycles. The stdin owner
    // dispatches fire-and-forget, so a second `u` arrives while the first still
    // awaits — and a second save/restore would capture the `'all'` the first one
    // wrote and restore that, leaving every later cycle rewriting snapshots.
    const context = createContext();
    context.snapshotManager.summary.unmatched = 1;
    const original = context.snapshotManager.options.updateSnapshot;
    const seen: (string | undefined)[] = [];
    let release: () => void = () => {};
    const parked = new Promise<void>((resolve) => {
      release = resolve;
    });

    const handlers = createWatchShortcutHandlers(
      context,
      [
        {
          rerun: async () => {
            seen.push(context.snapshotManager.options.updateSnapshot);
            await parked;
          },
          globTestEntries: async () => [],
          setFileFilters: () => {},
        },
      ],
      async () => {},
    );

    const first = handlers.updateSnapshot!();
    const second = handlers.updateSnapshot!();
    release();
    await Promise.all([first, second]);

    expect(seen).toEqual(['all', 'all']);
    expect(context.snapshotManager.options.updateSnapshot).toBe(original);
  });

  it('scopes mixed `p`, `t`, and `a` shortcuts to matching targets and syncs per-project testNamePattern', async () => {
    const context = new Rstest(
      {
        cwd: rootPath,
        command: 'watch',
        projects: [
          { config: { root: rootPath, name: 'node' } },
          {
            config: {
              root: rootPath,
              name: 'browser',
              browser: { enabled: true, provider: 'playwright' },
            },
          },
        ],
      },
      {},
    );
    context.embedded = true;
    context.reporters = [];

    const cycles: string[] = [];
    let nodeFileFilters: string[] | undefined;
    const handlers = createWatchShortcutHandlers(
      context,
      [
        {
          rerun: async (opts) => {
            cycles.push(`node:${opts?.fileFilters?.join(',') ?? 'all'}`);
          },
          globTestEntries: async (filters) =>
            !filters?.length || filters.some((f) => f.includes('node'))
              ? ['/node.test.ts']
              : [],
          setFileFilters: (filters) => {
            nodeFileFilters = filters;
          },
        },
        {
          rerun: async (opts) => {
            cycles.push(`browser:${opts?.fileFilters?.join(',') ?? 'all'}`);
          },
          globTestEntries: async (filters) =>
            !filters?.length || filters.some((f) => f.includes('browser'))
              ? ['/browser.test.ts']
              : [],
        },
      ],
      async () => {},
    );

    await handlers.runWithFileFilters(['browser']);
    expect(context.fileFilters).toEqual(['browser']);
    expect(nodeFileFilters).toEqual([]);
    expect(cycles).toEqual(['browser:/browser.test.ts']);

    cycles.length = 0;
    await handlers.runWithTestNamePattern('alpha');
    expect(
      context.projects.map((p) => p.normalizedConfig.testNamePattern),
    ).toEqual(['alpha', 'alpha']);
    expect(cycles).toEqual(['browser:/browser.test.ts']);

    cycles.length = 0;
    await handlers.runAll();
    expect(context.fileFilters).toBeUndefined();
    expect(
      context.projects.map((p) => p.normalizedConfig.testNamePattern),
    ).toEqual([undefined, undefined]);
    expect(nodeFileFilters).toBeUndefined();
    expect(cycles).toEqual(['node:all', 'browser:all']);
  });

  it('leaves the quit handler reachable before the first cycle', async () => {
    let closed = 0;
    const handlers = createWatchShortcutHandlers(
      createContext(),
      targetsOf([]),
      async () => {
        closed += 1;
      },
      () => false,
    );

    await handlers.closeServer!();

    expect(closed).toBe(1);
  });
});

describe('programmatic watch cycle controls', () => {
  it('cancels an active cycle via AbortSignal, drops earlier-queued cycles, and runs follow-up reruns', async () => {
    const context = createContext();
    const reporterEvents: string[] = [];
    context.reporters = [
      {
        onTestRunStart() {
          reporterEvents.push('start');
        },
        onTestRunEnd(payload) {
          reporterEvents.push(
            `end:${payload.status}${payload.cancelled ? ':cancelled' : ''}`,
          );
        },
      },
    ];
    const driver = createDriver(context);

    let abortCalls = 0;
    let firstCycleStartedResolve!: () => void;
    const firstCycleStarted = new Promise<void>((resolve) => {
      firstCycleStartedResolve = resolve;
    });
    let afterRunCalls = 0;

    const executor: TestExecutor = {
      name: 'node',
      projects: [],
      init: async () => {},
      close: async () => {},
      runCycle: async (options) => {
        await options.onSelected?.([
          { testPath: '/slow.test.ts', project: 'node-a' },
        ]);
        if (options.buildId === 1) {
          firstCycleStartedResolve();
          await new Promise<void>((resolve) => {
            options.signal?.addEventListener(
              'abort',
              () => {
                abortCalls += 1;
                resolve();
              },
              { once: true },
            );
          });
          return emptyOutcome();
        }
        return {
          ...emptyOutcome(),
          testPaths: ['/fast.test.ts'],
        };
      },
    };

    const settledInfos: Array<{
      reportersStarted: boolean;
      cancelled: boolean;
      closed: boolean;
    }> = [];

    const first = driver.runExecutorsCycle([executor], {
      mode: 'all',
      afterRun: () => {
        afterRunCalls += 1;
      },
      onCycleSettled: (info) => settledInfos.push(info),
    });
    const queuedDropped = driver.runExecutorsCycle([executor], {
      mode: 'all',
      onCycleSettled: (info) => settledInfos.push(info),
    });

    await firstCycleStarted;
    await driver.cancelActiveRuns();
    await Promise.all([first, queuedDropped]);

    expect(abortCalls).toBe(1);
    expect(afterRunCalls).toBe(1);
    expect(reporterEvents).toEqual(['start', 'end:passed:cancelled']);
    expect(settledInfos).toEqual([
      { reportersStarted: true, cancelled: true, closed: false },
      { reportersStarted: false, cancelled: true, closed: false },
    ]);

    // Session remains healthy for subsequent reruns.
    await driver.runExecutorsCycle([executor], {
      mode: 'all',
      onCycleSettled: (info) => settledInfos.push(info),
    });
    expect(reporterEvents).toEqual([
      'start',
      'end:passed:cancelled',
      'start',
      'end:passed',
    ]);
  });

  it('filters cancelled cycle rerunTestPaths to files that actually started or completed', async () => {
    const context = createContext();
    const capturedRerunPaths: string[][] = [];
    context.reporters.push(
      createResultReporter(context, {
        onResult(result) {
          capturedRerunPaths.push(result.rerunTestPaths);
        },
      }).reporter,
    );
    const driver = createDriver(context);
    const sink = createRunnerEventSink(
      context,
      context.projects[0]!.normalizedConfig,
    );

    let releaseFirstCycleStart!: () => void;
    const firstCycleStarted = new Promise<void>((resolve) => {
      releaseFirstCycleStart = resolve;
    });

    const executor: TestExecutor = {
      name: 'node',
      projects: [],
      init: async () => {},
      close: async () => {},
      runCycle: async (options) => {
        await options.onSelected?.([
          { testPath: '/started.test.ts', project: 'node-a' },
          { testPath: '/queued.test.ts', project: 'node-a' },
        ]);
        await sink.onTestFileStart({
          testId: 'file:/started.test.ts',
          testPath: '/started.test.ts',
          project: 'node-a',
          tests: [],
        });
        releaseFirstCycleStart();
        await new Promise<void>((resolve) => {
          options.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
        return {
          ...emptyOutcome(),
          testPaths: ['/started.test.ts', '/queued.test.ts'],
        };
      },
    };

    const pending = driver.runExecutorsCycle([executor], { mode: 'all' });
    await firstCycleStarted;
    await driver.cancelActiveRuns();
    await pending;

    expect(capturedRerunPaths).toEqual([['/started.test.ts']]);
  });
});
