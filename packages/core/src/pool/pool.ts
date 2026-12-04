import type { RawTestFileResult } from '../types';
import { PoolRunner, WorkerOomKillError } from './poolRunner';
import type {
  CollectTaskResult,
  TestEnvironmentModuleFallback,
} from './protocol';
import { createWorkerCompileCache } from './compileCache';
import type { PoolOptions, PoolTask, PoolWorkerKind } from './types';
import { createPoolWorker } from './workers';
import { toError } from '../utils/helper';

/** Attempts per file when fork workers are killed by SIGKILL; the last runs alone. */
export const MAX_OOM_ATTEMPTS = 3;

type SlotWaiter = {
  task: PoolTask;
  retry: boolean;
  exclusive: boolean;
  resolve: (runner: PoolRunner) => void;
  reject: (error: Error) => void;
};

export class PoolCycleCancelledError extends Error {
  constructor() {
    super('[rstest-pool]: cycle cancelled');
    this.name = 'PoolCycleCancelledError';
  }
}

/**
 * Deliberately minimal scheduler — matches the prior tinypool behavior:
 *   - one task per worker at a time (concurrentTasksPerWorker=1)
 *   - parallel dispatch up to maxWorkers, slot-waiter blocks excess callers
 *   - isolate=true: fresh runner per task, stopped in the background
 *   - isolate=false: idle runners reused, with environment affinity
 */
export class Pool {
  private readonly options: PoolOptions;
  private minWorkers: number;
  private prewarmed?: PoolRunner;
  private readonly compileCache?: ReturnType<typeof createWorkerCompileCache>;
  private readonly idleRunners: PoolRunner[] = [];
  private readonly activeRunners = new Set<PoolRunner>();
  /**
   * Runners that have left `activeRunners` but whose child process has not
   * fully exited yet. They still occupy a slot for capacity accounting (so
   * `isolate: true` cannot transiently exceed `maxWorkers`) and `close()`
   * waits for their stop promises to settle.
   */
  private readonly stoppingRunners = new Set<PoolRunner>();
  private readonly stoppingPromises = new Set<Promise<void>>();
  private readonly workerErrors: Error[] = [];
  private readonly slotWaiters: SlotWaiter[] = [];
  private ceiling: number;
  private epoch = 0;
  // A kill halves the ceiling only if its runner was claimed in the current
  // epoch; reused runners carry the epoch of their latest claim.
  private readonly claimEpochs = new WeakMap<PoolRunner, number>();
  private successes = 0;
  private exclusiveRunner: PoolRunner | undefined;
  /**
   * Set of currently-assigned worker ids. Mirrors Jest's `JEST_WORKER_ID`
   * and rstest 0.9.x's tinypool-backed semantics: ids are bounded by
   * `[1, maxWorkers]` and reused after the previous worker fully exits, so
   * consumers can use `RSTEST_WORKER_ID` to partition finite resources
   * (e.g. database names). See rstest#1273 for the regression that
   * motivated restoring this.
   */
  private readonly slotInUse = new Set<number>();
  private readonly reportedEnvironmentFallbacks = new Set<string>();
  private isClosing = false;
  private isClosed = false;
  private closePromise: Promise<void> | undefined;

  get compileCacheDir(): string | undefined {
    return this.compileCache?.directory;
  }

  get closing(): boolean {
    return this.isClosing;
  }

  constructor(options: PoolOptions) {
    this.options = options;
    this.minWorkers = Math.max(options.minWorkers, 0);
    this.ceiling = options.maxWorkers;
    if (options.isolate && options.prewarm) {
      this.compileCache = createWorkerCompileCache(options.prewarm);
      if (this.compileCache) {
        // Isolated runners never enter the idle reuse queue. Their first task
        // supplies the project environment, so no affinity keys are needed.
        this.prewarmed = this.createRunner(options.prewarm, '', '');
        // Dispatch observes the same start promise, including startup failures.
        void this.prewarmed.start('prime').catch(() => undefined);
      }
    }
    if (options.rss) {
      options.rss.getPoolState = () => ({
        queued: this.slotWaiters.length,
        prewarmed: this.prewarmed ? 1 : 0,
        // A claimed slot can still be starting or loading assets.
        assigned: this.activeRunners.size,
        idle: this.idleRunners.length,
        stopping: this.stoppingRunners.size,
        ceiling: this.ceiling,
      });
      options.rss.record('pool:create');
    }
  }

