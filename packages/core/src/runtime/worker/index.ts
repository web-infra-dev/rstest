import { isMainThread, threadId } from 'node:worker_threads';
import {
  isWorkerRequestEnvelope,
  serializeError,
  type WorkerMemoryLimit,
  type WorkerMemoryReport,
  type WorkerRequest,
  type WorkerResponse,
  type WorkerRssSample,
  wrapWorkerResponse,
} from '../../pool/protocol';
import { LOST_IPC_MESSAGE_HINT } from '../../utils/constants';
import { ENV } from '../../utils/env';
import { toSerializedError } from '../../utils/error';
import { channel } from './channels';
import { initWorkerCompileCache } from './compileCache';
import { runInPool } from './runInPool';
import { isFromCompletedFile } from './taskContext.node';
import { cleanupWorkerFixtures } from '../runner/fixtures';
import { getRealNow, getRealTimers, setRealTimers } from '../realTimers';
import {
  installForkTerminationPolicy,
  installGracefulExit,
  preferAsOomVictim,
} from './setup';

installGracefulExit();

const send = (response: WorkerResponse): void => {
  channel.send(wrapWorkerResponse(response));
};

const memoryUsage = process.memoryUsage.bind(process);
let traceRss = false;
let memoryTask:
  Pick<WorkerRssSample, 'taskId' | 'project' | 'testPath'> | undefined;
const recordWorkerRss = (event: WorkerRssSample['event']) => {
  if (!traceRss) return;
  try {
    send({
      type: 'memory',
      sample: {
        ...memoryUsage(),
        pid: process.pid,
        threadId,
        sampledAt: getRealNow(),
        event,
        ...memoryTask,
      },
    });
  } catch {
    // Diagnostics must not turn a sampler failure into a failed test file.
    traceRss = false;
  }
};
const scheduleMemorySample = () => {
  if (!traceRss) return;
  const timer = getRealTimers().setTimeout!(() => {
    recordWorkerRss('sample');
    scheduleMemorySample();
  }, 1000);
  timer.unref();
};

let taskHandlesErrors = false;
/**
 * Set when a task handler has reported `fatal_error` and is on its way to
 * exit. Suppresses `handleProcessError` from racing in with a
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
 * Clearing all listeners is necessary because `runInPool` installs its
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
const handleProcessError = (
  err: unknown,
  type: 'uncaughtException' | 'unhandledRejection',
): void => {
  if (dyingFromFatal) return;
  if (isFromCompletedFile()) {
    // A user-provided cause can contain values that IPC cannot clone.
    const error = toSerializedError(err);
    if (!error.name || error.name === 'Error') error.name = type;
    send({ type: 'unhandledError', error });
    return;
  }
  if (taskHandlesErrors) {
    // Delegate only while the runtime can still include errors in its result.
    return;
  }
  dyingFromFatal = true;
  sendFatalError(err);
  handOffToNodeDefault(err);
};
process.on('uncaughtException', (error) =>
  handleProcessError(error, 'uncaughtException'),
);
process.on('unhandledRejection', (error) =>
  handleProcessError(error, 'unhandledRejection'),
);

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
  initWorkerCompileCache(request.compileCache);
  process.env[ENV.WORKER_ID] = String(request.workerId);
  traceRss = request.traceRss === true;
  if (traceRss) {
    setRealTimers();
    scheduleMemorySample();
  }
  send({
    type: 'started',
    pid: process.pid,
    ...(traceRss ? { threadId } : {}),
  });
  recordWorkerRss('start');
};

const sampleMemory = async (
  limit: WorkerMemoryLimit,
): Promise<WorkerMemoryReport> => {
  if (limit.metric === 'rss') return { rss: process.memoryUsage.rss() };

  const { sampleVmHeap } = await import('./vm/heap');
  return { heapUsed: await sampleVmHeap(limit.bytes) };
};

const runTask = async (
  request: Extract<WorkerRequest, { type: 'run' | 'collect' }>,
): Promise<void> => {
  if (traceRss) {
    memoryTask = {
      taskId: request.taskId,
      project: request.options.context.project,
      testPath: request.options.entryInfo.testPath,
    };
    recordWorkerRss('task:start');
  }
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
    const response =
      request.type === 'run'
        ? {
            type: 'runFinished' as const,
            result: await runInPool(request.options, lifecycleHooks),
          }
        : {
            type: 'collectFinished' as const,
            result: await runInPool(request.options, lifecycleHooks),
          };
    recordWorkerRss('task:end');
    memoryTask = undefined;
    send({
      ...response,
      taskId: request.taskId,
      memory: request.memoryLimit
        ? await sampleMemory(request.memoryLimit)
        : undefined,
    });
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
    recordWorkerRss('cleanup:start');
    await cleanupWorkerFixtures();
    recordWorkerRss('cleanup:end');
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
