import type { RawTestResult } from '@rstest/core/internal/browser-runtime';
import {
  DISPATCH_NAMESPACE_RUNNER,
  DISPATCH_RPC_REQUEST_TYPE,
  RSTEST_CONFIG_MESSAGE_TYPE,
  RSTEST_VIEWPORT_EVENT,
  type BrowserViewport,
  type BrowserViewportChange,
} from '@rstest/browser/protocol';
import { App as AntdApp, theme as antdTheme, ConfigProvider } from 'antd';
import React, {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import ReactDOM from 'react-dom/client';
import { flushSync } from 'react-dom';
import { EmptyPreviewOverlay } from './components/EmptyPreviewOverlay';
import { RunResults } from './components/RunResults';
import { PreviewHeader } from './components/PreviewHeader';
import { ResizablePanel, ResizablePanelGroup } from './components/Resizable';
import { SidebarHeader } from './components/SidebarHeader';
import { TestFilesHeader } from './components/TestFilesHeader';
import { TestFilesTree } from './components/TestFilesTree';
import { ViewportFrame } from './components/ViewportFrame';
import {
  buildCollectedCaseMap,
  projectCaseInfo,
  resetRunningCasesForFiles,
  upsertRunningCase,
} from './core/caseMap';
import { projectKey as toProjectKey, suiteKey } from './core/treeNodeKey';
import { forwardDispatchRpcRequest, readRunnerEnvelope } from './core/channel';
import { createFrameLeaseTable } from './core/frames';
import { createRunnerUrl, resolveRunnerBase } from './core/runtime';
import { useRpc } from './hooks/useRpc';
import type {
  BrowserDispatchRequest,
  BrowserHostConfig,
  TestCaseStartPayload,
  TestFileReadyPayload,
  TestSelection,
  ThemeMode,
  VersionedTestFileSet,
} from './types';
import type {
  CaseInfo,
  CaseStatus,
  ContainerWindow,
  FileState,
  TestStatus,
} from './utils/constants';
import { logger } from './utils/logger';
import {
  isPositiveFiniteSize,
  selectionFromConfig,
  type ViewportSelection,
} from './utils/viewport';
import { isDevicePreset } from './utils/viewportPresets';
import './index.css';

// ============================================================================
// Utility Functions
// ============================================================================

const getDisplayName = (testFile: string): string => {
  const parts = testFile.split('/');
  return parts[parts.length - 1] || testFile;
};

// ============================================================================
// App Component
// ============================================================================

const BrowserRunner: React.FC<{
  options: BrowserHostConfig;
  theme: ThemeMode;
  setTheme: (theme: ThemeMode) => void;
}> = ({ options, theme, setTheme }) => {
  const { token } = antdTheme.useToken();

  const [fileSet, setFileSet] = useState<VersionedTestFileSet>({
    files: [],
    version: 0,
  });
  const testFiles = fileSet.files;
  // Undefined follows failures automatically; null explicitly opens the run summary.
  const [inspection, setSelection] = useState<TestSelection | null>();
  const [view, setView] = useState<'results' | 'preview'>('results');
  const [grantedFile, setGrantedFile] = useState<string>();
  const [fileStates, setFileStates] = useState<Record<string, FileState>>({});
  const [caseMap, setCaseMap] = useState<
    Record<string, Record<string, CaseInfo>>
  >({});
  const [openFiles, setOpenFiles] = useState<string[]>([]);
  const [filterText, setFilterText] = useState<string>('');

  // Leases live in a ref, never in React state: the lease must be current at
  // the instant a `load` event fires, and a grant is a synchronous write
  // inside `handleReloadTestFile` — before any render, any navigation, or the
  // birpc reply. `bumpLeases` only schedules the re-render that lets the grant
  // reach the DOM.
  const leasesRef = useRef(createFrameLeaseTable());
  const [, bumpLeases] = useReducer((epoch: number) => epoch + 1, 0);

  const viewportStorageKey = useCallback(
    (projectName: string) => {
      const storageId =
        options.projects?.find((project) => project.name === projectName)
          ?.reportedName || projectName;
      // Keep key stable but reasonably unique per workspace and browser instance.
      let hash = 5381;
      for (let i = 0; i < options.rootPath.length; i++) {
        hash = (hash * 33) ^ options.rootPath.charCodeAt(i);
      }
      return `rstest-viewport:${(hash >>> 0).toString(16)}:${storageId}`;
    },
    [options.projects, options.rootPath],
  );

  const readStoredViewport = useCallback(
    (projectName: string): ViewportSelection | null => {
      try {
        const raw = localStorage.getItem(viewportStorageKey(projectName));
        if (!raw) return null;
        const parsed = JSON.parse(raw) as unknown;

        if (!parsed || typeof parsed !== 'object') return null;

        const mode = (parsed as any).mode;
        if (mode === 'full') {
          return { mode: 'full' };
        }
        if (mode === 'responsive') {
          const width = Number((parsed as any).width);
          const height = Number((parsed as any).height);
          return isPositiveFiniteSize(width, height)
            ? { mode: 'responsive', width, height }
            : null;
        }
        if (mode === 'preset') {
          const preset = (parsed as any).preset;
          const orientation = (parsed as any).orientation;
          if (
            isDevicePreset(preset) &&
            (orientation === 'portrait' || orientation === 'landscape')
          ) {
            return { mode: 'preset', preset, orientation };
          }
          return null;
        }

        return null;
      } catch {
        return null;
      }
    },
    [viewportStorageKey],
  );

  const writeStoredViewport = useCallback(
    (projectName: string, value: ViewportSelection) => {
      try {
        localStorage.setItem(
          viewportStorageKey(projectName),
          JSON.stringify(value),
        );
      } catch {
        // ignore
      }
    },
    [viewportStorageKey],
  );

  const [viewportByProject, setViewportByProject] = useState<
    Record<string, ViewportSelection>
  >(() => {
    const initial: Record<string, ViewportSelection> = {};
    for (const project of options.projects ?? []) {
      initial[project.name] =
        readStoredViewport(project.name) ??
        selectionFromConfig(project.viewport);
    }
    return initial;
  });

  const [testViewports, setTestViewports] = useState<
    Record<string, ViewportSelection>
  >({});
  useEffect(() => {
    const onViewport = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      // The host owns this payload; the DOM event type does not describe its shape.
      const { testPath, viewport } = event.detail as BrowserViewportChange;
      flushSync(() => {
        setTestViewports((previous) => {
          const next = { ...previous };
          if (viewport) {
            next[testPath] = { mode: 'responsive', ...viewport };
          } else {
            delete next[testPath];
          }
          return next;
        });
      });
    };
    window.addEventListener(RSTEST_VIEWPORT_EVENT, onViewport);
    return () => window.removeEventListener(RSTEST_VIEWPORT_EVENT, onViewport);
  }, []);

  useEffect(() => {
    setViewportByProject((prev) => {
      const next: Record<string, ViewportSelection> = { ...prev };
      for (const project of options.projects ?? []) {
        if (!next[project.name]) {
          next[project.name] =
            readStoredViewport(project.name) ??
            selectionFromConfig(project.viewport);
        }
      }
      return next;
    });
  }, [options.projects, readStoredViewport]);

  const markFileRunning = useCallback((file: string) => {
    setFileStates((prev) => ({ ...prev, [file]: { status: 'running' } }));
    setCaseMap((prev) => {
      const prevFile = prev[file] ?? {};
      const updatedCases: Record<string, CaseInfo> = {};
      for (const [key, caseInfo] of Object.entries(prevFile)) {
        updatedCases[key] = {
          ...caseInfo,
          status: 'running',
          errors: undefined,
          duration: undefined,
        };
      }
      return { ...prev, [file]: updatedCases };
    });
  }, []);

  const handleReloadTestFile = useCallback(
    async (testFile: string, runId: string, testNamePattern?: string) => {
      logger.debug(
        '[Container] Granting run',
        runId,
        'to',
        testFile,
        testNamePattern ?? '',
      );

      setTestViewports((previous) => {
        if (!previous[testFile]) return previous;
        const next = { ...previous };
        delete next[testFile];
        return next;
      });

      // The grant is SYNCHRONOUS and precedes the render that navigates: a
      // `load` firing at any later instant (the granted navigation, an HMR
      // full reload, a stray in-flight one) reads this lease and confers the
      // current identity on whatever document booted.
      leasesRef.current.grant(testFile, runId, testNamePattern);
      setGrantedFile(testFile);
      bumpLeases();

      markFileRunning(testFile);
    },
    [markFileRunning],
  );

  const handleTestFilesSkipped = useCallback((files: string[]) => {
    if (files.length === 0) {
      return;
    }
    setFileStates((prev) => {
      const next = { ...prev };
      for (const file of files) {
        next[file] = { status: 'skipped' };
      }
      return next;
    });
    setCaseMap((prev) => {
      const next = { ...prev };
      for (const file of files) {
        next[file] = {};
      }
      return next;
    });
  }, []);

  const handleTestFilesCancelled = useCallback((files: string[]) => {
    if (files.length === 0) {
      return;
    }
    leasesRef.current.release(files);
    // Commit synchronously before the RPC reply so cancelled runner iframes
    // unmount before the host starts a follow-up rerun.
    flushSync(() => {
      bumpLeases();
      setFileStates((prev) => {
        const next = { ...prev };
        for (const file of files) {
          if (next[file]?.status === 'running') {
            next[file] = { status: 'idle' };
          }
        }
        return next;
      });
      setCaseMap((prev) => resetRunningCasesForFiles(prev, files));
    });
  }, []);

  const containerId =
    options.containerId ??
    new URLSearchParams(window.location.search).get('containerId') ??
    undefined;

  const { rpc, loading, connected } = useRpc(
    setFileSet,
    options?.wsPort,
    handleReloadTestFile,
    containerId,
    options?.wsToken,
    handleTestFilesSkipped,
    handleTestFilesCancelled,
  );

  // Consolidated effect for handling testFiles changes
  // Handles fileStates, caseMap, openFiles initialization and cleanup
  useEffect(() => {
    setFileStates((prev) => {
      const next: Record<string, FileState> = {};
      for (const file of testFiles) {
        next[file.testPath] = prev[file.testPath] ?? { status: 'idle' };
      }
      return next;
    });

    // Update caseMap: preserve existing cases, initialize new files with empty object
    setCaseMap((prev) => {
      const next: Record<string, Record<string, CaseInfo>> = {};
      for (const file of testFiles) {
        next[file.testPath] = prev[file.testPath] ?? {};
      }
      return next;
    });

    // Drop leases whose file left the set; the host has already settled those
    // runs (`retainPaths` runs before the container is told), so this is pure
    // container-side cleanup.
    const testPaths = testFiles.map((f) => f.testPath);
    leasesRef.current.retain(testPaths);
    bumpLeases();
    setOpenFiles((prev) => prev.filter((file) => testPaths.includes(file)));

    setSelection((prev) => {
      return prev && !testPaths.includes(prev.file) ? undefined : prev;
    });
  }, [testFiles]);

  useEffect(() => {
    if (!rpc || !connected || fileSet.version === 0) {
      return;
    }

    // Runs after the commit for this version: every iframe for the set is in
    // the DOM, so the host may start granting runs against it.
    void rpc.onFrameSetReady(fileSet.version).catch((error) => {
      logger.debug('[Container RPC] Failed to notify frame set ready:', error);
    });
  }, [rpc, connected, fileSet]);

  const mapCaseStatus = useCallback(
    (status?: RawTestResult['status']): CaseStatus => {
      if (status === 'passed') return 'passed';
      if (status === 'failed') return 'failed';
      if (status === 'skipped' || status === 'todo') return 'skipped';
      return 'running';
    },
    [],
  );

  const upsertCase = useCallback(
    (filePath: string, payload: RawTestResult) => {
      // Project via the shared owner WITHOUT previousCase so the three-tier
      // filePath / location?? fallback collapses to the two-tier
      // `testPath || filePath` and bare `location` this path has always used.
      const next = projectCaseInfo({
        filePath,
        test: payload,
        status: mapCaseStatus(payload.status),
      });
      setCaseMap((prev) => {
        const prevFile = prev[filePath] ?? {};
        return {
          ...prev,
          [filePath]: {
            ...prevFile,
            [payload.testId]: next,
          },
        };
      });
    },
    [mapCaseStatus],
  );

  const syncCollectedCases = useCallback(
    (filePath: string, payload: TestFileReadyPayload) => {
      setCaseMap((prev) => {
        const prevFile = prev[filePath] ?? {};
        const nextFile = buildCollectedCaseMap({
          filePath,
          tests: payload.tests,
          previousCases: prevFile,
        });

        return {
          ...prev,
          [filePath]: nextFile,
        };
      });
    },
    [],
  );

  const syncStartedCase = useCallback(
    (filePath: string, payload: TestCaseStartPayload) => {
      setCaseMap((prev) => {
        const prevFile = prev[filePath] ?? {};

        return {
          ...prev,
          [filePath]: upsertRunningCase({
            filePath,
            test: payload,
            previousCases: prevFile,
          }),
        };
      });
    },
    [],
  );

  const handleRerunFile = useCallback(
    (file: string) => {
      setSelection({ file });
      if (rpc && connected) {
        void rpc.rerunTest(file);
      }
    },
    [rpc, connected],
  );

  const handleRerunTestCase = useCallback(
    (file: string, testNamePattern: string, caseId?: string) => {
      setSelection({ file, caseId });
      if (rpc && connected) {
        void rpc.rerunTest(file, testNamePattern);
      }
    },
    [rpc, connected],
  );

  const handleRerunAll = useCallback(() => {
    if (rpc && connected) {
      for (const file of testFiles) {
        void rpc.rerunTest(file.testPath);
      }
    }
  }, [testFiles, rpc, connected]);

  // Fire-and-forget relay of a runner message to the host's one dispatch
  // gate, stamped with the envelope's identity. The container adjudicates
  // nothing: whether the run is live is the host registry's question.
  const forwardCounterRef = useRef(0);
  const forwardRunnerMessage = useCallback(
    (runId: string | undefined, method: string, args: unknown): void => {
      if (!rpc) {
        return;
      }
      forwardCounterRef.current += 1;
      void rpc
        .dispatch({
          requestId: `container-runner-${forwardCounterRef.current}`,
          runId,
          namespace: DISPATCH_NAMESPACE_RUNNER,
          method,
          args,
        })
        .catch((error) => {
          logger.debug(
            '[Container] Failed to forward runner message:',
            method,
            error,
          );
        });
    },
    [rpc],
  );

  // Handle messages from test runner iframes
  useEffect(() => {
    const listener = (event: MessageEvent) => {
      const envelope = readRunnerEnvelope(event);
      if (!envelope) {
        return;
      }
      const message = envelope.message;

      if (message.type === DISPATCH_RPC_REQUEST_TYPE) {
        // Unified RPC path for snapshot and future runner-side capabilities.
        const dispatchRequest = message.payload as BrowserDispatchRequest;

        if (
          dispatchRequest.namespace === DISPATCH_NAMESPACE_RUNNER &&
          dispatchRequest.method === 'file-ready'
        ) {
          const payload = dispatchRequest.args as TestFileReadyPayload;

          if (
            typeof payload?.testPath === 'string' &&
            Array.isArray(payload.tests)
          ) {
            syncCollectedCases(payload.testPath, payload);
          }
        }

        if (
          dispatchRequest.namespace === DISPATCH_NAMESPACE_RUNNER &&
          dispatchRequest.method === 'case-start'
        ) {
          const payload = dispatchRequest.args as TestCaseStartPayload;

          if (typeof payload?.testPath === 'string' && payload.testId) {
            syncStartedCase(payload.testPath, payload);
          }
        }

        const file = dispatchRequest.target?.testFile;
        const lease = file ? leasesRef.current.get(file) : undefined;
        void forwardDispatchRpcRequest(
          rpc,
          dispatchRequest,
          event.source,
          lease && lease.runId === dispatchRequest.runId
            ? lease.comparisons
            : undefined,
        );
        return;
      }

      // UI projection first, then one uniform forward — the host's registry
      // decides staleness, so the projection here is display-optimistic.
      if (message.type === 'file-start') {
        const payload = message.payload as {
          testPath?: string;
          projectName?: string;
        };
        const testPath = payload.testPath;
        if (typeof testPath === 'string') {
          markFileRunning(testPath);
        }
      } else if (message.type === 'case-result') {
        const payload = message.payload;
        if (payload?.testPath) {
          upsertCase(payload.testPath, payload);
        }
      } else if (message.type === 'file-complete') {
        const payload = message.payload;
        const testPath = payload.testPath;
        if (typeof testPath === 'string') {
          let status: TestStatus = 'failed';
          if (payload.status === 'passed') {
            status = 'passed';
          } else if (
            payload.status === 'skipped' ||
            payload.status === 'todo'
          ) {
            status = 'skipped';
          }
          setFileStates((prev) => ({
            ...prev,
            [testPath]: {
              status,
              errors: payload.errors,
            },
          }));
          setCaseMap((prev) => {
            const newCases: Record<string, CaseInfo> = {};
            for (const result of payload.results ?? []) {
              if (result?.testId) {
                // Same shared projection, without previousCase: the file's
                // `testPath` is the two-tier filePath fallback, location stays
                // bare — byte-identical to the previous inline literal.
                newCases[result.testId] = projectCaseInfo({
                  filePath: testPath,
                  test: result,
                  status: mapCaseStatus(result.status),
                });
              }
            }
            return { ...prev, [testPath]: newCases };
          });
        }
      } else if (message.type === 'fatal') {
        const frame = Array.from(
          document.querySelectorAll<HTMLIFrameElement>(
            'iframe[data-test-file]',
          ),
        ).find((iframe) => iframe.contentWindow === event.source);
        const file = frame?.dataset.testFile;
        if (file) {
          setFileStates((prev) => ({
            ...prev,
            [file]: { status: 'failed', errors: [message.payload] },
          }));
        }
      }

      forwardRunnerMessage(
        envelope.runId,
        message.type,
        'payload' in message ? message.payload : undefined,
      );
    };
    window.addEventListener('message', listener);
    return () => window.removeEventListener('message', listener);
  }, [
    markFileRunning,
    upsertCase,
    mapCaseStatus,
    rpc,
    forwardRunnerMessage,
    syncCollectedCases,
    syncStartedCase,
  ]);

  // Computed values - case level statistics
  const caseCounts = useMemo(() => {
    const allCases = Object.values(caseMap).flatMap((cases) =>
      Object.values(cases),
    );
    return {
      idle: allCases.filter((c) => c.status === 'idle').length,
      running: allCases.filter((c) => c.status === 'running').length,
      passed: allCases.filter((c) => c.status === 'passed').length,
      failed: allCases.filter((c) => c.status === 'failed').length,
      skipped: allCases.filter((c) => c.status === 'skipped').length,
    };
  }, [caseMap]);

  const runningFile =
    grantedFile && fileStates[grantedFile]?.status === 'running'
      ? grantedFile
      : undefined;
  const failedFile = testFiles.find(
    (file) => fileStates[file.testPath]?.status === 'failed',
  );
  const failedCase =
    failedFile &&
    Object.values(caseMap[failedFile.testPath] ?? {}).find(
      (test) => test.status === 'failed',
    );
  const selection =
    inspection === undefined
      ? failedFile && { file: failedFile.testPath, caseId: failedCase?.id }
      : inspection;
  // Playwright needs the executing frame exposed for pointer actions and screenshots.
  const visibleView = runningFile ? 'preview' : view;
  const active = runningFile ?? selection?.file;
  const inspectedCase = selection?.caseId
    ? caseMap[selection.file]?.[selection.caseId]
    : undefined;

  useEffect(() => {
    if (!inspectedCase) return;
    const file = testFiles.find((entry) => entry.testPath === selection?.file);
    if (!file) return;
    const ancestors = [file.testPath];
    if (testFiles.some((entry) => entry.projectName !== file.projectName)) {
      ancestors.push(toProjectKey(file.projectName));
    }
    for (let i = 1; i <= inspectedCase.parentNames.length; i++) {
      ancestors.push(
        suiteKey(file.testPath, inspectedCase.parentNames.slice(0, i)),
      );
    }
    setOpenFiles((previous) =>
      ancestors.every((key) => previous.includes(key))
        ? previous
        : [...new Set([...previous, ...ancestors])],
    );
  }, [inspectedCase, selection?.file, testFiles]);

  // Collect all expandable node keys for expand/collapse all functionality
  const allExpandableKeys = useMemo(() => {
    const keys: string[] = [];

    // Get unique project names
    const projectNames = [...new Set(testFiles.map((f) => f.projectName))];
    const hasMultipleProjects = projectNames.length > 1;

    // Add project keys if multiple projects
    if (hasMultipleProjects) {
      for (const projectName of projectNames) {
        keys.push(toProjectKey(projectName));
      }
    }

    // Add file keys and suite keys
    for (const file of testFiles) {
      const filePath = file.testPath;
      keys.push(filePath);

      // Enumerate every ancestor suite key straight from each case's
      // parentNames array — via the shared grammar, never a join→split
      // round-trip — so the keys match the producer byte-for-byte even when a
      // suite name itself contains a literal '::'.
      const cases = Object.values(caseMap[filePath] ?? {});
      for (const testCase of cases) {
        const { parentNames } = testCase;
        for (let i = 1; i <= parentNames.length; i++) {
          keys.push(suiteKey(filePath, parentNames.slice(0, i)));
        }
      }
    }

    return [...new Set(keys)]; // Deduplicate
  }, [testFiles, caseMap]);

  // Generate instance-specific storage key for split position
  const projectKey =
    options.projects?.[0]?.reportedName ||
    options.projects?.[0]?.name ||
    options.rootPath.split('/').filter(Boolean).pop() ||
    'default';
  const splitStorageKey = `rstest-split-${projectKey}`;

  const projectDefaults = useMemo(() => {
    const map = new Map<string, BrowserViewport | undefined>();
    for (const p of options.projects ?? []) {
      map.set(p.name, p.viewport);
    }
    return map;
  }, [options.projects]);

  const activeProjectName = useMemo(() => {
    if (!active) {
      return options.projects?.[0]?.name;
    }
    const entry = testFiles.find((f) => f.testPath === active);
    return entry?.projectName ?? options.projects?.[0]?.name;
  }, [active, testFiles, options.projects]);

  const activeViewport = useMemo<ViewportSelection>(() => {
    if (active && testViewports[active]) return testViewports[active];
    if (!activeProjectName) {
      return selectionFromConfig(undefined);
    }
    return (
      viewportByProject[activeProjectName] ??
      selectionFromConfig(projectDefaults.get(activeProjectName))
    );
  }, [
    active,
    testViewports,
    activeProjectName,
    viewportByProject,
    projectDefaults,
  ]);

  const handleViewportChange = useCallback(
    (next: ViewportSelection) => {
      if (!activeProjectName) return;
      writeStoredViewport(activeProjectName, next);
      setViewportByProject((prev) => ({ ...prev, [activeProjectName]: next }));
    },
    [activeProjectName, writeStoredViewport],
  );

  const handleResponsiveResize = useCallback(
    (projectName: string, size: { width: number; height: number }) => {
      setViewportByProject((prev) => {
        const current = prev[projectName];
        if (!current || current.mode !== 'responsive') {
          return prev;
        }

        if (current.width === size.width && current.height === size.height) {
          return prev;
        }

        const next: ViewportSelection = {
          mode: 'responsive',
          width: size.width,
          height: size.height,
        };
        writeStoredViewport(projectName, next);
        return { ...prev, [projectName]: next };
      });
    },
    [writeStoredViewport],
  );

  return (
    <div className="m-0 h-screen w-full overflow-hidden bg-(--background) p-0 text-(--foreground)">
      <ResizablePanelGroup
        direction="horizontal"
        className="rstest-splitter h-full w-full"
        autoSaveId={splitStorageKey}
      >
        <ResizablePanel defaultSize={28} minSize={18} maxSize={48}>
          <div className="flex h-full flex-col overflow-hidden bg-(--surface)">
            <SidebarHeader
              theme={theme}
              onThemeToggle={setTheme}
              isConnected={connected}
              token={token}
              counts={caseCounts}
              instanceLabel={options.projects?.[0]?.reportedName}
            />

            <TestFilesHeader
              filterText={filterText}
              onFilterChange={setFilterText}
              isAllExpanded={
                allExpandableKeys.length > 0 &&
                allExpandableKeys.every((key) => openFiles.includes(key))
              }
              onToggleExpandAll={() => {
                const isAllExpanded =
                  allExpandableKeys.length > 0 &&
                  allExpandableKeys.every((key) => openFiles.includes(key));
                if (isAllExpanded) {
                  setOpenFiles([]);
                } else {
                  setOpenFiles(allExpandableKeys);
                }
              }}
              onRerun={connected ? handleRerunAll : undefined}
              counts={caseCounts}
              isRunning={Boolean(runningFile)}
            />

            <div className="flex-1 overflow-x-hidden overflow-y-auto p-2">
              <TestFilesTree
                testFiles={testFiles}
                fileStates={fileStates}
                caseMap={caseMap}
                rootPath={options.rootPath}
                projects={options.projects}
                loading={loading}
                connected={connected}
                openFiles={openFiles}
                selection={selection ?? null}
                selectedCase={inspectedCase}
                filterText={filterText}
                onExpandChange={setOpenFiles}
                onSelect={setSelection}
                onRerunFile={handleRerunFile}
                onRerunTestCase={handleRerunTestCase}
              />
            </div>
          </div>
        </ResizablePanel>

        <ResizablePanel defaultSize={72} minSize={40}>
          <div className="flex h-full flex-col overflow-hidden bg-(--background)">
            <PreviewHeader
              token={token}
              activeFile={active ?? undefined}
              rootPath={options.rootPath}
              status={
                active ? (fileStates[active]?.status ?? 'idle') : undefined
              }
              view={visibleView}
              running={Boolean(runningFile)}
              hasFiles={testFiles.length > 0}
              onViewChange={(next) => {
                if (next === 'preview' && !selection && testFiles[0]) {
                  setSelection({ file: testFiles[0].testPath });
                } else {
                  setSelection(selection ?? null);
                }
                setView(next);
              }}
              viewport={
                visibleView === 'preview' && activeProjectName
                  ? activeViewport
                  : undefined
              }
              onViewportChange={
                activeProjectName ? handleViewportChange : undefined
              }
            />

            {visibleView === 'results' && (
              <RunResults
                testFiles={testFiles}
                rootPath={options.rootPath}
                fileStates={fileStates}
                caseMap={caseMap}
                counts={caseCounts}
                file={active}
                selectedCase={inspectedCase}
                comparisons={
                  active
                    ? leasesRef.current.get(active)?.comparisons
                    : undefined
                }
                onSelect={setSelection}
                onRerunAll={connected ? handleRerunAll : undefined}
                onRerunFile={connected ? handleRerunFile : undefined}
                onRerunTestCase={connected ? handleRerunTestCase : undefined}
                onOpenPreview={(targetFile) => {
                  if (targetFile) {
                    setSelection({
                      file: targetFile,
                      caseId:
                        selection?.file === targetFile
                          ? selection.caseId
                          : undefined,
                    });
                  }
                  setView('preview');
                }}
              />
            )}
            <div
              className={
                visibleView === 'preview'
                  ? 'relative min-h-0 flex-1 overflow-auto bg-(--background)'
                  : 'hidden'
              }
            >
              {!active && (
                <EmptyPreviewOverlay message="Select a test file on the left to view its run output" />
              )}
              {testFiles.map((fileInfo) =>
                (() => {
                  const isActive = fileInfo.testPath === active;
                  // Reading the ref during render is safe here: every lease
                  // mutation calls `bumpLeases`, so this render is never behind
                  // the table.
                  const lease = leasesRef.current.get(fileInfo.testPath);
                  const renderedBoot = lease?.boot ?? 0;
                  const selection =
                    testViewports[fileInfo.testPath] ??
                    viewportByProject[fileInfo.projectName] ??
                    selectionFromConfig(
                      projectDefaults.get(fileInfo.projectName),
                    );
                  const onLoad = (
                    event: React.SyntheticEvent<HTMLIFrameElement>,
                  ) => {
                    // Confer the frame's CURRENT lease on whatever document
                    // just booted — the granted navigation and an HMR full
                    // reload alike. The lease ref was written synchronously at
                    // grant, so it can never be behind this event; a document
                    // in a frame with no lease is told nothing and stays
                    // silent.
                    const currentLease = leasesRef.current.get(
                      fileInfo.testPath,
                    );
                    if (!currentLease) {
                      return;
                    }
                    // A grant bumps `boot` and re-keys the iframe, but the ref
                    // write and the re-key commit are not atomic: a load event
                    // queued by the SUPERSEDED browsing context can run in
                    // between. Only the context whose key encodes the current
                    // boot may adopt the lease — the doomed one stays silent
                    // and is unmounted at commit.
                    if (currentLease.boot !== renderedBoot) {
                      return;
                    }
                    const {
                      wsPort: _wsPort,
                      wsToken: _wsToken,
                      ...runnerOptions
                    } = options;
                    event.currentTarget.contentWindow?.postMessage(
                      {
                        type: RSTEST_CONFIG_MESSAGE_TYPE,
                        payload: {
                          ...runnerOptions,
                          testFile: fileInfo.testPath,
                          // Frames resolve their `(project, instance)` runtime
                          // row through both ids.
                          ...(fileInfo.instanceName === undefined
                            ? {}
                            : { instanceName: fileInfo.instanceName }),
                          runId: currentLease.runId,
                        },
                      },
                      '*',
                    );
                  };

                  return (
                    <div
                      key={fileInfo.testPath}
                      className="h-full w-full"
                      style={{ display: isActive ? 'block' : 'none' }}
                    >
                      <ViewportFrame
                        token={token}
                        selection={selection}
                        active={isActive}
                        onResponsiveResize={
                          selection.mode === 'responsive' &&
                          !testViewports[fileInfo.testPath]
                            ? (nextSize) =>
                                handleResponsiveResize(
                                  fileInfo.projectName,
                                  nextSize,
                                )
                            : undefined
                        }
                        data-testid={
                          selection.mode === 'responsive'
                            ? 'viewport-resizer'
                            : undefined
                        }
                        data-test-project={fileInfo.projectName}
                        data-test-file={fileInfo.testPath}
                      >
                        <iframe
                          // The boot counter in the key mounts a FRESH
                          // browsing context per grant: no document from a
                          // previous run can survive into this one, so "two
                          // documents, one run" is unrepresentable.
                          key={`${fileInfo.testPath}#${renderedBoot}`}
                          data-test-file={fileInfo.testPath}
                          data-test-project={fileInfo.projectName}
                          title={`Test runner for ${getDisplayName(fileInfo.testPath)}`}
                          src={
                            lease
                              ? createRunnerUrl(
                                  fileInfo.testPath,
                                  resolveRunnerBase(
                                    options,
                                    fileInfo.projectName,
                                  ),
                                  lease.testNamePattern,
                                )
                              : 'about:blank'
                          }
                          className="block h-full w-full border-0"
                          style={{ background: token.colorBgContainer }}
                          onLoad={onLoad}
                        />
                      </ViewportFrame>
                    </div>
                  );
                })(),
              )}
            </div>
          </div>
        </ResizablePanel>
      </ResizablePanelGroup>
    </div>
  );
};