  private readonly handleTestEnvironmentFallback = (
    fallback: TestEnvironmentModuleFallback,
  ): void => {
    const key = `${fallback.bundlePath}\0${fallback.resolvedPath}`;
    if (this.reportedEnvironmentFallbacks.has(key)) {
      return;
    }
    this.reportedEnvironmentFallbacks.add(key);
    this.options.onTestEnvironmentFallback?.(fallback);
  };

  async runTest(task: PoolTask): Promise<RawTestFileResult> {
    return this.dispatch(task, 'run') as Promise<RawTestFileResult>;
  }

  async cleanupWorkerFixtures(): Promise<Error[]> {
    if (this.options.isolate) {
      return [];
    }

    // A reusable runner can already be stopping when the idle floor sheds an
    // environment-mismatched worker. Its stop path owns worker fixture
    // cleanup, so drain those promises before finalizing the run and preserve
    // any errors they reported.
    const errors = await this.drainWorkerStopErrors();
    const idleErrors = await Promise.all(
      this.idleRunners.map(async (runner) => {
        try {
          await runner.cleanupWorkerFixtures();
          return undefined;
        } catch (error) {
          return toError(error);
        }
      }),
    );
    errors.push(
      ...idleErrors.filter((error): error is Error => error !== undefined),
    );
    return errors;
  }

  async drainWorkerStopErrors(): Promise<Error[]> {
    await Promise.all([...this.stoppingPromises]);
    return this.workerErrors.splice(0);
  }

  async drainStoppingRunners(): Promise<void> {
    await Promise.all([...this.stoppingPromises]);
  }

  async collectTests(task: PoolTask): Promise<CollectTaskResult> {
    return this.dispatch(task, 'collect') as Promise<CollectTaskResult>;
  }

