import { getRealTimers, toError } from '@rstest/core/internal/browser-runtime';
import type {
  BrowserDispatchRequest,
  BrowserDispatchResponse,
  RunnerEnvelope,
} from '../protocol';
import {
  DISPATCH_MESSAGE_TYPE,
  DISPATCH_NAMESPACE_RUNNER,
  DISPATCH_RESPONSE_TYPE,
  DISPATCH_RPC_BRIDGE_NAME,
  DISPATCH_RPC_REQUEST_TYPE,
  NO_RPC_TIMEOUT,
} from '../protocol';
import { getRunIdentity } from './runIdentity';

const FRAMEWORK_RPC_TIMEOUT_MS = 30_000;

type RpcPhase = 'framework' | 'test';

let rpcPhase: RpcPhase = 'framework';

export const setRpcPhase = (phase: RpcPhase): void => {
  rpcPhase = phase;
};

export const getRpcTimeout = (phase: RpcPhase = rpcPhase): number => {
  const configuredTimeout = window.__RSTEST_BROWSER_OPTIONS__?.rpcTimeout;
  if (configuredTimeout !== undefined && configuredTimeout > 0) {
    return configuredTimeout;
  }
  return phase === 'framework' ? FRAMEWORK_RPC_TIMEOUT_MS : NO_RPC_TIMEOUT;
};

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  staleMessage: string;
  timeoutId?: ReturnType<typeof setTimeout>;
};

const pendingRequests = new Map<string, PendingRequest>();

let requestIdCounter = 0;
let messageListenerInitialized = false;
let messageListener: ((event: MessageEvent) => void) | undefined;

const REAL_RANDOM_UUID_SYMBOL = Symbol.for('rstest.browser.realRandomUUID');

type RealRandomUUIDStore = typeof globalThis & {
  [REAL_RANDOM_UUID_SYMBOL]?: (() => string) | null;
};

/**
 * Capture the native `crypto.randomUUID` once onto `globalThis` via a shared
 * symbol so separate client bundles (`runner` and `index`) and
 * `rs.resetModules()` reloads keep using the original implementation even when
 * tests spy on or mock `crypto.randomUUID`.
 */
export const captureNativeRandomUUID = (): (() => string) | null => {
  const store = globalThis as RealRandomUUIDStore;
  if (!(REAL_RANDOM_UUID_SYMBOL in store)) {
    store[REAL_RANDOM_UUID_SYMBOL] =
      typeof globalThis.crypto?.randomUUID === 'function'
        ? globalThis.crypto.randomUUID.bind(globalThis.crypto)
        : null;
  }
  return store[REAL_RANDOM_UUID_SYMBOL] ?? null;
};

captureNativeRandomUUID();