const App: React.FC = () => {
  const options = (window as ContainerWindow).__RSTEST_BROWSER_OPTIONS__;
  const [themeMode, setThemeMode] = useState<ThemeMode>('dark');
  const [systemTheme, setSystemTheme] = useState<'dark' | 'light'>('dark');

  useEffect(() => {
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    const handler = (e: MediaQueryListEvent) =>
      setSystemTheme(e.matches ? 'dark' : 'light');
    setSystemTheme(query.matches ? 'dark' : 'light');
    query.addEventListener('change', handler);
    return () => query.removeEventListener('change', handler);
  }, []);

  useEffect(() => {
    try {
      const stored = window.localStorage.getItem('rstest-theme');
      if (stored === 'light' || stored === 'dark' || stored === 'system') {
        setThemeMode(stored as ThemeMode);
      }
    } catch {
      // ignore
    }
  }, []);

  const theme = themeMode === 'system' ? systemTheme : themeMode;

  useEffect(() => {
    document.body.dataset.theme = theme;
    try {
      window.localStorage.setItem('rstest-theme', themeMode);
    } catch {
      // ignore
    }
  }, [theme, themeMode]);

  if (!options) {
    return (
      <div className="flex h-screen w-full items-center justify-center bg-zinc-950 text-white">
        Missing browser options
      </div>
    );
  }

  const isDark = theme === 'dark';
  const instanceLabel =
    options.projects?.[0]?.reportedName ||
    options.projects?.[0]?.name ||
    options.rootPath.split('/').filter(Boolean).pop() ||
    'rstest';

  useEffect(() => {
    document.title = `${instanceLabel} [RSTEST BROWSER]`;
  }, [instanceLabel]);

  return (
    <ConfigProvider
      componentSize="small"
      theme={{
        algorithm: isDark
          ? antdTheme.darkAlgorithm
          : antdTheme.defaultAlgorithm,
        token: {
          fontFamily: '"Inter",system-ui,-apple-system,"Segoe UI",sans-serif',
          fontFamilyCode:
            '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
          colorInfo: isDark ? '#3b82f6' : '#2563eb',
          colorPrimary: isDark ? '#3b82f6' : '#2563eb',
          colorSuccess: isDark ? '#22c55e' : '#16a34a',
          colorError: isDark ? '#ef4444' : '#dc2626',
          colorWarning: isDark ? '#f59e0b' : '#d97706',
          colorBgBase: isDark ? '#09090b' : '#ffffff',
          colorBgContainer: isDark ? '#111114' : '#ffffff',
          colorBgElevated: isDark ? '#18181c' : '#ffffff',
          colorBgLayout: isDark ? '#09090b' : '#fafafa',
          colorBorder: isDark ? '#232329' : '#e4e4e7',
          colorBorderSecondary: isDark ? '#1c1c22' : '#f0f0f2',
          colorText: isDark ? '#f4f4f5' : '#09090b',
          colorTextSecondary: isDark ? '#a1a1aa' : '#52525b',
          colorTextDescription: isDark ? '#8a8a96' : '#71717a',
          controlItemBgHover: isDark
            ? 'rgba(255, 255, 255, 0.055)'
            : 'rgba(9, 9, 11, 0.045)',
          controlItemBgActive: isDark
            ? 'rgba(59, 130, 246, 0.16)'
            : 'rgba(37, 99, 235, 0.09)',
          borderRadius: 6,
        },
        components: {
          Tree: {
            titleHeight: 26,
            switcherSize: 14,
            indentSize: 14,
            controlInteractiveSize: 14,
            paddingXS: 2,
            nodeHoverBg: 'transparent',
            nodeSelectedBg: 'transparent',
            nodeSelectedColor: isDark ? '#f4f4f5' : '#09090b',
          },
          Splitter: {
            splitBarSize: 1,
            splitTriggerSize: 6,
            splitBarDraggableSize: 0,
          },
          Tooltip: {
            colorBgSpotlight: isDark ? '#27272a' : '#18181b',
            fontSize: 12,
          },
        },
      }}
    >
      <AntdApp>
        <BrowserRunner
          options={options}
          theme={themeMode}
          setTheme={setThemeMode}
        />
      </AntdApp>
    </ConfigProvider>
  );
};

// ============================================================================
// Mount
// ============================================================================

const mount = () => {
  const rootElement = document.getElementById('root');
  if (!rootElement) {
    return;
  }
  const root = ReactDOM.createRoot(rootElement);
  root.render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
};

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', mount);
} else {
  mount();
}
