import {
  DISPATCH_MESSAGE_TYPE,
  DISPATCH_RESPONSE_TYPE,
  type ScreenshotComparison,
} from '@rstest/browser/protocol';
import type {
  BrowserDispatchRequest,
  BrowserDispatchResponse,
  HostRPC,
  RunnerEnvelope,
} from '../types';

type DispatchRpcHandler = Pick<HostRPC, 'dispatch'>;

const canPostMessage = (
  sourceWindow: MessageEventSource | null,
): sourceWindow is Window => {
  return (
    sourceWindow !== null &&
    typeof (sourceWindow as Window).postMessage === 'function'
  );
};

/**
 * Read a runner envelope off a postMessage event. Identity rides on the
 * envelope, beside the message — the container relays it and never derives
 * one of its own.
 */
export const readRunnerEnvelope = (
  event: MessageEvent,
): RunnerEnvelope | null => {
  if (event.data?.type !== DISPATCH_MESSAGE_TYPE) {
    return null;
  }
  const payload = event.data.payload as Partial<RunnerEnvelope> | undefined;
  if (
    typeof payload !== 'object' ||
    payload === null ||
    typeof payload.message !== 'object' ||
    payload.message === null ||
    typeof payload.message.type !== 'string'
  ) {
    return null;
  }
  return payload as RunnerEnvelope;
};

const toDispatchErrorResponse = (
  requestId: string,
  error: unknown,
): BrowserDispatchResponse => {
  return {
    requestId,
    error: error instanceof Error ? error.message : String(error),
  };
};

const getDispatchRequestId = (value: unknown): string => {
  if (
    typeof value === 'object' &&
    value !== null &&
    'requestId' in value &&
    typeof (value as { requestId: unknown }).requestId === 'string'
  ) {
    return (value as { requestId: string }).requestId;
  }
  return 'unknown-request';
};

const isDispatchRequest = (value: unknown): value is BrowserDispatchRequest => {
  return getDispatchRequestId(value) !== 'unknown-request';
};

export const forwardDispatchRpcRequest = async (
  rpc: DispatchRpcHandler | null | undefined,
  request: unknown,
  sourceWindow: MessageEventSource | null,
  comparisons?: Map<string, ScreenshotComparison>,
  targetOrigin?: string,
): Promise<void> => {
  // Container-side generic dispatch proxy:
  // runner iframe -> browser-ui -> host birpc dispatch(request).
  if (!canPostMessage(sourceWindow)) {
    return;
  }

  const replyOrigin =
    targetOrigin && targetOrigin !== 'null' ? targetOrigin : '*';
  const sendResponse = (response: BrowserDispatchResponse) => {
    sourceWindow.postMessage(
      { type: DISPATCH_RESPONSE_TYPE, payload: response },
      replyOrigin,
    );
  };

  if (!isDispatchRequest(request)) {
    sendResponse({
      requestId: getDispatchRequestId(request),
      error:
        'Invalid dispatch request payload: expected an object with string requestId.',
    });
    return;
  }

  if (!rpc) {
    sendResponse({
      requestId: request.requestId,
      error: 'Container RPC is not ready for dispatch.',
    });
    return;
  }

  try {
    const { screenshotComparison, ...response } = await rpc.dispatch(request);
    if (screenshotComparison && comparisons) {
      // Only the ID crosses back into the runner and its serialized test results.
      comparisons.set(response.requestId, screenshotComparison);
      response.screenshotComparisonId = response.requestId;
    }
    sendResponse(response);
  } catch (error) {
    sendResponse(toDispatchErrorResponse(request.requestId, error));
  }
};
