import { type BirpcReturn, createBirpc } from 'birpc';
import { useEffect, useRef, useState } from 'react';
import { createWebSocketUrl, RECONNECT_DELAYS } from '../core/runtime';
import type {
  BrowserHostConfig,
  ContainerRPC,
  HostRPC,
  TestFileInfo,
  VersionedTestFileSet,
} from '../types';
import type { ContainerWindow } from '../utils/constants';
import { logger } from '../utils/logger';

type RpcState = {
  rpc: BirpcReturn<HostRPC, ContainerRPC> | null;
  loading: boolean;
  connected: boolean;
};

// ============================================================================
// useRpc Hook - WebSocket connection with reconnect logic
// ============================================================================

export const useRpc = (
  setFileSet: (fileSet: VersionedTestFileSet) => void,
  wsPort: number | undefined,
  onReloadTestFile?: (
    testFile: string,
    runId: string,
    testNamePattern?: string,
  ) => Promise<void>,
  containerId?: string,
  wsToken?: string,
  onTestFilesSkipped?: (testFiles: string[]) => void,
  onTestFilesCancelled?: (testFiles: string[]) => void,
): RpcState => {
  const [rpc, setRpc] = useState<BirpcReturn<HostRPC, ContainerRPC> | null>(
    null,
  );
  const [loading, setLoading] = useState(true);
  const [connected, setConnected] = useState(false);

  // Use refs to avoid triggering reconnect on callback changes
  const setFileSetRef =
    useRef<(fileSet: VersionedTestFileSet) => void>(setFileSet);
  const onReloadTestFileRef = useRef(onReloadTestFile);
  const onTestFilesSkippedRef = useRef(onTestFilesSkipped);
  const onTestFilesCancelledRef = useRef(onTestFilesCancelled);
  // Track the current active WebSocket to handle StrictMode double-mount
  const activeWsRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    setFileSetRef.current = setFileSet;
  }, [setFileSet]);

  useEffect(() => {
    onReloadTestFileRef.current = onReloadTestFile;
  }, [onReloadTestFile]);

  useEffect(() => {
    onTestFilesSkippedRef.current = onTestFilesSkipped;
  }, [onTestFilesSkipped]);

  useEffect(() => {
    onTestFilesCancelledRef.current = onTestFilesCancelled;
  }, [onTestFilesCancelled]);

  useEffect(() => {
    if (!wsPort) {
      setLoading(false);
      return;
    }

    let ws: WebSocket | null = null;
    let birpc: BirpcReturn<HostRPC, ContainerRPC> | null = null;
    let reconnectAttempt = 0;
    let reconnectTimeoutId: ReturnType<typeof setTimeout> | null = null;
    let isMounted = true;

    const connect = () => {
      if (!isMounted) return;

      ws = new WebSocket(createWebSocketUrl(wsPort, containerId, wsToken));
      activeWsRef.current = ws;
      const messageHandlers = new WeakMap<
        (data: any) => void,
        (event: MessageEvent<string>) => void
      >();

      // The file set never moves backward within a connection: the initial
      // `getTestFiles()` response and the host's update pushes ride the same
      // socket, and whichever lands later must not overwrite a newer version
      // the other already applied. Scoped to the connection — not global —
      // because a relaunched host restarts its version space, and a baseline
      // carried across the reconnect would deadlock the resync.
      let lastAppliedVersion = -1;
      const applyFileSet = (fileSet: VersionedTestFileSet): void => {
        if (fileSet.version <= lastAppliedVersion) {
          return;
        }
        lastAppliedVersion = fileSet.version;
        setFileSetRef.current(fileSet);
      };

      const methods: ContainerRPC = {
        onTestFileUpdate(files: TestFileInfo[], version: number) {
          logger.debug(
            '[Container RPC] onTestFileUpdate called:',
            version,
            files,
          );
          applyFileSet({ files, version });
        },
        async reloadTestFile(
          testFile: string,
          runId: string,
          testNamePattern?: string,
        ) {
          logger.debug(
            '[Container RPC] reloadTestFile called:',
            testFile,
            runId,
            testNamePattern,
          );
          if (!onReloadTestFileRef.current) {
            throw new Error('reloadTestFile handler is not available');
          }
          return onReloadTestFileRef.current(testFile, runId, testNamePattern);
        },
        onHostConfigUpdate(config: BrowserHostConfig) {
          logger.debug('[Container RPC] onHostConfigUpdate called');
          // Mutate in place: the App and the iframe config postMessage hold
          // this object by reference, so runner iframes loaded after this
          // update spread the fresh values.
          const containerWindow = window as ContainerWindow;
          if (containerWindow.__RSTEST_BROWSER_OPTIONS__) {
            Object.assign(containerWindow.__RSTEST_BROWSER_OPTIONS__, config);
          } else {
            containerWindow.__RSTEST_BROWSER_OPTIONS__ = config;
          }
        },
        onTestFilesSkipped(testFiles: string[]) {
          logger.debug('[Container RPC] onTestFilesSkipped called:', testFiles);
          onTestFilesSkippedRef.current?.(testFiles);
        },
        onTestFilesCancelled(testFiles: string[]) {
          logger.debug(
            '[Container RPC] onTestFilesCancelled called:',
            testFiles,
          );
          onTestFilesCancelledRef.current?.(testFiles);
        },
      };

      ws.onopen = () => {
        if (!isMounted || !ws) return;

        logger.debug('[Container] WebSocket connected');
        reconnectAttempt = 0; // Reset reconnect counter on successful connection
        setConnected(true);

        birpc = createBirpc<HostRPC, ContainerRPC>(methods, {
          timeout: -1,
          post: (data) => {
            if (ws?.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify(data));
            }
          },
          on: (fn) => {
            if (!ws) return;
            const handler = (event: MessageEvent<string>) => {
              try {
                const data = JSON.parse(event.data);
                fn(data);
              } catch {
                // ignore invalid messages
              }
            };
            messageHandlers.set(fn, handler);
            ws.addEventListener('message', handler);
          },
          off: (fn) => {
            if (!ws) return;
            const handler = messageHandlers.get(fn);
            if (!handler) return;
            ws.removeEventListener('message', handler);
            messageHandlers.delete(fn);
          },
        });
        setRpc(birpc);

        // Fetch test files once connected
        birpc
          .getTestFiles()
          .then((fileSet) => {
            if (isMounted) {
              applyFileSet(fileSet);
              setLoading(false);
            }
          })
          .catch(() => {
            if (isMounted) {
              setLoading(false);
            }
          });
      };

      ws.onclose = () => {
        // Only handle close if this is still the active connection
        // This prevents race conditions in StrictMode where the old connection's
        // close event fires after a new connection has been established
        if (activeWsRef.current !== ws) {
          return;
        }

        if (!isMounted) return;

        logger.debug('[Container] WebSocket disconnected');
        birpc?.$close(new Error('Container WebSocket disconnected'));
        setRpc(null);
        setConnected(false);

        // Schedule reconnect with exponential backoff
        const delay =
          RECONNECT_DELAYS[
            Math.min(reconnectAttempt, RECONNECT_DELAYS.length - 1)
          ];
        logger.debug(
          `[Container] Reconnecting in ${delay}ms (attempt ${reconnectAttempt + 1})`,
        );
        reconnectAttempt++;

        reconnectTimeoutId = setTimeout(() => {
          if (isMounted) {
            connect();
          }
        }, delay);
      };

      ws.onerror = () => {
        if (!isMounted) return;
        logger.debug('[Container] WebSocket error');
        // onclose will be called after onerror, which handles reconnect
      };
    };

    connect();

    return () => {
      isMounted = false;
      if (reconnectTimeoutId) {
        clearTimeout(reconnectTimeoutId);
      }
      birpc?.$close(new Error('Container RPC disposed'));
      if (ws) {
        ws.close();
      }
    };
  }, [wsPort, containerId, wsToken]);

  return { rpc, loading, connected };
};
