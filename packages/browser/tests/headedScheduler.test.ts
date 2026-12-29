import { describe, expect, it, rstest } from '@rstest/core';
import {
  FIXTURE_CLEANUP_TIMEOUT_MS,
  type RawTestFileResult,
} from '@rstest/core/internal/browser';
import { SnapshotManager } from '@vitest/snapshot/manager';
import type { BrowserRuntime } from '../src/browserRsbuild';
import { createConcurrencyLimiter } from '../src/concurrencyLimiter';
import type { HostRpcMethods } from '../src/containerRpc';
import { HostDispatchRouter } from '../src/dispatchRouter';
import { createHeadedRunRegistry } from '../src/headedRunRegistry';
import {
  claimHeadedCycleScope,
  createHeadedScheduler,
} from '../src/headedScheduler';
import type { FatalPayload } from '../src/hostPayloads';
import type { BrowserProjectRuntime } from '../src/protocol';
import {
  DISPATCH_NAMESPACE_FILE_CLEANUP,
  DISPATCH_NAMESPACE_RUNNER,
} from '../src/protocol';
import type {
  BrowserProviderContext,
  BrowserProviderPage,
} from '../src/providers';
import { closeSecondaryPages } from '../src/schedulerSeam';

describe('claimHeadedCycleScope', () => {
  const testFile = (testPath: string) => ({
    testPath,
    projectName: 'browser',
  });

  it('claims only the patterns of the paths in its own scope', () => {
    // The race the per-file map exists for: a rebuild cycle for one file is
    // dequeued while a click on another is still waiting for the cycle it
    // signalled. The rebuild must not run with — or swallow — that pattern.
    const patterns = new Map([
      ['/a.test.ts', 'sums'],
      ['/b.test.ts', 'renders'],
    ]);
    const currentTestFiles = [testFile('/a.test.ts'), testFile('/b.test.ts')];

    const scope = claimHeadedCycleScope(
      ['/a.test.ts'],
      currentTestFiles,
      patterns,
    );

    expect(scope).toEqual([
      { file: currentTestFiles[0], testNamePattern: 'sums' },
    ]);
    expect([...patterns]).toEqual([['/b.test.ts', 'renders']]);
  });

  it('consumes a pattern once, so a later cycle runs the whole file', () => {
    const patterns = new Map([['/a.test.ts', 'sums']]);
    const currentTestFiles = [testFile('/a.test.ts')];

    const claimed = claimHeadedCycleScope(
      ['/a.test.ts'],
      currentTestFiles,
      patterns,
    );
    const afterwards = claimHeadedCycleScope(
      ['/a.test.ts'],
      currentTestFiles,
      patterns,
    );

    expect(claimed[0]!.testNamePattern).toBe('sums');
    expect(afterwards[0]!.testNamePattern).toBeUndefined();
  });

  it('skips a path the file set no longer has and keeps every live one', () => {
    // A queued scope goes stale when a later trigger rebuilds the file set
    // without one of its files. Skipping is what the headless twin does;
    // failing the cycle would take the surviving files down with it.
    const currentTestFiles = [testFile('/a.test.ts'), testFile('/c.test.ts')];

    const scope = claimHeadedCycleScope(
      ['/a.test.ts', '/deleted.test.ts', '/c.test.ts'],
      currentTestFiles,
      new Map(),
    );

    expect(scope.map(({ file }) => file.testPath)).toEqual([
      '/a.test.ts',
      '/c.test.ts',
    ]);
  });

  it('leaves a skipped path’s pattern for whichever cycle runs the file', () => {
    // The file set can be rebuilt back — the click's pattern is only spent when
    // a cycle actually carries the file. Consuming it on the way past would turn
    // the user's single-test click into a full-file rerun, silently.
    const patterns = new Map([['/a.test.ts', 'sums']]);

    const skipped = claimHeadedCycleScope(['/a.test.ts'], [], patterns);
    const later = claimHeadedCycleScope(
      ['/a.test.ts'],
      [testFile('/a.test.ts')],
      patterns,
    );

    expect(skipped).toEqual([]);
    expect(later[0]!.testNamePattern).toBe('sums');
  });

  it('normalizes the scope paths before matching files and patterns', () => {
    // The scope arrives from core's cycle options while the file set and the
    // pattern map are keyed on normalized paths.
    const patterns = new Map([['/a.test.ts', 'sums']]);
    const currentTestFiles = [testFile('/a.test.ts')];

    const scope = claimHeadedCycleScope(
      ['/tests/../a.test.ts'],
      currentTestFiles,
      patterns,
    );

    expect(scope).toEqual([
      { file: currentTestFiles[0], testNamePattern: 'sums' },
    ]);
  });
});