  private async dispatch(
    task: PoolTask,
    op: 'run' | 'collect',
  ): Promise<RawTestFileResult | CollectTaskResult> {
    if (this.isClosing || this.isClosed) {
      throw new Error('[rstest-pool]: pool is closed');
    }
    const { signal } = task;
    if (signal?.aborted) {
      throw new PoolCycleCancelledError();
    }

    let activeRunner: PoolRunner | undefined;
    let activeWaiterReject: ((error: Error) => void) | undefined;
    const onAbort = (): void => {
      if (activeWaiterReject) {
        const reject = activeWaiterReject;
        activeWaiterReject = undefined;
        const idx = this.slotWaiters.findIndex((w) => w.reject === reject);
        if (idx !== -1) {
          this.slotWaiters.splice(idx, 1);
        }
        reject(new PoolCycleCancelledError());
      }
      if (activeRunner) {
        void activeRunner.stop({ force: true }).catch(() => undefined);
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const acquire = (attempt: number): Promise<PoolRunner> =>
      this.acquireRunner(task, attempt, {
        onEnqueue: (reject) => {
          activeWaiterReject = reject;
        },
        onAcquire: (resolvedRunner) => {
          activeWaiterReject = undefined;
          activeRunner = resolvedRunner;
          if (signal?.aborted) {
            void resolvedRunner.stop({ force: true }).catch(() => undefined);
          }
        },
        onReject: () => {
          activeWaiterReject = undefined;
        },
      });

    try {
      let pendingRunner = acquire(1);
      for (let attempt = 1; ; attempt++) {
        let runner: PoolRunner | undefined;
        let started = false;
        try {
          runner = await pendingRunner;
          if (signal?.aborted) {
            throw new PoolCycleCancelledError();
          }
          await runner.start();
          if (signal?.aborted) {
            throw new PoolCycleCancelledError();
          }
          started = true;
          let assets = await task.loadAssets?.();
          if (signal?.aborted) {
            throw new PoolCycleCancelledError();
          }
          const pendingResult = runner[
            op === 'run' ? 'runTest' : 'collectTests'
          ]({
            ...task,
            options: {
              ...task.options,
              assets: assets ?? task.options.assets,
              deferTimers:
                op === 'run' &&
                !this.options.isolate &&
                (task.worker === 'forks' || task.worker === 'threads') &&
                this.slotWaiters[0]?.task.reuseKey === task.reuseKey,
            },
          });
          // IPC has taken ownership; the pending attempt must not retain bytes.
          assets = undefined;
          const result = await pendingResult;
          if (++this.successes >= this.ceiling) {
            this.ceiling = Math.min(this.options.maxWorkers, this.ceiling + 1);
            this.successes = 0;
          }
          return result;
        } catch (error) {
          if (signal?.aborted) {
            throw new PoolCycleCancelledError();
          }
          if (!(error instanceof WorkerOomKillError) || this.isClosing)
            throw error;
          if (attempt === MAX_OOM_ATTEMPTS) {
            throw new WorkerOomKillError(
              `Worker killed by SIGKILL even when running alone after ${MAX_OOM_ATTEMPTS} attempts (likely out of memory)`,
            );
          }
          task.onRetry?.(attempt, this.ceiling);
          // Reserve the retry's place before releasing the killed runner's slot.
          pendingRunner = acquire(attempt + 1);
        } finally {
          if (runner) {
            if (activeRunner === runner) {
              activeRunner = undefined;
            }
            this.releaseRunner(runner, !started || Boolean(signal?.aborted));
          }
        }
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Ordering invariant: a caller's slot is claimed synchronously — the waiter
   * is queued and `wakeWaiters` runs inside the Promise executor below. The
   * sequential dispatch gate in `pool/index.ts` relies on this to preserve
   * perf-sorted enqueue order; do not introduce an `await` before the waiter
   * is queued without revisiting it.
   */
  private acquireRunner(
    task: PoolTask,
    attempt: number,
    hooks?: {
      onEnqueue?: (reject: (error: Error) => void) => void;
      onAcquire?: (runner: PoolRunner) => void;
      onReject?: () => void;
    },
  ): Promise<PoolRunner> {
    return new Promise((resolve, reject) => {
      const wrappedResolve = (runner: PoolRunner): void => {
        hooks?.onAcquire?.(runner);
        resolve(runner);
      };
      const wrappedReject = (error: Error): void => {
        hooks?.onReject?.();
        reject(error);
      };
      const waiter = {
        task,
        retry: attempt > 1,
        exclusive: attempt === MAX_OOM_ATTEMPTS,
        resolve: wrappedResolve,
        reject: wrappedReject,
      };
      hooks?.onEnqueue?.(wrappedReject);
      if (waiter.retry) this.slotWaiters.unshift(waiter);
      else this.slotWaiters.push(waiter);
      this.wakeWaiters();
    });
  }

  private createRunner(
    workerKind: PoolWorkerKind,
    environmentKey: string,
    reuseKey: string,
    readOnlyCache = false,
  ): PoolRunner {
    const workerId = this.acquireWorkerId();
    const worker = createPoolWorker(
      workerKind,
      this.options,
      workerId,
      this.compileCacheDir,
      readOnlyCache,
    );
    const { rss } = this.options;
    const runner = new PoolRunner(worker, {
      workerId,
      recordRss: rss
        ? (event, args) =>
            rss.record(event, { workerId, pool: workerKind, ...args })
        : undefined,
      environmentKey,
      reuseKey,
      memoryLimit: this.options.memoryLimit,
      memoryMetric: workerKind === 'forks' ? 'rss' : 'heapUsed',
      onTestEnvironmentFallback: this.handleTestEnvironmentFallback,
      onUnhandledError: (error) => this.workerErrors.push(error),
      onOomKill:
        workerKind === 'forks' || workerKind === 'vmForks'
          ? () => {
              if (
                !this.isClosing &&
                this.claimEpochs.get(runner) === this.epoch
              ) {
                const liveCount = [...this.activeRunners].filter(
                  (active) => active === runner || active.worker.hasLiveChild(),
                ).length;
                this.ceiling = Math.max(1, Math.floor(liveCount / 2));
                this.successes = 0;
                this.epoch++;
              }
            }
          : undefined,
    });
    return runner;
  }

  /**
   * The next waiter to serve. A reused worker runs only tasks that match it, so
   * a task that fits an idle worker goes first. Projects that enqueue at the
   * same time (with coverage, a file filter or a shard) otherwise alternate
   * their environments at the head, and nearly every task sheds an idle worker.
   */
  private nextWaiter(): SlotWaiter {
    const head = this.slotWaiters[0]!;
    if (head.retry || this.idleRunners.length === 0) {
      return head;
    }
    return (
      this.slotWaiters.find(({ task }) =>
        this.idleRunners.some(
          (idle) =>
            idle.lastEnvironmentKey === task.options.environmentKey ||
            idle.reuseKey === task.reuseKey,
        ),
      ) ?? head
    );
  }

  private removeWaiter(waiter: SlotWaiter): void {
    this.slotWaiters.splice(this.slotWaiters.indexOf(waiter), 1);
  }

  private wakeWaiters(): void {
    while (this.slotWaiters.length > 0 && !this.isClosing && !this.isClosed) {
      const waiter = this.nextWaiter();
      const { task, exclusive } = waiter;
      const {
        reuseKey,
        options: { environmentKey },
      } = task;
      // Idle workers keep their heaps; the exclusive attempt waits for them to
      // exit like any stopping worker.
      if (exclusive) {
        for (const idle of this.idleRunners.splice(0)) {
          this.disposeRunnerInBackground(idle);
        }
      }
      if (
        this.exclusiveRunner ||
        (exclusive &&
          this.activeRunners.size + this.stoppingRunners.size > 0) ||
        this.activeRunners.size >= this.ceiling
      )
        return;

      // Prefer the most recently used matching environment to keep its cache
      // hot. VM workers tear down each file's environment, so a different one
      // can run on the same worker when the process-level settings match.
      let reuseIndex = this.idleRunners.findLastIndex(
        (idle) => idle.lastEnvironmentKey === environmentKey,
      );
      if (reuseIndex === -1 && reuseKey !== environmentKey) {
        reuseIndex = this.idleRunners.findLastIndex(
          (idle) => idle.reuseKey === reuseKey,
        );
      }
      if (reuseIndex !== -1) {
        const reuse = this.idleRunners.splice(reuseIndex, 1)[0]!;
        if (reuse.isUsable()) {
          reuse.lastEnvironmentKey = environmentKey;
          this.claimEpochs.set(reuse, this.epoch);
          this.activeRunners.add(reuse);
          if (exclusive) this.exclusiveRunner = reuse;
          this.removeWaiter(waiter);
          waiter.resolve(reuse);
          continue;
        }
        // Stale — dispose in the background so its slot is reclaimed only
        // after the child has actually exited.
        this.disposeRunnerInBackground(reuse);
        continue;
      }

      if (this.inFlightCount >= this.options.maxWorkers) {
        // Incompatible idle workers still occupy slots. Shed the coldest
        // one to make room for this task once the child exits.
        if (this.idleRunners.length > 0) {
          this.disposeRunnerInBackground(this.idleRunners.shift()!);
        }
        return;
      }

      // Reserve capacity before startup; dispatch owns release even when the
      // child dies before its start acknowledgement.
      const runner =
        this.prewarmed ??
        this.createRunner(
          task.worker,
          environmentKey,
          reuseKey,
          this.compileCache?.readOnlyReuse,
        );
      this.prewarmed = undefined;
      this.claimEpochs.set(runner, this.epoch);
      this.activeRunners.add(runner);
      if (exclusive) this.exclusiveRunner = runner;
      this.removeWaiter(waiter);
      // Queue start before close can queue stop. Dispatch observes the same
      // promise and retains the runner on startup failure for ordered retry.
      void runner
        .start(this.compileCache ? 'reuse' : undefined)
        .catch(() => undefined);
      waiter.resolve(runner);
    }
  }

  private get inFlightCount(): number {
    return (
      this.activeRunners.size +
      this.idleRunners.length +
      this.stoppingRunners.size
    );
  }

  /**
   * Allocates the lowest free id in `[1, maxWorkers]`. Capacity is
   * guaranteed by the `slotWaiters` gate (callers park until
   * `inFlightCount < maxWorkers`), so the loop always finds a slot —
   * the throw guards against a future regression in slot accounting.
   */
  private acquireWorkerId(): number {
    for (let i = 1; i <= this.options.maxWorkers; i++) {
      if (!this.slotInUse.has(i)) {
        this.slotInUse.add(i);
        return i;
      }
    }
    throw new Error('[rstest-pool]: no free worker id');
  }

  private releaseWorkerId(id: number): void {
    this.slotInUse.delete(id);
  }

  private releaseRunner(runner: PoolRunner, force = false): void {
    this.activeRunners.delete(runner);
    if (this.exclusiveRunner === runner) this.exclusiveRunner = undefined;

    // `isolate: true`, closing, or unusable — never reuse.
    if (
      this.options.isolate !== false ||
      this.isClosing ||
      this.isClosed ||
      force ||
      !runner.isUsable() ||
      runner.shouldRecycle()
    ) {
      // Background dispose. The slot stays accounted for in `stoppingRunners`
      // until the child actually exits, so `isolate: true` cannot transiently
      // exceed `maxWorkers` and `close()` can drain in-flight stops.
      this.disposeRunnerInBackground(runner, { force });
      return;
    }

    // `isolate: false` reuse path.
    //
    // `minWorkers` is a *floor for retained idle runners after demand drops*,
    // not a cap on reuse. Two cases keep this runner alive:
    //   1) There is a pending caller in `slotWaiters` — somebody needs a
    //      slot right now, so reuse instead of paying another fork/startup
    //      round-trip. Without this branch a long queue with `maxWorkers >
    //      minWorkers` would degenerate into per-task spawn/exit cycles.
    //   2) There is no waiter, but the idle pool has not yet reached
    //      `minWorkers` — keep the runner around as steady-state capacity.
    // Otherwise the idle pool is already at the floor, so shed this runner.
    //
    // Only workers that can serve the same tasks count toward the idle floor.
    const hasWaiter = this.slotWaiters.length > 0;
    if (
      hasWaiter ||
      this.idleRunners.filter((idle) => idle.reuseKey === runner.reuseKey)
        .length < this.minWorkers
    ) {
      this.idleRunners.push(runner);
      if (hasWaiter) {
        // Idle slot is immediately consumable — wake one waiter now.
        this.wakeWaiters();
      }
      return;
    }

    this.disposeRunnerInBackground(runner);
  }

  /**
   * Stop a runner outside the calling task's critical path. The runner is
   * tracked in `stoppingRunners` until the child exits — only then is the
   * slot considered free and a waiter woken.
   */
  private disposeRunnerInBackground(
    runner: PoolRunner,
    options?: { force?: boolean },
  ): void {
    this.stoppingRunners.add(runner);
    const stopPromise: Promise<void> = runner
      .stop(options)
      .catch((error: unknown) => {
        this.workerErrors.push(toError(error));
      })
      .finally(() => {
        this.stoppingRunners.delete(runner);
        this.stoppingPromises.delete(stopPromise);
        this.releaseWorkerId(runner.workerId);
        // Slot is now truly free — wake one waiter (unless we're closing,
        // in which case waiters were already drained).
        if (!this.isClosed) {
          this.wakeWaiters();
        }
      });
    this.stoppingPromises.add(stopPromise);
  }

  /**
   * Drop the idle-runner retention floor once all tasks for a one-shot run
   * have entered the queue, so workers exit as soon as demand drains.
   */
  drainIdle(): void {
    this.minWorkers = 0;
    if (
      this.isClosing ||
      this.isClosed ||
      this.slotWaiters.length > 0 ||
      this.idleRunners.length === 0
    ) {
      return;
    }
    for (const idle of this.idleRunners.splice(0)) {
      this.disposeRunnerInBackground(idle);
    }
  }

  /**
   * Terminal, one-way latch: closing never resets. Parked acquireRunner
   * callers are rejected instead of waiting through teardown.
   */
  interrupt(): void {
    this.isClosing = true;
    while (this.slotWaiters.length > 0) {
      this.slotWaiters
        .shift()!
        .reject(new Error('[rstest-pool]: pool is closed'));
    }
  }

  async close(): Promise<void> {
    // Memoize teardown so only the first caller drains pending worker stop and
    // completed-file late errors once at run level, never failing another file.
    if (!this.closePromise) {
      this.closePromise = (async () => {
        this.options.rss?.record('pool:close:start');
        this.interrupt();
        if (this.prewarmed) {
          this.disposeRunnerInBackground(this.prewarmed, { force: true });
          this.prewarmed = undefined;
        }
        const runners = [...this.activeRunners, ...this.idleRunners];
        await Promise.all(
          runners.map((runner) =>
            runner.stop().catch((error: unknown) => {
              this.workerErrors.push(toError(error));
            }),
          ),
        );
        // Drain background-stopping runners — `isolate: true` releases hand
        // children off here, and `close()` must not return until they are gone.
        while (this.stoppingPromises.size > 0) {
          await Promise.all([...this.stoppingPromises]);
        }
        this.idleRunners.length = 0;
        this.activeRunners.clear();
        this.isClosed = true;
        this.compileCache?.cleanup();
        if (this.options.rss) {
          this.options.rss.record('pool:close:end');
          this.options.rss.getPoolState = undefined;
        }
      })();
    }
    await this.closePromise;
    const errors = this.workerErrors.splice(0);
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(errors, 'Failed to stop test workers.');
    }
  }
}
