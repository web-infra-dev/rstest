import { afterEach, describe, expect, it, rstest } from '@rstest/core';
import { setRealTimers } from '@rstest/core/internal/browser-runtime';
import {
  DISPATCH_MESSAGE_TYPE,
  DISPATCH_NAMESPACE_RUNNER,
  DISPATCH_RESPONSE_TYPE,
  DISPATCH_RPC_REQUEST_TYPE,
  NO_RPC_TIMEOUT,
  SCREENSHOT_MISMATCH_ERROR_NAME,
} from '../src/protocol';

const loadModule = () => import('../src/client/dispatchTransport');

describe('dispatch transport', () => {
  afterEach(() => {
    rstest.unstubAllGlobals();
    rstest.resetModules();
  });

  it('builds a runner-namespace envelope with a unique request id', async () => {
    rstest.stubGlobal('window', { parent: {} });
    const { createRunnerLifecycleRequest } = await loadModule();

    const req = createRunnerLifecycleRequest('suite-start', { a: 1 });
    expect(req.namespace).toBe(DISPATCH_NAMESPACE_RUNNER);
    expect(req.method).toBe('suite-start');
    expect(req.args).toEqual({ a: 1 });
    expect(typeof req.requestId).toBe('string');
    expect(req.requestId.length).toBeGreaterThan(0);

    const req2 = createRunnerLifecycleRequest('case-start', undefined);
    expect(req2.requestId).not.toBe(req.requestId);
  });

  it('delivers fire-and-forget to the top-level dispatch bridge', async () => {
    const bridge = rstest.fn(() => Promise.resolve({ requestId: 'x' }));
    const win: any = { __rstest_dispatch_rpc__: bridge };
    win.parent = win;
    rstest.stubGlobal('window', win);

    const { createRunnerLifecycleRequest, sendDispatchRequest } =
      await loadModule();
    const req = createRunnerLifecycleRequest('file-ready', { f: 1 });
    const onError = rstest.fn();
    sendDispatchRequest(req, onError);

    expect(bridge).toHaveBeenCalledTimes(1);
    expect(bridge).toHaveBeenCalledWith(req);
    expect(onError).not.toHaveBeenCalled();
  });

  it('routes a rejecting bridge to onError without throwing', async () => {
    const failure = new Error('bridge boom');
    const bridge = rstest.fn(() => Promise.reject(failure));
    const win: any = { __rstest_dispatch_rpc__: bridge };
    win.parent = win;
    rstest.stubGlobal('window', win);

    const { createRunnerLifecycleRequest, sendDispatchRequest } =
      await loadModule();
    const onError = rstest.fn();
    expect(() =>
      sendDispatchRequest(
        createRunnerLifecycleRequest('case-start', null),
        onError,
      ),
    ).not.toThrow();

    await Promise.resolve();
    await Promise.resolve();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(failure);
  });

  it('reports a missing top-level bridge through onError', async () => {
    const win: any = { __rstest_dispatch_rpc__: undefined };
    win.parent = win;
    rstest.stubGlobal('window', win);

    const { createRunnerLifecycleRequest, sendDispatchRequest } =
      await loadModule();
    const onError = rstest.fn();
    sendDispatchRequest(
      createRunnerLifecycleRequest('suite-result', null),
      onError,
    );
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![0]).toBeInstanceOf(Error);
  });

  it('posts an identity envelope to the parent window in the iframe path', async () => {
    const postMessage = rstest.fn();
    rstest.stubGlobal('window', { parent: { postMessage } });

    const { adoptRunIdentity } = await import('../src/client/runIdentity');
    adoptRunIdentity('run-9');
    const { createRunnerLifecycleRequest, sendDispatchRequest } =
      await loadModule();
    const req = createRunnerLifecycleRequest('suite-start', { s: 1 });
    sendDispatchRequest(req);

    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith(
      {
        type: DISPATCH_MESSAGE_TYPE,
        payload: {
          runId: 'run-9',
          message: {
            type: DISPATCH_RPC_REQUEST_TYPE,
            payload: { ...req, runId: 'run-9' },
          },
        },
      },
      '*',
    );
  });

  it('does not time out disabled RPCs and rejects them when disposed', async () => {
    rstest.useFakeTimers();
    try {
      const listeners = new Map<string, (event: MessageEvent) => void>();
      const removeEventListener = rstest.fn((type: string) => {
        listeners.delete(type);
      });
      const win = {
        addEventListener: (
          type: string,
          handler: (event: MessageEvent) => void,
        ) => {
          listeners.set(type, handler);
        },
        removeEventListener,
        parent: { postMessage: rstest.fn() },
      };
      rstest.stubGlobal('window', win);

      const { dispatchRpc, disposeDispatchTransport } = await loadModule();
      const requestPromise = dispatchRpc<void>({
        requestId: 'rpc-1',
        request: {
          requestId: 'rpc-1',
          namespace: DISPATCH_NAMESPACE_RUNNER,
          method: 'file-ready',
          args: undefined,
        },
        timeoutMs: NO_RPC_TIMEOUT,
        timeoutMessage: 'should not time out',
        staleMessage: 'should not be stale',
      });

      await rstest.advanceTimersByTimeAsync(60_000);
      const disposed = new Error('transport closed');
      disposeDispatchTransport(disposed);

      await expect(requestPromise).rejects.toBe(disposed);
      expect(removeEventListener).toHaveBeenCalledWith(
        'message',
        expect.any(Function),
      );
    } finally {
      rstest.useRealTimers();
    }
  });

  it('keeps framework RPCs on a finite watchdog outside test execution', async () => {
    rstest.stubGlobal('window', {
      __RSTEST_BROWSER_OPTIONS__: { rpcTimeout: NO_RPC_TIMEOUT },
      parent: {},
    });
    const { getRpcTimeout, setRpcPhase } = await loadModule();

    setRpcPhase('framework');
    expect(getRpcTimeout()).toBe(30_000);
    expect(getRpcTimeout('framework')).toBe(30_000);

    setRpcPhase('test');
    expect(getRpcTimeout()).toBe(NO_RPC_TIMEOUT);
    expect(getRpcTimeout('framework')).toBe(30_000);
  });

  it.each([
    {
      name: 'top-level',
      setup: () => {
        const pending = new Map<string, (value: unknown) => void>();
        const win: any = {
          __rstest_dispatch_rpc__: rstest.fn(
            (req: { requestId: string }) =>
              new Promise((resolve) => {
                pending.set(req.requestId, resolve);
              }),
          ),
        };
        win.parent = win;
        rstest.stubGlobal('window', win);
        return (requestId: string, result: string) => {
          pending.get(requestId)?.({ requestId, result });
        };
      },
    },
    {
      name: 'iframe',
      setup: () => {
        const listeners = new Map<string, (event: MessageEvent) => void>();
        rstest.stubGlobal('window', {
          addEventListener: (
            type: string,
            handler: (event: MessageEvent) => void,
          ) => {
            listeners.set(type, handler);
          },
          removeEventListener: (type: string) => {
            listeners.delete(type);
          },
          parent: { postMessage: rstest.fn() },
        });
        return (requestId: string, result: string) => {
          listeners.get('message')?.({
            data: {
              type: DISPATCH_RESPONSE_TYPE,
              payload: { requestId, result },
            },
          } as MessageEvent);
        };
      },
    },
  ])(
    'keeps $name RPC timeouts on real timers when fake timers are enabled',
    async ({ name, setup }) => {
      setRealTimers();
      rstest.useFakeTimers();
      let dispose: (() => void) | undefined;
      try {
        const deliver = setup();
        const { dispatchRpc, disposeDispatchTransport } = await loadModule();
        dispose = disposeDispatchTransport;

        const dispatch = <T>(requestId: string, timeoutMs: number) =>
          dispatchRpc<T>({
            requestId,
            request: {
              requestId,
              namespace: DISPATCH_NAMESPACE_RUNNER,
              method: 'file-ready',
              args: undefined,
            },
            timeoutMs,
            timeoutMessage: `${name} timed out`,
            staleMessage: `${name} stale`,
          });

        const requestId = `rpc-${name}`;
        const requestPromise = dispatch<string>(requestId, 1_000);
        expect(rstest.getTimerCount()).toBe(0);
        await rstest.advanceTimersByTimeAsync(60_000);

        deliver(requestId, 'ok');
        await expect(requestPromise).resolves.toBe('ok');

        const timeoutPromise = dispatch<void>(`rpc-${name}-timeout`, 20);
        expect(rstest.getTimerCount()).toBe(0);
        await expect(timeoutPromise).rejects.toThrow(`${name} timed out`);
      } finally {
        dispose?.();
        rstest.useRealTimers();
      }
    },
  );

  it('uses the cached native crypto.randomUUID when tests spy on it', async () => {
    rstest.stubGlobal('window', { parent: {} });
    const { createRequestId } = await loadModule();

    const spy = rstest
      .spyOn(globalThis.crypto, 'randomUUID')
      .mockReturnValue('00000000-0000-0000-0000-000000000000');
    try {
      const first = createRequestId('rpc');
      const second = createRequestId('rpc');

      expect(first).not.toBe('00000000-0000-0000-0000-000000000000');
      expect(second).not.toBe('00000000-0000-0000-0000-000000000000');
      expect(second).not.toBe(first);

      // Re-importing after resetModules while the spy is active must still use
      // the native function captured onto globalThis.
      rstest.resetModules();
      const reloaded = await loadModule();
      const third = reloaded.createRequestId('rpc');
      expect(third).not.toBe('00000000-0000-0000-0000-000000000000');
      expect(third).not.toBe(first);
      expect(third).not.toBe(second);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    {
      name: 'top-level',
      setup: () => {
        const win: any = {
          __rstest_dispatch_rpc__: rstest.fn(
            async (req: { requestId: string }) => ({
              requestId: req.requestId,
              error: '',
            }),
          ),
        };
        win.parent = win;
        rstest.stubGlobal('window', win);
      },
    },
    {
      name: 'iframe',
      setup: () => {
        const listeners = new Map<string, (event: MessageEvent) => void>();
        rstest.stubGlobal('window', {
          addEventListener: (
            type: string,
            handler: (event: MessageEvent) => void,
          ) => {
            listeners.set(type, handler);
          },
          removeEventListener: (type: string) => {
            listeners.delete(type);
          },
          parent: {
            postMessage: rstest.fn((envelope: any) => {
              const requestId = envelope.payload.message.payload.requestId;
              queueMicrotask(() => {
                listeners.get('message')?.({
                  data: {
                    type: DISPATCH_RESPONSE_TYPE,
                    payload: { requestId, error: '' },
                  },
                } as MessageEvent);
              });
            }),
          },
        });
      },
    },
  ])(
    'rejects empty-string error responses on $name transport instead of resolving undefined',
    async ({ name, setup }) => {
      setup();
      const { dispatchRpc, disposeDispatchTransport } = await loadModule();
      try {
        await expect(
          dispatchRpc({
            requestId: `empty-err-${name}`,
            request: {
              requestId: `empty-err-${name}`,
              namespace: DISPATCH_NAMESPACE_RUNNER,
              method: 'file-ready',
              args: undefined,
            },
            timeoutMs: 1_000,
            timeoutMessage: 'timeout',
            staleMessage: 'stale',
          }),
        ).rejects.toBeInstanceOf(Error);
      } finally {
        disposeDispatchTransport();
      }
    },
  );

  it.each([
    {
      name: 'top-level',
      setup: (respond: (requestId: string) => Record<string, unknown>) => {
        const win: any = {
          __rstest_dispatch_rpc__: rstest.fn(
            async (req: { requestId: string }) => respond(req.requestId),
          ),
        };
        win.parent = win;
        rstest.stubGlobal('window', win);
      },
    },
    {
      name: 'iframe',
      setup: (respond: (requestId: string) => Record<string, unknown>) => {
        const listeners = new Map<string, (event: MessageEvent) => void>();
        rstest.stubGlobal('window', {
          addEventListener: (
            type: string,
            handler: (event: MessageEvent) => void,
          ) => {
            listeners.set(type, handler);
          },
          removeEventListener: (type: string) => {
            listeners.delete(type);
          },
          parent: {
            postMessage: rstest.fn((envelope: any) => {
              const requestId = envelope.payload.message.payload.requestId;
              queueMicrotask(() => {
                listeners.get('message')?.({
                  data: {
                    type: DISPATCH_RESPONSE_TYPE,
                    payload: respond(requestId),
                  },
                } as MessageEvent);
              });
            }),
          },
        });
      },
    },
  ])(
    'preserves errorName and screenshotComparisonId on $name transport error responses',
    async ({ name, setup }) => {
      setup((requestId) => {
        if (requestId.startsWith('mismatch-')) {
          return {
            requestId,
            error: 'pixel mismatch',
            errorName: SCREENSHOT_MISMATCH_ERROR_NAME,
            screenshotComparisonId: 'cmp-1',
          };
        }
        if (requestId.startsWith('generic-')) {
          return {
            requestId,
            error: 'generic failure',
          };
        }
        throw new Error(`Unexpected dispatch requestId: ${requestId}`);
      });
      const { dispatchRpc, disposeDispatchTransport } = await loadModule();
      const sendErrorRequest = (requestId: string) =>
        dispatchRpc({
          requestId,
          request: {
            requestId,
            namespace: DISPATCH_NAMESPACE_RUNNER,
            method: 'file-ready',
            args: undefined,
          },
          timeoutMs: 1_000,
          timeoutMessage: 'timeout',
          staleMessage: 'stale',
        });

      try {
        const mismatchError = await sendErrorRequest(`mismatch-${name}`).catch(
          (error: unknown) => error,
        );
        expect(mismatchError).toBeInstanceOf(Error);
        expect(mismatchError).toMatchObject({
          name: SCREENSHOT_MISMATCH_ERROR_NAME,
          message: 'pixel mismatch',
          screenshotComparisonId: 'cmp-1',
        });

        const genericError = await sendErrorRequest(`generic-${name}`).catch(
          (error: unknown) => error,
        );
        expect(genericError).toBeInstanceOf(Error);
        expect(genericError).toMatchObject({
          name: 'Error',
          message: 'generic failure',
        });
        expect(genericError).not.toHaveProperty('screenshotComparisonId');
      } finally {
        disposeDispatchTransport();
      }
    },
  );
});