describe('createHeadedScheduler', () => {
  const createSchedulerHarness = ({
    bail = 0,
    files,
    contexts,
    fileLimiter,
    v8Coverage,
    completeAs,
    onReload,
    onFatal,
    notifySkipped,
    notifyCancelled,
    onUpdateHostConfig,
    isConnected = false,
    onNotifyTestFileUpdate,
  }: {
    bail?: number;
    files: string[];
    contexts?: BrowserProviderContext[];
    fileLimiter?: ReturnType<typeof createConcurrencyLimiter>;
    v8Coverage?: { start: () => Promise<void>; take: () => Promise<unknown> };
    completeAs?: () => 'passed' | 'failed';
    onReload?: (testPath: string, runId: string) => void;
    onFatal?: (payload: FatalPayload) => Promise<void>;
    notifySkipped?: () => Promise<void>;
    notifyCancelled?: (testFiles: string[]) => Promise<void>;
    onUpdateHostConfig?: () => Promise<void>;
    isConnected?: boolean;
    onNotifyTestFileUpdate?: (
      testFiles: { testPath: string; projectName: string }[],
      version: number,
    ) => Promise<void>;
  }) => {
    let failedCount = 0;
    let contextIndex = 0;
    let hostMethods: HostRpcMethods | undefined;
    const hostReady = Promise.withResolvers<HostRpcMethods>();
    const reloaded: string[] = [];
    const skipped: string[][] = [];
    const cancelled: string[][] = [];
    const completed: RawTestFileResult[] = [];
    const abortHandlers: Array<() => void> = [];
    const fatalErrorRef: { current: Error | null } = { current: null };
    const onComplete = async (payload: RawTestFileResult) => {
      completed.push(payload);
      if (payload.status === 'failed') failedCount += 1;
    };
    const dispatch = (
      method: string,
      runId: string,
      args: unknown,
      requestId = `req-${runId}`,
      namespace = DISPATCH_NAMESPACE_RUNNER,
    ) => {
      if (!hostMethods) throw new Error('Expected headed RPC methods');
      return hostMethods.dispatch({
        namespace,
        method,
        requestId,
        runId,
        args,
      });
    };

    const start = () =>
      createHeadedScheduler({
        context: {
          rootPath: '/project',
          normalizedConfig: { bail, name: 'browser' },
          snapshotManager: new SnapshotManager({ updateSnapshot: 'none' }),
          stateManager: { getCountOfFailedTests: () => failedCount },
        },
        runtime: {
          launchPool: {
            acquire: async () => ({
              browser: { newContext: async () => contexts?.[contextIndex++] },
              release: () => {},
            }),
          },
          containerServer: { origin: 'http://localhost:3000' },
          wss: {},
          wsPort: 4000,
          wsToken: 'test-ws-token',
          setContainerOptions: () => {},
          rpcHub: {
            register: (_id: string, methods: HostRpcMethods) => {
              hostMethods = methods;
              hostReady.resolve(methods);
              return {
                isConnected,
                reloadTestFile: async (testPath: string, runId: string) => {
                  reloaded.push(testPath);
                  onReload?.(testPath, runId);
                  if (completeAs) {
                    void dispatch('file-complete', runId, {
                      testId: `file:${testPath}`,
                      status: completeAs(),
                      name: '',
                      testPath,
                      project: 'browser',
                      results: [],
                    } satisfies RawTestFileResult);
                  }
                },
                notifyTestFileUpdate: async (
                  testFiles: { testPath: string; projectName: string }[],
                  version: number,
                ) => {
                  await onNotifyTestFileUpdate?.(testFiles, version);
                },
                notifyTestFilesSkipped: async (testFiles: string[]) => {
                  skipped.push(testFiles);
                  await notifySkipped?.();
                },
                notifyTestFilesCancelled: async (testFiles: string[]) => {
                  cancelled.push(testFiles);
                  await notifyCancelled?.(testFiles);
                },
                updateHostConfig: async () => {
                  await onUpdateHostConfig?.();
                },
              };
            },
          },
          watchState: {
            lastTestFiles: [],
            headedContainers: contexts
              ? new Map()
              : new Map([
                  [
                    'browser',
                    {
                      runs: createHeadedRunRegistry(),
                      fileSetVersion: 0,
                      page: {} as BrowserProviderPage,
                      context: {
                        pages: () => [],
                      } as unknown as BrowserProviderContext,
                    },
                  ],
                ]),
          },
        } as unknown as BrowserRuntime,
        headedRow: {
          name: 'browser',
          browserName: 'chromium',
          instanceName: 'chromium',
          reportedName: 'browser',
          headless: false,
          environmentName: 'browser',
          projectRoot: '/project',
          screenshotFailures: false,
          providerOptions: {},
          launchKey: 'headed-launch',
          runtimeConfig: {} as BrowserProjectRuntime['runtimeConfig'],
        },
        fileLimiter,
        allTestFiles: files.map((testPath) => ({
          testPath,
          projectName: 'browser',
        })),
        hostOptions: {
          rootPath: '/project',
          projects: [],
          snapshot: { updateSnapshot: 'none' },
        },
        getV8Coverage: v8Coverage ? () => v8Coverage : undefined,
        projectRoots: new Map([['browser', '/project']]),
        isWatchMode: true,
        createDispatchRouter: () => {
          const router = new HostDispatchRouter();
          router.register(DISPATCH_NAMESPACE_RUNNER, async (req) => {
            if (req.method === 'fatal') {
              await onFatal?.(req.args as FatalPayload);
            } else if (req.method === 'file-complete') {
              await onComplete(req.args as RawTestFileResult);
            }
          });
          return router;
        },
        handlers: { handleTestFileComplete: onComplete },
        fatalErrorRef,
        watchSignals: {
          addAbort: (handler: () => void) => abortHandlers.push(handler),
          addInterrupt: () => {},
        },
        setDispatchPageResolver: () => {},
      });

    return {
      start,
      dispatch,
      hostReady: hostReady.promise,
      reloaded,
      skipped,
      cancelled,
      completed,
      fatalErrorRef,
      abort: () => abortHandlers.forEach((fn) => fn()),
      setFailedCount: (n: number) => {
        failedCount = n;
      },
      reset: () => {
        failedCount = 0;
        reloaded.length =
          completed.length =
          skipped.length =
          cancelled.length =
            0;
      },
    };
  };

  it('settles the run and still routes the fatal when coverage take rejects', async () => {
    const reloadRequested = Promise.withResolvers<string>();
    const handleFatal = rstest.fn(async (_payload: FatalPayload) => {});
    const h = createSchedulerHarness({
      files: ['/fatal.test.ts'],
      onReload: (_path, runId) => reloadRequested.resolve(runId),
      onFatal: handleFatal,
      v8Coverage: {
        start: async () => {},
        take: async () => {
          throw new Error('coverage collection failed');
        },
      },
    });

    const schedulerResult = h.start();
    const runId = await reloadRequested.promise;
    const fatalCause = {
      name: 'TypeError',
      message: 'root cause',
      stack: 'TypeError: root cause',
    };
    const response = await h.dispatch(
      'fatal',
      runId,
      { message: 'fatal test failure', cause: fatalCause },
      'req-fatal',
    );

    expect(response).not.toMatchObject({ stale: true });
    expect(handleFatal).toHaveBeenCalledWith({
      message: 'fatal test failure',
      cause: fatalCause,
    });
    await expect(schedulerResult).resolves.toMatchObject({ rawCoverage: [] });
    expect(h.fatalErrorRef.current?.message).toBe('fatal test failure');
    expect(h.fatalErrorRef.current?.stack).toBeUndefined();
    expect(h.fatalErrorRef.current?.cause).toEqual(fatalCause);
  });

  it('enforces cross-file bail across initial, watch, and fileLimiter-gated cycles', async () => {
    let outcome: 'passed' | 'failed' = 'failed';
    const h = createSchedulerHarness({
      bail: 1,
      files: ['/a.test.ts', '/b.test.ts', '/c.test.ts'],
      completeAs: () => outcome,
    });

    const lane = await h.start();
    expect(h.reloaded).toEqual(['/a.test.ts']);
    expect(h.completed.map((r) => [r.testPath, r.status])).toEqual([
      ['/a.test.ts', 'failed'],
      ['/b.test.ts', 'skipped'],
      ['/c.test.ts', 'skipped'],
    ]);
    expect(h.completed[1]).toEqual({
      testId: 'file:/b.test.ts',
      status: 'skipped',
      name: '',
      testPath: '/b.test.ts',
      project: 'browser',
      results: [],
    });
    expect(h.skipped).toEqual([['/b.test.ts', '/c.test.ts']]);

    outcome = 'passed';
    h.reset();
    await lane.runScope(['/a.test.ts', '/b.test.ts'], 'none');
    expect(h.reloaded).toEqual(['/a.test.ts', '/b.test.ts']);
    expect(h.completed.map((r) => r.status)).toEqual(['passed', 'passed']);
    expect(h.skipped).toEqual([]);

    outcome = 'failed';
    h.reset();
    await lane.runScope(['/a.test.ts', '/b.test.ts'], 'none');
    expect(h.reloaded).toEqual(['/a.test.ts']);
    expect(h.completed.map((r) => r.status)).toEqual(['failed', 'skipped']);
    expect(h.skipped).toEqual([['/b.test.ts']]);

    const fileLimiter = createConcurrencyLimiter(1);
    const release = await fileLimiter.acquire();
    const gated = createSchedulerHarness({
      bail: 1,
      files: ['/a.test.ts', '/b.test.ts'],
      fileLimiter,
    });
    const run = gated.start();
    await new Promise((r) => setTimeout(r, 10));
    gated.setFailedCount(1);
    release();
    await run;
    expect(gated.reloaded).toEqual([]);
    expect(gated.completed.map((r) => r.status)).toEqual([
      'skipped',
      'skipped',
    ]);
    expect(gated.skipped).toEqual([['/a.test.ts'], ['/b.test.ts']]);
  });

  it('bounds, aborts, and ignores rejections from notifyTestFilesSkipped', async () => {
    const rejected = createSchedulerHarness({
      bail: 1,
      files: ['/a.test.ts', '/b.test.ts'],
      completeAs: () => 'failed',
      notifySkipped: async () => {
        throw new Error('disconnected');
      },
    });
    await rejected.start();
    expect(rejected.completed.map((r) => r.status)).toEqual([
      'failed',
      'skipped',
    ]);
    expect(rejected.fatalErrorRef.current).toBeNull();

    const started = Promise.withResolvers<void>();
    const aborted = createSchedulerHarness({
      bail: 1,
      files: ['/a.test.ts', '/b.test.ts'],
      completeAs: () => 'failed',
      notifySkipped: () => {
        started.resolve();
        return new Promise<void>(() => {});
      },
    });
    const abortRun = aborted.start();
    await started.promise;
    const t0 = Date.now();
    aborted.abort();
    await abortRun;
    expect(Date.now() - t0).toBeLessThan(500);
    expect(aborted.fatalErrorRef.current).toBeNull();

    const frozen = createSchedulerHarness({
      bail: 1,
      files: ['/a.test.ts', '/b.test.ts'],
      completeAs: () => 'failed',
      notifySkipped: () => new Promise<void>(() => {}),
    });
    await frozen.start();
    expect(frozen.completed.map((r) => r.status)).toEqual([
      'failed',
      'skipped',
    ]);
    expect(frozen.fatalErrorRef.current).toBeNull();
  });

  const createFakePage = () => ({
    goto: rstest.fn(async () => {}),
    on: () => {},
    close: rstest.fn(async () => {}),
  });

  const createFakeContext = (
    extraPages: ReturnType<typeof createFakePage>[] = [],
  ) => {
    const page = createFakePage();
    const openPages: ReturnType<typeof createFakePage>[] = [
      page,
      ...extraPages,
    ];
    return {
      page,
      openPages,
      context: {
        newPage: async () => page,
        pages: () => [...openPages],
        close: rstest.fn(async () => {}),
      } as unknown as BrowserProviderContext,
    };
  };

  it('closes popups opened during a file run and leaves pre-existing tabs untouched', async () => {
    const userTab = createFakePage();
    const first = createFakeContext([userTab]);
    const runIdReady = Promise.withResolvers<string>();
    const h = createSchedulerHarness({
      files: ['/a.test.ts'],
      contexts: [first.context],
      onReload: (_path, runId) => runIdReady.resolve(runId),
    });

    const schedulerPromise = h.start();
    await (await h.hostReady).onFrameSetReady(1);
    const runId = await runIdReady.promise;

    const leakedPopup = createFakePage();
    first.openPages.push(leakedPopup);
    expect(leakedPopup.close).not.toHaveBeenCalled();

    await h.dispatch('file-complete', runId, {
      testId: 'file:/a.test.ts',
      status: 'passed',
      name: '',
      testPath: '/a.test.ts',
      project: 'browser',
      results: [],
    } satisfies RawTestFileResult);
    await schedulerPromise;

    expect(leakedPopup.close).toHaveBeenCalledTimes(1);
    expect(userTab.close).not.toHaveBeenCalled();
    expect(first.page.close).not.toHaveBeenCalled();
  });

  it.each([
    { trigger: 'cleanup-timeout' as const, expectPopupCloseCalls: 0 },
    { trigger: 'popup-close-timeout' as const, expectPopupCloseCalls: 1 },
  ])(
    'recovers without hanging on $trigger with a wedged popup',
    async ({ trigger, expectPopupCloseCalls }) => {
      const first = createFakeContext();
      const recovered = createFakeContext();
      const runIdReady = Promise.withResolvers<string>();
      const h = createSchedulerHarness({
        files: ['/wedged.test.ts'],
        contexts: [first.context, recovered.context],
        onReload: (_path, runId) => runIdReady.resolve(runId),
      });

      const schedulerPromise = h.start();
      const hostMethods = await h.hostReady;
      recovered.page.goto.mockImplementation(async () => {
        await hostMethods.onFrameSetReady(1);
      });
      await hostMethods.onFrameSetReady(1);
      const runId = await runIdReady.promise;

      const wedgedPopup = createFakePage();
      wedgedPopup.close.mockImplementation(() => new Promise<void>(() => {}));
      first.openPages.push(wedgedPopup);

      rstest.useFakeTimers();
      try {
        if (trigger === 'cleanup-timeout') {
          await h.dispatch(
            'start',
            runId,
            { projectName: 'browser', testPath: '/wedged.test.ts' },
            'req-cleanup',
            DISPATCH_NAMESPACE_FILE_CLEANUP,
          );
        } else {
          await h.dispatch('file-complete', runId, {
            testId: 'file:/wedged.test.ts',
            status: 'passed',
            name: '',
            testPath: '/wedged.test.ts',
            project: 'browser',
            results: [],
          } satisfies RawTestFileResult);
        }
        await rstest.advanceTimersByTimeAsync(FIXTURE_CLEANUP_TIMEOUT_MS);
      } finally {
        rstest.useRealTimers();
      }

      await schedulerPromise;
      expect(wedgedPopup.close).toHaveBeenCalledTimes(expectPopupCloseCalls);
      expect(first.context.close).toHaveBeenCalledTimes(1);
      expect(recovered.page.goto).toHaveBeenCalledTimes(1);
    },
  );

  it('aborts runScope without reloading files if cancelActiveRun fires during refreshHostConfig even when RPC stays hung', async () => {
    const configUpdateStarted = Promise.withResolvers<void>();
    const releaseConfigUpdate = Promise.withResolvers<void>();
    const h = createSchedulerHarness({
      files: ['/a.test.ts'],
      completeAs: () => 'passed',
      onUpdateHostConfig: async () => {
        configUpdateStarted.resolve();
        await releaseConfigUpdate.promise;
      },
    });

    const lane = await h.start();
    h.reset();

    const rerunPromise = lane.runScope(['/a.test.ts'], 'none');
    await configUpdateStarted.promise;
    await lane.cancelActiveRun();

    // `runScope` must settle immediately without waiting on `releaseConfigUpdate`.
    await expect(rerunPromise).resolves.toEqual([]);
    expect(h.reloaded).toEqual([]);
    // Late rejection from the abandoned RPC must not become unhandled.
    releaseConfigUpdate.reject(new Error('late disconnect'));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it('aborts runScope and syncFileSet immediately if cancelActiveRun fires while notifyTestFileUpdate hangs', async () => {
    const syncNotifyStarted = Promise.withResolvers<void>();
    const scopeNotifyStarted = Promise.withResolvers<void>();
    let blockNotify = false;
    let blockedCalls = 0;
    const h = createSchedulerHarness({
      files: ['/a.test.ts'],
      completeAs: () => 'passed',
      isConnected: true,
      onNotifyTestFileUpdate: async () => {
        if (!blockNotify) {
          return;
        }
        blockedCalls += 1;
        if (blockedCalls === 1) {
          syncNotifyStarted.resolve();
          await new Promise<void>(() => {});
        }
        if (blockedCalls === 2) {
          scopeNotifyStarted.resolve();
          await new Promise<void>(() => {});
        }
      },
    });

    const lane = await h.start();
    h.reset();
    blockNotify = true;

    // 1. Cancel while `syncFileSet` is blocked on `notifyTestFileUpdate`.
    const syncPromise = lane.syncFileSet([
      { testPath: '/a.test.ts', projectName: 'browser' },
      { testPath: '/b.test.ts', projectName: 'browser' },
    ]);
    await syncNotifyStarted.promise;
    await lane.cancelActiveRun();
    await expect(syncPromise).resolves.toBeUndefined();

    // 2. Next `runScope` sees an unacknowledged fileSetVersion and re-sends `notifyTestFileUpdate`.
    // Cancelling during that RPC must exit before registering `waitForFrameSet`.
    const rerunPromise = lane.runScope(['/a.test.ts'], 'none');
    await scopeNotifyStarted.promise;
    await lane.cancelActiveRun();
    await expect(rerunPromise).resolves.toEqual([]);
    expect(h.reloaded).toEqual([]);
  });

  it('flushes started V8 coverage and skips reloading when cancelled while startCoverage awaits', async () => {
    const coverageStartEntered = Promise.withResolvers<void>();
    const releaseCoverageStart = Promise.withResolvers<void>();
    let startCalls = 0;
    const takeMock = rstest.fn(async () => ({ url: 'unused' }));
    const h = createSchedulerHarness({
      files: ['/a.test.ts'],
      completeAs: () => 'passed',
      v8Coverage: {
        start: async () => {
          startCalls += 1;
          if (startCalls === 2) {
            coverageStartEntered.resolve();
            await releaseCoverageStart.promise;
          }
        },
        take: takeMock,
      },
    });

    const lane = await h.start();
    h.reset();
    takeMock.mockClear();

    const rerunPromise = lane.runScope(['/a.test.ts'], 'none');
    await coverageStartEntered.promise;
    await lane.cancelActiveRun();
    releaseCoverageStart.resolve();

    await expect(rerunPromise).resolves.toEqual([]);
    expect(h.reloaded).toEqual([]);
    expect(takeMock).toHaveBeenCalledTimes(1);
  });

  it('notifies the container to unmount only active open runs on cancelActiveRun and bounds hung RPCs', async () => {
    let completeAll = true;
    const cancelTargetStarted = Promise.withResolvers<void>();
    const direct = createSchedulerHarness({
      files: ['/a.test.ts', '/b.test.ts'],
      onReload: (testPath, runId) => {
        if (completeAll || testPath === '/a.test.ts') {
          void direct.dispatch('file-complete', runId, {
            testId: `file:${testPath}`,
            status: 'passed',
            name: '',
            testPath,
            project: 'browser',
            results: [],
          } satisfies RawTestFileResult);
        } else {
          cancelTargetStarted.resolve();
        }
      },
      notifyCancelled: async () => {},
    });
    const directLane = await direct.start();
    direct.reset();
    completeAll = false;
    const activeRerun = directLane.runScope(
      ['/a.test.ts', '/b.test.ts'],
      'none',
    );
    await cancelTargetStarted.promise;
    await directLane.cancelActiveRun();
    await activeRerun;
    // `/a.test.ts` already finished; only the in-flight `/b.test.ts` is unmounted.
    expect(direct.cancelled).toEqual([['/b.test.ts']]);
    expect(direct.fatalErrorRef.current).toBeNull();

    // A hung or rejecting `notifyTestFilesCancelled` RPC must still resolve cleanly.
    let completeHung = true;
    const hungStarted = Promise.withResolvers<void>();
    const hung = createSchedulerHarness({
      files: ['/a.test.ts'],
      onReload: (testPath, runId) => {
        if (completeHung) {
          void hung.dispatch('file-complete', runId, {
            testId: `file:${testPath}`,
            status: 'passed',
            name: '',
            testPath,
            project: 'browser',
            results: [],
          } satisfies RawTestFileResult);
        } else {
          hungStarted.resolve();
        }
      },
      notifyCancelled: () => new Promise<void>(() => {}),
    });
    const hungLane = await hung.start();
    hung.reset();
    completeHung = false;
    const hungRerun = hungLane.runScope(['/a.test.ts'], 'none');
    await hungStarted.promise;
    await hungLane.cancelActiveRun();
    await hungRerun;
    expect(hung.cancelled).toEqual([['/a.test.ts']]);
    expect(hung.fatalErrorRef.current).toBeNull();
  });
});

describe('closeSecondaryPages', () => {
  it('closes only pages outside the snapshot and propagates errors or timeouts', async () => {
    const retained = {
      close: rstest.fn(async () => {}),
    } as unknown as BrowserProviderPage;
    const popup = {
      close: rstest.fn(async () => {}),
    } as unknown as BrowserProviderPage;
    const context = {
      pages: () => [retained, popup],
    } as unknown as BrowserProviderContext;

    await closeSecondaryPages(context, new Set([retained]), 50);
    expect(popup.close).toHaveBeenCalledTimes(1);
    expect(retained.close).not.toHaveBeenCalled();

    const failing = {
      close: rstest.fn(async () => {
        throw new Error('did not close');
      }),
    } as unknown as BrowserProviderPage;
    await expect(
      closeSecondaryPages(
        {
          pages: () => [retained, failing],
        } as unknown as BrowserProviderContext,
        new Set([retained]),
        50,
      ),
    ).rejects.toThrow('did not close');

    const wedged = {
      close: () => new Promise<void>(() => {}),
    } as unknown as BrowserProviderPage;
    await expect(
      closeSecondaryPages(
        {
          pages: () => [retained, wedged],
        } as unknown as BrowserProviderContext,
        new Set([retained]),
        20,
      ),
    ).rejects.toThrow('Secondary page cleanup did not finish within 20ms');
  });
});
