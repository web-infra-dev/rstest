import type { ChildProcess } from 'node:child_process';
import { resolve } from 'pathe';
import { Pool, PoolCycleCancelledError } from '../../src/pool/pool';
import { PoolRunner } from '../../src/pool/poolRunner';
import {
  type Envelope,
  isWorkerRequestEnvelope,
} from '../../src/pool/protocol';
import { ForksPoolWorker } from '../../src/pool/workers/forksPoolWorker';
import { expectRejection, gatedLoadAssets } from './helpers';
import type { PoolOptions, PoolTask } from '../../src/pool/types';
import type { KnownCoverageStructure } from '../../src/types';

const WORKER_ENTRY = resolve(__dirname, './fixtures/testWorker.mjs');

const createPoolOptions = (overrides?: Partial<PoolOptions>): PoolOptions => ({
  workerEntry: WORKER_ENTRY,
  maxWorkers: 2,
  minWorkers: 0,
  isolate: true,
  // The fixture worker intentionally writes crash-like output to stderr
  // (e.g. `segfault at 0x0`, 100 KB of `x`) to exercise stderr capture and
  // truncation. Suppress host forwarding so this simulated noise doesn't
  // leak into the parent rstest log on CI.
  forwardStdio: false,
  ...overrides,
});

const stubRpcMethods = () =>
  ({
    onTestFileStart: async () => {},
    onTestFileReady: async () => {},
    onTestSuiteStart: async () => {},
    onTestSuiteResult: async () => {},
    onTestCaseStart: async () => {},
    onTestCaseResult: async () => {},
    getCountOfFailedTests: async () => 0,
    onConsoleLog: () => {},
    resolveSnapshotPath: (p: string) => p,
    getAssetsByEntry: async () => ({ assetFiles: {}, sourceMaps: {} }),
  }) as unknown as PoolTask['rpcMethods'];

const createTask = (
  type: PoolTask['type'] = 'run',
  optionOverrides?: Record<string, unknown>,
  environmentKey = 'node',
  worker: PoolTask['worker'] = 'forks',
  reuseKey = environmentKey,
): PoolTask => ({
  worker,
  type,
  reuseKey,
  options: {
    context: { runtimeConfig: { env: {} } },
    environmentKey,
    ...optionOverrides,
  } as any,
  rpcMethods: stubRpcMethods(),
});

// ── basic run ───────────────────────────────────────────────────────────────

describe('Pool - basic', () => {
  it('samples queue and reuse state without retaining the closed pool', async () => {
    const rss: NonNullable<PoolOptions['rss']> = {
      record: rs.fn(),
      close: rs.fn(),
    };
    const pool = new Pool(
      createPoolOptions({ maxWorkers: 1, minWorkers: 1, isolate: false, rss }),
    );
    try {
      const files = [pool.runTest(createTask()), pool.runTest(createTask())];
      expect(rss.getPoolState?.()).toMatchObject({
        assigned: 1,
        queued: 1,
        idle: 0,
      });
      await Promise.all(files);
      expect(rss.getPoolState?.()).toMatchObject({
        assigned: 0,
        queued: 0,
        idle: 1,
      });
    } finally {
      await pool.close();
    }
    expect(rss.getPoolState).toBeUndefined();
  });

  it('samples known structures after queued tasks acquire a slot', async () => {
    const pool = new Pool(createPoolOptions({ maxWorkers: 1 }));
    let knownCoverageStructures: KnownCoverageStructure[] = [];
    const getKnownCoverageStructures = () => knownCoverageStructures;
    const first = createTask();
    const second = createTask();
    first.getKnownCoverageStructures = getKnownCoverageStructures;
    second.getKnownCoverageStructures = getKnownCoverageStructures;
    try {
      const firstRun = pool.runTest(first).then((result) => {
        knownCoverageStructures = [{ path: '/shared.js', hash: 'h' }];
        return result;
      });
      const secondRun = pool.runTest(second);
      expect(await firstRun).toHaveProperty('_knownCoverageStructures', []);
      expect(await secondRun).toHaveProperty(
        '_knownCoverageStructures',
        knownCoverageStructures,
      );
    } finally {
      await pool.close();
    }
  });

  it('preserves Buffer assets over advanced IPC', async () => {
    const pool = new Pool(createPoolOptions());
    try {
      const result = await pool.runTest(
        createTask('run', {
          __testMode: 'asset-transport',
          assets: {
            assetFiles: { '/asset.bin': Buffer.from([0, 0xff, 0x80, 0x41]) },
            sourceMaps: {},
          },
        }),
      );
      expect((result as any)._assetConstructor).toBe('Buffer');
      expect((result as any)._assetBytes).toEqual([0, 0xff, 0x80, 0x41]);
    } finally {
      await pool.close();
    }
  });
});

