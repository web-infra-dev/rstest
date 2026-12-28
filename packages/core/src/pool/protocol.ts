import type {
  ListCommandResult,
  RawTestFileResult,
  RunWorkerOptions,
  SerializedError,
} from '../types';
import { isError } from '../utils/isError';

const WORKER_REQUEST_TAG = '__rstest_worker_request__' as const;
const WORKER_RESPONSE_TAG = '__rstest_worker_response__' as const;
const RPC_TAG = '__rstest_rpc__' as const;

export type WorkerCompileCache = 'prime' | 'reuse';

export type WorkerRequest =
  | {
      type: 'start';
      workerId: number;
      compileCache?: WorkerCompileCache;
      traceRss?: boolean;
    }
  | { type: 'cleanup' }
  | {
      type: 'run';
      taskId: number;
      options: RunWorkerOptions['options'] & { type: 'run' };
      memoryLimit?: WorkerMemoryLimit;
    }
  | {
      type: 'collect';
      taskId: number;
      options: RunWorkerOptions['options'] & { type: 'collect' };
      memoryLimit?: WorkerMemoryLimit;
    };

export type CollectTaskResult = ListCommandResult;

export type WorkerMemoryLimit = {
  metric: keyof WorkerMemoryReport;
  bytes: number;
};

export type WorkerMemoryReport = {
  /** Resident set size (bytes) sampled just before the worker sent the response. */
  rss?: number;
  /** V8 heap used (bytes) sampled just before a VM worker sent the response. */
  heapUsed?: number;
};

/** Worker-to-host notification that a test environment prebundle was rejected. */
export type TestEnvironmentModuleFallback = {
  packageName: string;
  bundlePath: string;
  resolvedPath: string;
  reason: string;
};

// Worker control-channel shape reversed by deserializeError: cause is structured-cloned and reattached to Error, unlike reporter SerializedError.
type TransportSerializedError = {
  name?: string;
  message: string;
  stack?: string;
  cause?: unknown;
};

export type WorkerRssSample = NodeJS.MemoryUsage & {
  event:
    | 'start'
    | 'sample'
    | 'task:start'
    | 'task:end'
    | 'cleanup:start'
    | 'cleanup:end';
  pid: number;
  threadId: number;
  sampledAt: number;
  taskId?: number;
  project?: string;
  testPath?: string;
};

export type WorkerResponse =
  | { type: 'started'; pid: number; threadId?: number }
  | { type: 'memory'; sample: WorkerRssSample }
  | { type: 'unhandledError'; error: SerializedError }
  | { type: 'cleanupFinished'; error?: TransportSerializedError }
  | {
      type: 'workerCleanupStarted';
      taskId: number;
      result?: RawTestFileResult;
    }
  | {
      type: 'workerCleanupFinished';
      taskId: number;
      error?: TransportSerializedError;
    }
  | {
      type: 'fileCleanupStarted';
      taskId: number;
      result?: RawTestFileResult;
    }
  | { type: 'fileCleanupFinished'; taskId: number }
  | {
      type: 'runFinished';
      taskId: number;
      result: RawTestFileResult;
      memory?: WorkerMemoryReport;
    }
  | {
      type: 'collectFinished';
      taskId: number;
      result: CollectTaskResult;
      memory?: WorkerMemoryReport;
    }
  | {
      type: 'testEnvironmentFallback';
      fallback: TestEnvironmentModuleFallback;
    }
  | {
      type: 'fatal_error';
      error: TransportSerializedError;
    };

type RpcEnvelope = {
  [RPC_TAG]: true;
  payload: unknown;
};

type WorkerRequestEnvelope = {
  [WORKER_REQUEST_TAG]: true;
  request: WorkerRequest;
};

type WorkerResponseEnvelope = {
  [WORKER_RESPONSE_TAG]: true;
  response: WorkerResponse;
};

export type Envelope =
  WorkerRequestEnvelope | WorkerResponseEnvelope | RpcEnvelope;

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null;
};

export const wrapWorkerRequest = (
  request: WorkerRequest,
): WorkerRequestEnvelope => {
  return { [WORKER_REQUEST_TAG]: true, request };
};

export const wrapWorkerResponse = (
  response: WorkerResponse,
): WorkerResponseEnvelope => {
  return { [WORKER_RESPONSE_TAG]: true, response };
};

export const wrapRpc = (payload: unknown): RpcEnvelope => {
  return { [RPC_TAG]: true, payload };
};

export const isWorkerRequestEnvelope = (
  message: unknown,
): message is WorkerRequestEnvelope => {
  return isRecord(message) && message[WORKER_REQUEST_TAG] === true;
};

export const isWorkerResponseEnvelope = (
  message: unknown,
): message is WorkerResponseEnvelope => {
  return isRecord(message) && message[WORKER_RESPONSE_TAG] === true;
};

export const isRpcEnvelope = (message: unknown): message is RpcEnvelope => {
  return isRecord(message) && message[RPC_TAG] === true;
};

export const serializeError = (error: unknown): TransportSerializedError => {
  if (isError(error)) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
      cause: (error as Error & { cause?: unknown }).cause,
    };
  }
  if (typeof error === 'string') {
    return { message: error };
  }
  return { message: String(error) };
};

export const deserializeError = (data: TransportSerializedError): Error => {
  const error = new Error(data.message);
  if (data.name) {
    try {
      error.name = data.name;
    } catch {
      // ignore: some Error subclasses freeze name
    }
  }
  if (data.stack) {
    error.stack = data.stack;
  }
  if (data.cause !== undefined) {
    (error as Error & { cause?: unknown }).cause = data.cause;
  }
  return error;
};
