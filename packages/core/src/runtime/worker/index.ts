import { isMainThread } from 'node:worker_threads';
import {
  isWorkerRequestEnvelope,
  serializeError,
  type WorkerMemoryReport,
  type WorkerRequest,
  type WorkerResponse,
  wrapWorkerResponse,
} from '../../pool/protocol';
import { LOST_IPC_MESSAGE_HINT } from '../../utils/constants';
import { ENV } from '../../utils/env';
import { channel } from './channels';
import { runInPool } from './runInPool';
import { cleanupWorkerFixtures } from '../runner/fixtures';
import {
  installForkTerminationPolicy,
  installGracefulExit,
  preferAsOomVictim,
} from './setup';

installGracefulExit();

const send = (response: WorkerResponse): void => {
  channel.send(wrapWorkerResponse(response));
};

let taskHandlesErrors = false;
/**
 * Set when a task handler has reported `fatal_error` and is on its way to
 * exit. Suppresses the bottom-of-the-stack `fatalExit` from racing in with a
 * second fatal_error during the same death sequence.
 */
let dyingFromFatal = false;

const sendFatalError = (err: unknown): void => {
  send({
    type: 'fatal_error',
    error: serializeError(err),
  });
};

/**
 * Hand control back to Node's default uncaught-exception path. Best-effort
 * IPC delivery happens first, then **all** uncaughtException / unhandledRejection
 * listeners are cleared and the error is re-thrown on the next tick so Node's
 * built-in handler is what actually terminates the process — printing the
 * stack to stderr (forks pool: piped to the host's stderr; threads pool:
 * surfaced via `worker.on('error')`).
 *
 * Why clear *all* listeners, not just `fatalExit`: `runInPool` installs its
 * own per-task uncaughtException handler that absorbs errors into
 * `unhandledErrors`. Non-VM pools retain that handler until the next
 * `preparePool`, while VM pools remove it during teardown. If left attached, the
 * re-thrown error gets absorbed and Node's default never runs — the worker
 * neither prints a stack nor exits, and `PoolRunner.stopTimer` eventually
 * SIGTERMs it 60s later with no diagnostic info.
 *
 * Why not just `process.exit(1)`: `process.send` is async and a synchronous
 * exit drops any envelope still queued in the IPC pipe (verified to lose
 * 100% of envelopes ≥ ~100KB on macOS). Without a fallback the host sees
 * only `Worker exited unexpectedly (code=1, signal=null)` with no stack.
 */
const handOffToNodeDefault = (err: unknown): void => {
  process.removeAllListeners('uncaughtException');
  process.removeAllListeners('unhandledRejection');
  process.nextTick(() => {
    throw err;
  });
};

/**
 * Last-resort handlers. The runtime's `runInPool` registers its own
 * uncaught/unhandled handlers that capture errors thrown WHILE a test is
 * running and feed them into the test result. These bottom-of-the-stack
 * handlers take over whenever the runtime cannot include further errors in
 * its result, including bootstrap, teardown and idle worker time.
 */
const fatalExit = (err: unknown): void => {
  if (dyingFromFatal) return;
  if (taskHandlesErrors) {
    // Delegate only while the runtime can still include errors in its result.
    return;
  }
  dyingFromFatal = true;
  sendFatalError(err);
  handOffToNodeDefault(err);
};
process.on('uncaughtException', fatalExit);
process.on('unhandledRejection', fatalExit);

// No `fatal_error` here: IPC is exactly what failed. Node's default handler
// prints the error with its cause to stderr, which the host attaches.
channel.onLostWrite = (err) => {
  if (dyingFromFatal) return;
  dyingFromFatal = true;
  handOffToNodeDefault(
    new Error(
      `Failed to send a message to the main process (${err.message}). ${LOST_IPC_MESSAGE_HINT}`,
      { cause: err },
    ),
  );
};