describe('Pool - environment prebundle fallback', () => {
  it('reports the same fallback only once across isolated workers', async () => {
    const onTestEnvironmentFallback = rs.fn();
    const pool = new Pool(
      createPoolOptions({ onTestEnvironmentFallback, maxWorkers: 1 }),
    );
    try {
      await pool.runTest(
        createTask('run', { __testMode: 'environment-fallback' }),
      );
      await pool.runTest(
        createTask('run', { __testMode: 'environment-fallback' }),
      );

      expect(onTestEnvironmentFallback).toHaveBeenCalledTimes(1);
      expect(onTestEnvironmentFallback).toHaveBeenCalledWith({
        packageName: 'happy-dom',
        bundlePath: '/tmp/happy-dom-bundle.mjs',
        resolvedPath: '/project/node_modules/happy-dom/cjs/index.cjs',
        reason: 'Error: Expected exports: GlobalWindow or Window.',
      });
    } finally {
      await pool.close();
    }
  });
});

describe('Pool - worker memory limit', () => {
  it('recycles a reusable vmForks worker after it reports heap over the limit', async () => {
    const pool = new Pool(
      createPoolOptions({
        isolate: false,
        maxWorkers: 1,
        minWorkers: 1,
        memoryLimit: 100,
      }),
    );
    try {
      const first = await pool.runTest(
        createTask(
          'run',
          { __testMode: 'memory-over-limit' },
          'node',
          'vmForks',
        ),
      );
      const second = await pool.runTest(
        createTask('run', undefined, 'node', 'vmForks'),
      );

      expect((first as any)._workerIdentity).toBeTypeOf('number');
      expect((second as any)._workerIdentity).toBeTypeOf('number');
      expect((second as any)._workerIdentity).not.toBe(
        (first as any)._workerIdentity,
      );
    } finally {
      await pool.close();
    }
  });
});

// ── fatal_error attribution ─────────────────────────────────────────────────

describe('Pool - fatal error', () => {
  it('should reject with structured error when worker sends fatal_error', async () => {
    const pool = new Pool(createPoolOptions());
    try {
      await expect(
        pool.runTest(createTask('run', { __testMode: 'fatal' })),
      ).rejects.toThrow('intentional crash');
    } finally {
      await pool.close();
    }
  });
});

// ── stderr handling ───────────────────────────────────────────────────────

describe('Pool - stderr handling', () => {
  it('should truncate large stderr in error messages', async () => {
    const pool = new Pool(createPoolOptions());
    try {
      const err = await expectRejection(
        pool.runTest(createTask('run', { __testMode: 'stderr-large' })),
      );
      expect(err.message).toContain('[truncated');
      expect(err.message).toContain('bytes of stderr]');
      // Tail is preserved
      expect(err.message).toContain('STDERR_TAIL_MARKER');
      // Total message should be bounded
      expect(Buffer.byteLength(err.message)).toBeLessThan(200 * 1024);
    } finally {
      await pool.close();
    }
  });

  it('should capture stderr written immediately before exit', async () => {
    const pool = new Pool(createPoolOptions());
    try {
      const err = await expectRejection(
        pool.runTest(createTask('run', { __testMode: 'stderr-late' })),
      );
      expect(err.message).toContain('late-stderr-marker');
    } finally {
      await pool.close();
    }
  });
});

// ── isolate behavior ───────────────────────────────────────────────────────