export const createRequestId = (prefix: string): string => {
  const nativeRandomUUID = captureNativeRandomUUID();
  if (nativeRandomUUID) {
    return nativeRandomUUID();
  }

  requestIdCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${requestIdCounter.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
};

/**
 * Build a runner-lifecycle dispatch request.
 *
 * Lifecycle events (`file-ready`, `suite-start`, `suite-result`, `case-start`)
 * share the dispatch-rpc envelope but are delivered fire-and-forget via
 * {@link sendDispatchRequest}, so the request id only needs to be unique — it is
 * produced by the shared {@link createRequestId} factory rather than a bespoke
 * per-runner counter.
 */
export const createRunnerLifecycleRequest = (
  method: string,
  args: unknown,
): BrowserDispatchRequest => ({
  requestId: createRequestId('runner-lifecycle'),
  namespace: DISPATCH_NAMESPACE_RUNNER,
  method,
  args,
});

/**
 * Stamp the document's run identity on an outbound dispatch request. Applied
 * at the transport boundary so every namespace (runner lifecycle, browser,
 * snapshot) carries it uniformly — the headed host accepts a request iff this
 * names a live run. Headless routing ignores it (identity there is the
 * host-injected `runToken`).
 */
const stampRunIdentity = (
  request: BrowserDispatchRequest,
): BrowserDispatchRequest => {
  return { ...request, runId: getRunIdentity() };
};

const toEnvelopeMessage = (
  request: BrowserDispatchRequest,
): { type: typeof DISPATCH_MESSAGE_TYPE; payload: RunnerEnvelope } => {
  return {
    type: DISPATCH_MESSAGE_TYPE,
    payload: {
      runId: getRunIdentity(),
      message: {
        type: DISPATCH_RPC_REQUEST_TYPE,
        payload: request,
      },
    },
  };
};

/**
 * Deliver a dispatch request fire-and-forget.
 *
 * Unlike {@link dispatchRpc}, this never awaits, unwraps, id-matches, or times
 * out: the host echoes a response but the runner ignores it. Failures surface
 * only through the optional `onError` hook (debug logging at the call site),
 * keeping the hot test loop non-blocking.
 */
export const sendDispatchRequest = (
  request: BrowserDispatchRequest,
  onError?: (error: unknown) => void,
): void => {
  const stamped = stampRunIdentity(request);
  if (window.parent === window) {
    const dispatchBridge = window[DISPATCH_RPC_BRIDGE_NAME];
    if (!dispatchBridge) {
      onError?.(
        new Error('Dispatch RPC bridge is not available in top-level runner.'),
      );
      return;
    }
    void Promise.resolve(dispatchBridge(stamped)).catch((error: unknown) => {
      onError?.(error);
    });
    return;
  }

  window.parent.postMessage(toEnvelopeMessage(stamped), '*');
};

const isDispatchResponse = (
  value: unknown,
): value is BrowserDispatchResponse => {
  return (
    typeof value === 'object' &&
    value !== null &&
    'requestId' in value &&
    typeof (value as { requestId: unknown }).requestId === 'string'
  );
};

const takePendingRequest = (requestId: string): PendingRequest | undefined => {
  const pending = pendingRequests.get(requestId);
  if (!pending) {
    return undefined;
  }

  pendingRequests.delete(requestId);
  if (pending.timeoutId !== undefined) {
    getRealTimers().clearTimeout(pending.timeoutId);
  }
  return pending;
};

const rejectPendingRequest = (requestId: string, error: Error): void => {
  takePendingRequest(requestId)?.reject(error);
};

const createDispatchResponseError = (
  response: BrowserDispatchResponse,
): Error => {
  const error = new Error(response.error);
  if (response.errorName) {
    error.name = response.errorName;
  }
  if (response.screenshotComparisonId) {
    Object.assign(error, {
      screenshotComparisonId: response.screenshotComparisonId,
    });
  }
  return error;
};

const settlePendingRequest = (response: BrowserDispatchResponse): void => {
  const pending = takePendingRequest(response.requestId);
  if (!pending) {
    return;
  }

  if (response.stale) {
    pending.reject(new Error(pending.staleMessage));
    return;
  }
  if (response.error !== undefined) {
    pending.reject(createDispatchResponseError(response));
    return;
  }
  pending.resolve(response.result);
};

export const disposeDispatchTransport = (
  error: Error = new Error('Browser RPC transport disposed.'),
): void => {
  for (const requestId of pendingRequests.keys()) {
    rejectPendingRequest(requestId, error);
  }

  if (messageListenerInitialized && messageListener) {
    window.removeEventListener('message', messageListener);
  }
  messageListener = undefined;
  messageListenerInitialized = false;
};

const initMessageListener = (): void => {
  if (messageListenerInitialized) {
    return;
  }
  messageListenerInitialized = true;

  messageListener = (event: MessageEvent) => {
    if (event.data?.type === DISPATCH_RESPONSE_TYPE) {
      settlePendingRequest(event.data.payload as BrowserDispatchResponse);
    }
  };
  window.addEventListener('message', messageListener);
};

const unwrapDispatchBridgeResult = <T>(
  requestId: string,
  result: unknown,
  staleMessage: string,
): T => {
  if (!isDispatchResponse(result)) {
    throw new Error('Invalid dispatch bridge response payload.');
  }

  if (result.requestId !== requestId) {
    throw new Error(
      `Mismatched dispatch response id: expected ${requestId}, got ${result.requestId}`,
    );
  }
  if (result.stale) {
    throw new Error(staleMessage);
  }
  if (result.error !== undefined) {
    throw createDispatchResponseError(result);
  }
  return result.result as T;
};

export const dispatchRpc = <T>({
  requestId,
  request,
  timeoutMs,
  timeoutMessage,
  staleMessage,
}: {
  requestId: string;
  request: BrowserDispatchRequest;
  timeoutMs: number;
  timeoutMessage: string;
  staleMessage: string;
}): Promise<T> => {
  const stamped = stampRunIdentity(request);
  const isTopLevel = window.parent === window;
  const dispatchBridge = isTopLevel
    ? window[DISPATCH_RPC_BRIDGE_NAME]
    : undefined;

  if (isTopLevel && !dispatchBridge) {
    throw new Error(
      'Dispatch RPC bridge is not available in top-level runner.',
    );
  }
  if (!isTopLevel) {
    initMessageListener();
  }

  return new Promise<T>((resolve, reject) => {
    const pending: PendingRequest = {
      staleMessage,
      resolve: (value) => resolve(value as T),
      reject,
    };
    pendingRequests.set(requestId, pending);
    if (timeoutMs >= 0) {
      pending.timeoutId = getRealTimers().setTimeout(() => {
        rejectPendingRequest(requestId, new Error(timeoutMessage));
      }, timeoutMs);
    }

    if (dispatchBridge) {
      Promise.resolve()
        .then(() => dispatchBridge(stamped))
        .then((result) =>
          unwrapDispatchBridgeResult<T>(requestId, result, staleMessage),
        )
        .then((result) => {
          takePendingRequest(requestId)?.resolve(result);
        })
        .catch((error) => {
          rejectPendingRequest(requestId, toError(error));
        });
      return;
    }

    try {
      window.parent.postMessage(toEnvelopeMessage(stamped), '*');
    } catch (error) {
      rejectPendingRequest(requestId, toError(error));
    }
  });
};