const handleStart = (request: Extract<WorkerRequest, { type: 'start' }>) => {
  if (request.compileCache) {
    // Don't pass the pool's temporary directory to subprocesses spawned by tests.
    delete process.env.NODE_COMPILE_CACHE;
    delete process.env.NODE_COMPILE_CACHE_READONLY;
    if (request.compileCache === 'prime') {
      // Publish the loaded entry before the other workers start, not at exit.
      process.getBuiltinModule('node:module').flushCompileCache();
    }
  }
  process.env[ENV.WORKER_ID] = String(request.workerId);
  send({ type: 'started', pid: process.pid });
};

const sampleMemory = (
  memoryMetric?: keyof WorkerMemoryReport,
): WorkerMemoryReport | undefined =>
  memoryMetric === 'heapUsed'
    ? { heapUsed: process.memoryUsage().heapUsed }
    : memoryMetric === 'rss'
      ? { rss: process.memoryUsage.rss() }
      : undefined;

const runTask = async (
  request: Extract<WorkerRequest, { type: 'run' | 'collect' }>,
): Promise<void> => {
  try {
    const lifecycleHooks: NonNullable<Parameters<typeof runInPool>[1]> = {
      onTaskErrorHandlingChange: (active) => {
        taskHandlesErrors = active;
      },
      onFileCleanupStart: (result) => {
        send({ type: 'fileCleanupStarted', taskId: request.taskId, result });
      },
      onFileCleanupEnd: () => {
        send({ type: 'fileCleanupFinished', taskId: request.taskId });
      },
      onWorkerCleanupStart: (result) => {
        send({ type: 'workerCleanupStarted', taskId: request.taskId, result });
      },
      onWorkerCleanupEnd: (error) => {
        send({
          type: 'workerCleanupFinished',
          taskId: request.taskId,
          error: error ? serializeError(error) : undefined,
        });
      },
      onTestEnvironmentFallback: (fallback) => {
        send({ type: 'testEnvironmentFallback', fallback });
      },
    };
    if (request.type === 'run') {
      const result = await runInPool(request.options, lifecycleHooks);
      send({
        type: 'runFinished',
        taskId: request.taskId,
        result,
        memory: sampleMemory(request.memoryMetric),
      });
    } else {
      const result = await runInPool(request.options, lifecycleHooks);
      send({
        type: 'collectFinished',
        taskId: request.taskId,
        result,
        memory: sampleMemory(request.memoryMetric),
      });
    }
  } catch (err) {
    // runInPool's own uncaughtException handler funnels per-test errors into
    // the result; reaching this catch means the worker's internal state is
    // corrupted (setup-file or compilation failure). Reporting `fatal_error`
    // alone is not enough — without exiting, an `isolate: false` pool would
    // reuse this poisoned process for the next file.
    dyingFromFatal = true;
    sendFatalError(err);
    taskHandlesErrors = false;
    handOffToNodeDefault(err);
    return;
  }

  taskHandlesErrors = false;
};

const cleanupWorker = async (): Promise<void> => {
  try {
    await cleanupWorkerFixtures();
    send({ type: 'cleanupFinished' });
  } catch (error) {
    send({ type: 'cleanupFinished', error: serializeError(error) });
  }
};

// No SIGTERM handler — the host owns termination and SIGTERM (default action:
// exit) is what gets us out. Any handler that didn't unconditionally exit
// would defeat that contract (rstest#1275). `setup.ts` may install a
// profiling-specific handler that calls `process.exit()`, which is compatible.
if (isMainThread) {
  installForkTerminationPolicy();
  preferAsOomVictim();
}

channel.on((message: unknown) => {
  if (!isWorkerRequestEnvelope(message)) {
    // Not a lifecycle envelope — leave it for the rpc handler installed by
    // createWorkerRpcOptions to pick up via its own listener.
    return;
  }
  const request = message.request;
  switch (request.type) {
    case 'start':
      handleStart(request);
      break;
    case 'cleanup':
      void cleanupWorker();
      break;
    case 'run':
    case 'collect':
      void runTask(request);
      break;
  }
});