describe('Pool - isolate', () => {
  it('reuses VM workers across environments with matching color settings', async () => {
    const pool = new Pool(
      createPoolOptions({ isolate: false, minWorkers: 1, maxWorkers: 1 }),
    );
    try {
      const node = await pool.runTest(
        createTask('run', undefined, 'node', 'vmForks', '{}'),
      );
      const jsdom = await pool.runTest(
        createTask('run', undefined, 'jsdom', 'vmForks', '{}'),
      );
      const jsdomNoColor = await pool.runTest(
        createTask(
          'run',
          undefined,
          'jsdom-no-color',
          'vmForks',
          '{"NO_COLOR":"1"}',
        ),
      );

      expect(jsdom).toHaveProperty(
        '_workerIdentity',
        Reflect.get(node, '_workerIdentity'),
      );
      expect(jsdomNoColor).toHaveProperty(
        '_workerIdentity',
        expect.any(Number),
      );
      expect(jsdomNoColor).not.toHaveProperty(
        '_workerIdentity',
        Reflect.get(jsdom, '_workerIdentity'),
      );
    } finally {
      await pool.close();
    }
  });

  it('prefers the matching VM worker over a more recently used worker', async () => {
    const pool = new Pool(
      createPoolOptions({ isolate: false, minWorkers: 2, maxWorkers: 2 }),
    );
    const jsdomAssets = gatedLoadAssets({ assetFiles: {}, sourceMaps: {} });
    try {
      const nodeTask = createTask('run', undefined, 'node', 'vmForks', '{}');
      const jsdomTask = createTask('run', undefined, 'jsdom', 'vmForks', '{}');
      jsdomTask.loadAssets = jsdomAssets.loadAssets;
      const node = pool.runTest(nodeTask);
      const jsdom = pool.runTest(jsdomTask);

      const nodeResult = await node;
      jsdomAssets.release();
      const jsdomResult = await jsdom;
      const nodeIdentity = Reflect.get(nodeResult, '_workerIdentity');
      expect(jsdomResult).not.toHaveProperty('_workerIdentity', nodeIdentity);
      await expect(pool.runTest(nodeTask)).resolves.toHaveProperty(
        '_workerIdentity',
        nodeIdentity,
      );
    } finally {
      jsdomAssets.release();
      await pool.close();
    }
  });

  it('should not reuse a worker for a different test environment', async () => {
    const pool = new Pool(createPoolOptions({ isolate: false, minWorkers: 1 }));
    try {
      // A worker keeps its environment alive across files under
      // `isolate: false`, so reuse must be environment-matched — otherwise a
      // persisted module's evaluation-time DOM captures would dangle on the
      // previous environment (rstest#767).
      const jsdom = await pool.runTest(createTask('run', undefined, 'jsdom'));
      const node = await pool.runTest(createTask());
      expect((jsdom as any)._workerIdentity).not.toBe(
        (node as any)._workerIdentity,
      );

      // Same environment still reuses — affinity must not disable sharing.
      const nodeAgain = await pool.runTest(createTask());
      expect((nodeAgain as any)._workerIdentity).toBe(
        (node as any)._workerIdentity,
      );
    } finally {
      await pool.close();
    }
  });

  it('keeps a worker when queued tasks alternate between environments', async () => {
    const pool = new Pool(
      createPoolOptions({ isolate: false, minWorkers: 1, maxWorkers: 1 }),
    );
    try {
      const environments = ['node', 'jsdom', 'node', 'jsdom', 'node', 'jsdom'];
      const results = await Promise.all(
        environments.map((environment) =>
          pool.runTest(createTask('run', undefined, environment)),
        ),
      );
      const identities = results.map((result) =>
        Reflect.get(result, '_workerIdentity'),
      );

      // One worker per environment, not one per switch.
      expect(new Set(identities).size).toBe(2);
      expect(identities[2]).toBe(identities[0]);
      expect(identities[4]).toBe(identities[0]);
      expect(identities[3]).toBe(identities[1]);
      expect(identities[5]).toBe(identities[1]);
    } finally {
      await pool.close();
    }
  });

  it('should replace a crashed reusable worker instead of reusing or deadlocking', async () => {
    const pool = new Pool(createPoolOptions({ isolate: false, minWorkers: 1 }));
    try {
      // Crash the reusable worker via fatal_error — this sets
      // PoolRunner.crashed=true so isUsable() returns false.
      await expect(
        pool.runTest(createTask('run', { __testMode: 'fatal' })),
      ).rejects.toThrow('intentional crash');

      // The pool must discard the poisoned runner and spin up a fresh
      // worker. If releaseRunner/acquireRunner recycled the crashed
      // runner, this would hang or throw an IPC error.
      const result = await pool.runTest(createTask());
      expect(result.status).toBe('passed');
    } finally {
      await pool.close();
    }
  });

  it('should drain cleanup errors from retired reusable workers', async () => {
    const pool = new Pool(createPoolOptions({ isolate: false, minWorkers: 0 }));
    try {
      await pool.runTest(createTask('run', { __testMode: 'cleanup-error' }));
      await expect(pool.drainWorkerStopErrors()).resolves.toEqual([
        expect.objectContaining({
          message: 'intentional worker cleanup failure',
        }),
      ]);
    } finally {
      await pool.close();
    }
  });
});

// ── exit-based lifecycle (not close) ────────────────────────────────────────

describe('Pool - exit-based lifecycle (not close)', () => {
  it('should reclaim worker slot on exit, not blocked by grandchild holding stdio', async () => {
    const pool = new Pool(createPoolOptions({ maxWorkers: 1, isolate: true }));
    const grandchildPidList: number[] = [];
    try {
      // Task 1: worker spawns a 30s grandchild that inherits stdout/stderr,
      // then sends its result and exits. With a `close`-based lifecycle this
      // would block slot reclaim until the grandchild exits (30s), causing
      // task 2 to hang.
      const start = Date.now();
      const r1 = await pool.runTest(
        createTask('run', { __testMode: 'spawn-orphan' }),
      );
      if ((r1 as any)._grandchildPid) {
        grandchildPidList.push((r1 as any)._grandchildPid);
      }

      // Task 2: must start promptly after task 1's worker exits, not after
      // the grandchild from task 1 exits. maxWorkers=1 means this task is
      // gated on the previous slot being freed.
      const r2 = await pool.runTest(createTask());
      const elapsed = Date.now() - start;

      expect(r1.status).toBe('passed');
      expect(r2.status).toBe('passed');
      // If slot reclaim were stuck on `close`, elapsed would be >= 30s.
      // With `exit`-based reclaim it should be well under 5s.
      expect(elapsed).toBeLessThan(5000);
    } finally {
      await pool.close();
      // Clean up orphaned grandchildren.
      for (const pid of grandchildPidList) {
        try {
          process.kill(pid);
        } catch {
          // already gone
        }
      }
    }
  });
});

// ── worker failure recovery ────────────────────────────────────────────────

describe('Pool - failure recovery', () => {
  it('should reject when worker entry does not exist', async () => {
    const pool = new Pool(
      createPoolOptions({ workerEntry: '/nonexistent/worker.js' }),
    );
    try {
      await expect(pool.runTest(createTask())).rejects.toThrow();
    } finally {
      await pool.close();
    }
  });

  it('should release the slot after a worker crash and accept subsequent tasks', async () => {
    const pool = new Pool(createPoolOptions({ maxWorkers: 1 }));
    try {
      // Crash the first worker — the slot must be freed on exit.
      await expect(
        pool.runTest(createTask('run', { __testMode: 'exit-silent' })),
      ).rejects.toThrow();
      // With maxWorkers=1, this task would deadlock if the crashed slot
      // was not released. A successful result proves scheduler recovery.
      const result = await pool.runTest(createTask());
      expect(result.status).toBe('passed');
    } finally {
      await pool.close();
    }
  });
});

// ── lost IPC envelope (rstest#1142) ────────────────────────────────────────

describe('ForksPoolWorker - failed write to the worker', () => {
  type SendCallback = (error: Error | null) => void;

  const startRunner = async () => {
    const worker = new ForksPoolWorker({
      name: 'lost-envelope',
      filename: WORKER_ENTRY,
      forwardStdio: false,
    });
    const runner = new PoolRunner(worker, {
      workerId: 1,
      environmentKey: 'node',
      reuseKey: 'node',
    });
    await runner.start();
    const child: ChildProcess = Reflect.get(worker, 'childProcess');
    return { worker, runner, child, realSend: child.send.bind(child) };
  };

  const createWriteUnknownError = (): Error =>
    Object.assign(new Error('write UNKNOWN'), { code: 'UNKNOWN' });

  it('rejects the task instead of hanging when a host->worker write fails on a live channel', async () => {
    const { runner, child, realSend } = await startRunner();
    try {
      // Windows reports a lost write on a live channel as `write UNKNOWN`;
      // the envelope never reaches the worker.
      child.send = ((message: Envelope, callback?: SendCallback) => {
        if (
          isWorkerRequestEnvelope(message) &&
          message.request.type === 'run'
        ) {
          child.send = realSend;
          queueMicrotask(() => callback?.(createWriteUnknownError()));
          return true;
        }
        return realSend(message, callback);
      }) as ChildProcess['send'];

      const error = await expectRejection(runner.runTest(createTask()));

      expect(error.message).toContain('write UNKNOWN');
      expect(error.message).toContain(
        'Failed to send a message to the test worker',
      );
      // The injected error's own stack survives behind `Caused by:`.
      expect(error.stack).toContain('Caused by:');
      const causeStack = error.stack!.split('Caused by:')[1]!;
      expect(causeStack).toContain('Error: write UNKNOWN');
      expect(runner.isUsable()).toBe(false);
    } finally {
      await runner.stop({ force: true });
    }
  }, 10_000);

  it('stays silent when the write fails after the worker exited', async () => {
    const { worker, runner, child, realSend } = await startRunner();
    try {
      const errors: Error[] = [];
      worker.on('error', (error) => errors.push(error));
      let failWrite: SendCallback | undefined;
      child.send = ((_message: Envelope, callback?: SendCallback) => {
        failWrite = callback;
        return true;
      }) as ChildProcess['send'];

      const task = expectRejection(runner.runTest(createTask()));
      const exited = new Promise((resolve) => worker.on('exit', resolve));
      child.kill('SIGKILL');
      await exited;

      failWrite?.(createWriteUnknownError());
      await task;

      expect(errors).toEqual([]);
    } finally {
      child.send = realSend;
      await runner.stop({ force: true });
    }
  }, 10_000);
});

describe('Pool - interrupt()', () => {
  it('rejects queued and new tasks before close', async () => {
    const pool = new Pool(createPoolOptions({ maxWorkers: 1 }));
    const running = expectRejection(
      pool.runTest(
        createTask('run', { __testMode: 'slow', __delayMs: 60_000 }),
      ),
    );
    const queued = expectRejection(pool.runTest(createTask()));
    try {
      pool.interrupt();
      expect((await queued).message).toContain('pool is closed');
      await expect(pool.runTest(createTask())).rejects.toThrow(
        'pool is closed',
      );
    } finally {
      await pool.close();
      await running;
    }
  });
});

// ── close() behavior ──────────────────────────────────────────────────────

describe('Pool - close()', () => {
  it('should reject subsequent submissions after close()', async () => {
    const pool = new Pool(createPoolOptions());
    await pool.close();
    await expect(pool.runTest(createTask())).rejects.toThrow(/closed/);
  });

  // Regression: rstest#1275. The host owns worker termination via SIGTERM
  // and does not wait for any IPC ack. Previously the host waited the full
  // 60s WORKER_STOP_TIMEOUT_MS plus a 5s SIGKILL escalation for workers
  // that couldn't self-exit (e.g. rspack tokio threads ref'ing the loop),
  // producing the 60–65s hang reported in the issue.
  it('should close promptly under the forks pool (rstest#1275)', async () => {
    const pool = new Pool(createPoolOptions({ isolate: false, minWorkers: 1 }));
    await pool.runTest(createTask()); // warm up: worker is now alive and idle

    const start = Date.now();
    await pool.close();
    const elapsed = Date.now() - start;

    // Idle close should be SIGTERM-fast (sub-second). Allow generous CI
    // headroom but require it to be well below the 60s graceful budget.
    expect(elapsed).toBeLessThan(5000);
  });

  it('shares one teardown across concurrent close() calls and reports stop errors once', async () => {
    const pool = new Pool(
      createPoolOptions({ isolate: false, minWorkers: 1, maxWorkers: 1 }),
    );
    await pool.runTest(createTask('run', { __testMode: 'cleanup-error' }));

    const [first, second] = await Promise.allSettled([
      pool.close(),
      pool.close(),
    ]);
    expect(first.status).toBe('rejected');
    if (first.status === 'rejected') {
      expect(first.reason).toEqual(
        expect.objectContaining({
          message: 'intentional worker cleanup failure',
        }),
      );
    }
    expect(second.status).toBe('fulfilled');
    await expect(pool.close()).resolves.toBeUndefined();
  });
});

// ── drainIdle() behavior ──────────────────────────────────────────────────

describe('Pool - drainIdle()', () => {
  it('reuses a worker for queued waiters and disposes it once the queue drains', async () => {
    const pool = new Pool(
      createPoolOptions({ isolate: false, minWorkers: 1, maxWorkers: 1 }),
    );
    const gate = gatedLoadAssets({ assetFiles: {}, sourceMaps: {} });
    try {
      const firstTask = createTask();
      firstTask.loadAssets = gate.loadAssets;
      const first = pool.runTest(firstTask);
      const second = pool.runTest(createTask());

      pool.drainIdle();
      gate.release();

      const [firstResult, secondResult] = await Promise.all([first, second]);
      expect(Reflect.get(secondResult, '_workerIdentity')).toBe(
        Reflect.get(firstResult, '_workerIdentity'),
      );

      await pool.drainWorkerStopErrors();
      const thirdResult = await pool.runTest(createTask());
      expect(Reflect.get(thirdResult, '_workerIdentity')).not.toBe(
        Reflect.get(firstResult, '_workerIdentity'),
      );
    } finally {
      gate.release();
      await pool.close();
    }
  });

  it('immediately disposes already-idle workers when no waiters are queued', async () => {
    const pool = new Pool(
      createPoolOptions({ isolate: false, minWorkers: 1, maxWorkers: 1 }),
    );
    try {
      const firstResult = await pool.runTest(createTask());
      pool.drainIdle();
      await pool.drainWorkerStopErrors();

      const secondResult = await pool.runTest(createTask());
      expect(Reflect.get(secondResult, '_workerIdentity')).not.toBe(
        Reflect.get(firstResult, '_workerIdentity'),
      );
    } finally {
      await pool.close();
    }
  });
});

// ── maxWorkers capacity ─────────────────────────────────────────────────────

describe('Pool - capacity', () => {
  it('should never run more than maxWorkers tasks concurrently', async () => {
    const maxWorkers = 2;
    const delayMs = 200;
    const taskCount = 4;
    const pool = new Pool(createPoolOptions({ maxWorkers, isolate: true }));

    const results = await Promise.all(
      Array.from({ length: taskCount }, () =>
        pool.runTest(
          createTask('run', { __testMode: 'slow', __delayMs: delayMs }),
        ),
      ),
    );

    expect(results).toHaveLength(taskCount);
    for (const r of results) {
      expect(r.status).toBe('passed');
    }

    // Each slow-mode result carries _startedAt / _finishedAt timestamps
    // from the worker process.
    const intervals = results.map((r) => ({
      start: (r as any)._startedAt as number,
      end: (r as any)._finishedAt as number,
    }));

    for (const iv of intervals) {
      expect(iv.start).toBeTypeOf('number');
      expect(iv.end).toBeTypeOf('number');
    }

    // Concurrency can only increase when a task starts, so sampling every
    // start proves the upper bound without combining overlaps from
    // different moments in the sampled task's lifetime.
    for (const point of intervals) {
      const concurrent = intervals.filter(
        (iv) => iv.start <= point.start && iv.end > point.start,
      ).length;
      expect(concurrent).toBeLessThanOrEqual(maxWorkers);
    }

    // Queuing proof: with taskCount > maxWorkers, excess tasks must have
    // waited for a slot. The (maxWorkers+1)th task (by start time) must
    // have started no earlier than the first slot freed up.
    const sorted = [...intervals].sort((a, b) => a.start - b.start);
    const firstBatchEarliestEnd = Math.min(
      ...sorted.slice(0, maxWorkers).map((iv) => iv.end),
    );
    for (let i = maxWorkers; i < sorted.length; i++) {
      expect(sorted[i]!.start).toBeGreaterThanOrEqual(firstBatchEarliestEnd);
    }

    await pool.close();
  });
});

// ── worker-id slot semantics (rstest#1273) ──────────────────────────────────

describe('Pool - worker-id slot', () => {
  it('should keep RSTEST_WORKER_ID bounded by maxWorkers under isolate=true', async () => {
    const maxWorkers = 2;
    const taskCount = 6;
    const pool = new Pool(createPoolOptions({ maxWorkers, isolate: true }));

    try {
      const ids: number[] = [];
      for (let i = 0; i < taskCount; i++) {
        const result = await pool.runTest(createTask());
        ids.push((result as any)._workerId as number);
      }

      expect(ids).toHaveLength(taskCount);
      for (const id of ids) {
        expect(id).toBeGreaterThanOrEqual(1);
        expect(id).toBeLessThanOrEqual(maxWorkers);
      }
    } finally {
      await pool.close();
    }
  });

  it('should assign distinct ids to concurrent workers within [1, maxWorkers]', async () => {
    const maxWorkers = 3;
    const pool = new Pool(createPoolOptions({ maxWorkers, isolate: true }));

    try {
      const results = await Promise.all(
        Array.from({ length: maxWorkers }, () =>
          pool.runTest(
            createTask('run', { __testMode: 'slow', __delayMs: 100 }),
          ),
        ),
      );
      const ids = results.map((r) => (r as any)._workerId as number);
      // All concurrent workers alive at the same time must have distinct ids.
      expect(new Set(ids).size).toBe(maxWorkers);
      // And those ids exactly fill [1, maxWorkers].
      expect([...ids].sort()).toEqual([1, 2, 3]);
    } finally {
      await pool.close();
    }
  });

  it('should keep RSTEST_WORKER_ID stable across reuses under isolate=false', async () => {
    const pool = new Pool(createPoolOptions({ isolate: false, minWorkers: 1 }));
    try {
      const r1 = await pool.runTest(createTask());
      const r2 = await pool.runTest(createTask());
      const r3 = await pool.runTest(createTask());
      // Same process → same workerId across all reuses.
      expect((r1 as any)._workerIdentity).toBe((r2 as any)._workerIdentity);
      expect((r1 as any)._workerId).toBe((r2 as any)._workerId);
      expect((r1 as any)._workerId).toBe((r3 as any)._workerId);
    } finally {
      await pool.close();
    }
  });

  it('should reset worker-id allocator per Pool instance', async () => {
    const maxWorkers = 2;
    const poolA = new Pool(createPoolOptions({ maxWorkers, isolate: true }));
    const r1 = await poolA.runTest(createTask());
    await poolA.close();

    const poolB = new Pool(createPoolOptions({ maxWorkers, isolate: true }));
    try {
      const r2 = await poolB.runTest(createTask());
      // A fresh Pool restarts the allocator at 1 — there is no cross-pool
      // module-level counter (rstest#1273 regression).
      expect((r1 as any)._workerId).toBe(1);
      expect((r2 as any)._workerId).toBe(1);
    } finally {
      await poolB.close();
    }
  });

  it('cancels an active and queued task via AbortSignal while keeping the pool reusable', async () => {
    const pool = new Pool(createPoolOptions({ maxWorkers: 1, isolate: true }));
    try {
      const controller = new AbortController();
      const slowTask = createTask('run', {
        __testMode: 'slow',
        __delayMs: 30_000,
      });
      slowTask.signal = controller.signal;

      const queuedTask = createTask('run', {
        __testMode: 'slow',
        __delayMs: 30_000,
      });
      queuedTask.signal = controller.signal;

      const activePromise = pool.runTest(slowTask);
      const queuedPromise = pool.runTest(queuedTask);

      // Give the first task a moment to spawn and start executing in the worker.
      await new Promise((resolve) => setTimeout(resolve, 150));
      controller.abort();

      const [activeErr, queuedErr] = await Promise.all([
        expectRejection(activePromise),
        expectRejection(queuedPromise),
      ]);
      expect(activeErr).toBeInstanceOf(PoolCycleCancelledError);
      expect(queuedErr).toBeInstanceOf(PoolCycleCancelledError);

      await pool.drainStoppingRunners();
      expect(pool.closing).toBe(false);

      // The pool remains healthy and immediately serves the next task.
      const followUp = await pool.runTest(createTask());
      expect(followUp.status).toBe('passed');
    } finally {
      await pool.close();
    }
  });
});
