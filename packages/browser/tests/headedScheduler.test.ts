import type { RawTestFileResult } from '@rstest/core/internal/browser';
import { describe, expect, it, rstest } from '@rstest/core';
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
import { DISPATCH_NAMESPACE_RUNNER } from '../src/protocol';
import type {
  BrowserProviderContext,
  BrowserProviderPage,
} from '../src/providers';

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
  it('settles the run and still routes the fatal when coverage take rejects', async () => {
    const testFile = {
      testPath: '/fatal.test.ts',
      projectName: 'browser',
    };
    let hostMethods: HostRpcMethods | undefined;
    const reloadRequested = Promise.withResolvers<string>();
    const page = {} as BrowserProviderPage;
    const context = {} as BrowserProviderContext;
    const handleFatal = rstest.fn(async (_payload: FatalPayload) => {});
    const coverageError = new Error('coverage collection failed');
    const fatalErrorRef: { current: Error | null } = { current: null };
    const snapshotManager = new SnapshotManager({ updateSnapshot: 'none' });
    const runtime = {
      launchPool: {
        acquire: async () => ({ browser: {}, release: () => {} }),
      },
      containerServer: { port: 3000 },
      wss: {},
      wsPort: 4000,
      wsToken: 'test-ws-token',
      setContainerOptions: () => {},
      rpcHub: {
        register: (_containerId: string, methods: HostRpcMethods) => {
          hostMethods = methods;
          return {
            currentWebSocket: null,
            isConnected: false,
            reloadTestFile: async (_testFile: string, runId: string) => {
              reloadRequested.resolve(runId);
            },
            notifyTestFileUpdate: async () => {},
            notifyTestFilesSkipped: async () => {},
            updateHostConfig: async () => {},
          };
        },
      },
      watchState: {
        lastTestFiles: [],
        headedContainers: new Map([
          [
            'browser',
            {
              runs: createHeadedRunRegistry(),
              fileSetVersion: 0,
              page,
              context,
            },
          ],
        ]),
      },
    } as unknown as BrowserRuntime;

    // The runner-namespace routing the controller normally installs: the gate
    // must reach the fatal handler even though the coverage take just threw.
    const createDispatchRouter = () => {
      const router = new HostDispatchRouter();
      router.register(DISPATCH_NAMESPACE_RUNNER, async (request) => {
        if (request.method === 'fatal') {
          const payload = request.args as FatalPayload;
          await handleFatal(payload);
        }
      });
      return router;
    };

    const schedulerResult = createHeadedScheduler({
      context: {
        rootPath: '/project',
        normalizedConfig: { bail: 0, name: 'browser' },
        snapshotManager,
        stateManager: { getCountOfFailedTests: () => 0 },
      },
      runtime,
      headedRow: {
        name: 'browser',
        browserName: 'chromium',
        instanceName: 'chromium',
        reportedName: 'browser',
        headless: false,
        environmentName: 'browser',
        projectRoot: '/project',
        hasSetupFiles: false,
        screenshotFailures: false,
        providerOptions: {},
        launchKey: 'headed-launch',
        runtimeConfig: {} as BrowserProjectRuntime['runtimeConfig'],
      },
      allTestFiles: [testFile],
      hostOptions: {
        rootPath: '/project',
        projects: [],
        snapshot: { updateSnapshot: 'none' },
      },
      v8Coverage: {
        start: async () => {},
        take: async () => {
          throw coverageError;
        },
      },
      projectRoots: new Map([['browser', '/project']]),
      isWatchMode: true,
      createDispatchRouter,
      handlers: { handleTestFileComplete: async () => {} },
      fatalErrorRef,
      watchSignals: {
        addAbort: () => {},
        addInterrupt: () => {},
      },
      setDispatchPageResolver: () => {},
    });

    // The identity the fatal must speak under is the one the host minted for
    // this reload — the fake transport hands it back like the wire would.
    const runId = await reloadRequested.promise;
    if (!hostMethods) {
      throw new Error('Expected headed RPC methods to be registered');
    }

    const fatalCause = {
      name: 'TypeError',
      message: 'root cause',
      stack: 'TypeError: root cause',
    };
    const response = await hostMethods.dispatch({
      namespace: DISPATCH_NAMESPACE_RUNNER,
      method: 'fatal',
      requestId: 'req-fatal',
      runId,
      args: { message: 'fatal test failure', cause: fatalCause },
    });

    expect(response).not.toMatchObject({ stale: true });
    expect(handleFatal).toHaveBeenCalledWith({
      message: 'fatal test failure',
      cause: fatalCause,
    });
    // The run settled (the scheduler's serial loop got released) and the take
    // failure neither wedged it nor displaced the fatal as the cycle outcome.
    await expect(schedulerResult).resolves.toMatchObject({ rawCoverage: [] });
    expect(fatalErrorRef.current?.message).toBe('fatal test failure');
    expect(fatalErrorRef.current?.stack).toBeUndefined();
    expect(fatalErrorRef.current?.cause).toEqual(fatalCause);
  });

  const createBailHarness = ({
    bail,
    files,
    fileLimiter,
    completeAs,
    notifySkipped,
  }: {
    bail: number;
    files: string[];
    fileLimiter?: ReturnType<typeof createConcurrencyLimiter>;
    completeAs?: () => 'passed' | 'failed';
    notifySkipped?: (testFiles: string[]) => Promise<void>;
  }) => {
    let failedCount = 0;
    let hostMethods: HostRpcMethods | undefined;
    const reloadedFiles: string[] = [];
    const skippedNotifications: string[][] = [];
    const completedFiles: RawTestFileResult[] = [];
    const abortHandlers: Array<() => void> = [];
    const page = {} as BrowserProviderPage;
    const browserContext = {} as BrowserProviderContext;
    const snapshotManager = new SnapshotManager({ updateSnapshot: 'none' });
    const fatalErrorRef: { current: Error | null } = { current: null };

    const completeReload = async (
      testFile: string,
      runId: string,
      status: 'passed' | 'failed',
    ) => {
      if (!hostMethods) {
        throw new Error('Expected headed RPC methods to be registered');
      }
      await hostMethods.dispatch({
        namespace: DISPATCH_NAMESPACE_RUNNER,
        method: 'file-complete',
        requestId: `req-${runId}`,
        runId,
        args: {
          testId: `file:${testFile}`,
          status,
          name: '',
          testPath: testFile,
          project: 'browser',
          results: [],
        } satisfies RawTestFileResult,
      });
    };

    const runtime = {
      launchPool: {
        acquire: async () => ({ browser: {}, release: () => {} }),
      },
      containerServer: { port: 3000 },
      wss: {},
      wsPort: 4000,
      wsToken: 'test-ws-token',
      setContainerOptions: () => {},
      rpcHub: {
        register: (_containerId: string, methods: HostRpcMethods) => {
          hostMethods = methods;
          return {
            isConnected: false,
            reloadTestFile: async (testFile: string, runId: string) => {
              reloadedFiles.push(testFile);
              if (completeAs) {
                void completeReload(testFile, runId, completeAs());
              }
            },
            notifyTestFileUpdate: async () => {},
            notifyTestFilesSkipped: async (testFiles: string[]) => {
              skippedNotifications.push(testFiles);
              if (notifySkipped) {
                await notifySkipped(testFiles);
              }
            },
            updateHostConfig: async () => {},
          };
        },
      },
      watchState: {
        lastTestFiles: [],
        headedContainers: new Map([
          [
            'browser',
            {
              runs: createHeadedRunRegistry(),
              fileSetVersion: 0,
              page,
              context: browserContext,
            },
          ],
        ]),
      },
    } as unknown as BrowserRuntime;

    const handleTestFileComplete = async (payload: RawTestFileResult) => {
      completedFiles.push(payload);
      if (payload.status === 'failed') {
        failedCount += 1;
      }
    };

    const createDispatchRouter = () => {
      const router = new HostDispatchRouter();
      router.register(DISPATCH_NAMESPACE_RUNNER, async (request) => {
        if (request.method === 'file-complete') {
          await handleTestFileComplete(request.args as RawTestFileResult);
        }
      });
      return router;
    };

    const start = () =>
      createHeadedScheduler({
        context: {
          rootPath: '/project',
          normalizedConfig: { bail, name: 'browser' },
          snapshotManager,
          stateManager: { getCountOfFailedTests: () => failedCount },
        },
        runtime,
        headedRow: {
          name: 'browser',
          browserName: 'chromium',
          instanceName: 'chromium',
          reportedName: 'browser',
          headless: false,
          environmentName: 'browser',
          projectRoot: '/project',
          hasSetupFiles: false,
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
        projectRoots: new Map([['browser', '/project']]),
        isWatchMode: true,
        createDispatchRouter,
        handlers: { handleTestFileComplete },
        fatalErrorRef,
        watchSignals: {
          addAbort: (handler: () => void) => {
            abortHandlers.push(handler);
          },
          addInterrupt: () => {},
        },
        setDispatchPageResolver: () => {},
      });

    return {
      start,
      reloadedFiles,
      skippedNotifications,
      completedFiles,
      fatalErrorRef,
      abort: () => {
        for (const handler of abortHandlers) {
          handler();
        }
      },
      setFailedCount: (count: number) => {
        failedCount = count;
      },
      resetCycle: () => {
        failedCount = 0;
        reloadedFiles.length = 0;
        completedFiles.length = 0;
        skippedNotifications.length = 0;
      },
    };
  };

  it('skips remaining files on initial run once bail is reached and notifies browser UI', async () => {
    const harness = createBailHarness({
      bail: 1,
      files: ['/a.test.ts', '/b.test.ts', '/c.test.ts'],
      completeAs: () => 'failed',
    });

    await harness.start();

    expect(harness.reloadedFiles).toEqual(['/a.test.ts']);
    expect(harness.completedFiles).toEqual([
      {
        testId: 'file:/a.test.ts',
        status: 'failed',
        name: '',
        testPath: '/a.test.ts',
        project: 'browser',
        results: [],
      },
      {
        testId: 'file:/b.test.ts',
        status: 'skipped',
        name: '',
        testPath: '/b.test.ts',
        project: 'browser',
        results: [],
      },
      {
        testId: 'file:/c.test.ts',
        status: 'skipped',
        name: '',
        testPath: '/c.test.ts',
        project: 'browser',
        results: [],
      },
    ]);
    expect(harness.skippedNotifications).toEqual([
      ['/b.test.ts', '/c.test.ts'],
    ]);
  });

  it('enforces bail per watch cycle and runs fresh once stateManager resets', async () => {
    let outcome: 'passed' | 'failed' = 'failed';
    const harness = createBailHarness({
      bail: 1,
      files: ['/a.test.ts', '/b.test.ts'],
      completeAs: () => outcome,
    });

    const lane = await harness.start();
    expect(harness.reloadedFiles).toEqual(['/a.test.ts']);
    expect(harness.skippedNotifications).toEqual([['/b.test.ts']]);

    // Simulate core's `prepareWatchCycleState` resetting `stateManager` before
    // the next watch cycle, with both files now passing.
    outcome = 'passed';
    harness.resetCycle();

    await lane.runScope(['/a.test.ts', '/b.test.ts'], 'none');

    expect(harness.reloadedFiles).toEqual(['/a.test.ts', '/b.test.ts']);
    expect(harness.completedFiles.map((r) => [r.testPath, r.status])).toEqual([
      ['/a.test.ts', 'passed'],
      ['/b.test.ts', 'passed'],
    ]);
    expect(harness.skippedNotifications).toEqual([]);

    // Next watch cycle fails again: `runScope` must bail and notify the UI so
    // stale `passed` state is replaced with `skipped`.
    outcome = 'failed';
    harness.resetCycle();

    await lane.runScope(['/a.test.ts', '/b.test.ts'], 'none');

    expect(harness.reloadedFiles).toEqual(['/a.test.ts']);
    expect(harness.completedFiles.map((r) => [r.testPath, r.status])).toEqual([
      ['/a.test.ts', 'failed'],
      ['/b.test.ts', 'skipped'],
    ]);
    expect(harness.skippedNotifications).toEqual([['/b.test.ts']]);
  });

  it('skips without reloading when a sibling lane trips bail while waiting on fileLimiter', async () => {
    const fileLimiter = createConcurrencyLimiter(1);
    const releaseSiblingSlot = await fileLimiter.acquire();
    const harness = createBailHarness({
      bail: 1,
      files: ['/a.test.ts', '/b.test.ts'],
      fileLimiter,
    });

    const runPromise = harness.start();
    // Let the headed lane park on `fileLimiter.acquire()`, then trip bail from
    // the sibling lane before releasing the shared slot.
    await new Promise((resolve) => setTimeout(resolve, 10));
    harness.setFailedCount(1);
    releaseSiblingSlot();

    await runPromise;

    expect(harness.reloadedFiles).toEqual([]);
    expect(harness.completedFiles.map((r) => [r.testPath, r.status])).toEqual([
      ['/a.test.ts', 'skipped'],
      ['/b.test.ts', 'skipped'],
    ]);
    expect(harness.skippedNotifications).toEqual([
      ['/a.test.ts'],
      ['/b.test.ts'],
    ]);
  });

  it('completes a bailed cycle when notifyTestFilesSkipped never resolves (frozen renderer)', async () => {
    const harness = createBailHarness({
      bail: 1,
      files: ['/a.test.ts', '/b.test.ts'],
      completeAs: () => 'failed',
      notifySkipped: () => new Promise<void>(() => {}),
    });

    await harness.start();

    expect(harness.reloadedFiles).toEqual(['/a.test.ts']);
    expect(harness.completedFiles.map((r) => [r.testPath, r.status])).toEqual([
      ['/a.test.ts', 'failed'],
      ['/b.test.ts', 'skipped'],
    ]);
    expect(harness.skippedNotifications).toEqual([['/b.test.ts']]);
    expect(harness.fatalErrorRef.current).toBeNull();
  });

  it('releases a hung notifyTestFilesSkipped wait immediately when the run aborts', async () => {
    const notifyStarted = Promise.withResolvers<void>();
    const harness = createBailHarness({
      bail: 1,
      files: ['/a.test.ts', '/b.test.ts'],
      completeAs: () => 'failed',
      notifySkipped: () => {
        notifyStarted.resolve();
        return new Promise<void>(() => {});
      },
    });

    const runPromise = harness.start();
    await notifyStarted.promise;

    const abortStart = Date.now();
    harness.abort();
    await runPromise;

    expect(Date.now() - abortStart).toBeLessThan(500);
    expect(harness.completedFiles.map((r) => [r.testPath, r.status])).toEqual([
      ['/a.test.ts', 'failed'],
      ['/b.test.ts', 'skipped'],
    ]);
    expect(harness.fatalErrorRef.current).toBeNull();
  });

  it('ignores notifyTestFilesSkipped rejections so UI transport errors do not break bail', async () => {
    const harness = createBailHarness({
      bail: 1,
      files: ['/a.test.ts', '/b.test.ts'],
      completeAs: () => 'failed',
      notifySkipped: async () => {
        throw new Error('Container WebSocket disconnected');
      },
    });

    await harness.start();

    expect(harness.reloadedFiles).toEqual(['/a.test.ts']);
    expect(harness.completedFiles.map((r) => [r.testPath, r.status])).toEqual([
      ['/a.test.ts', 'failed'],
      ['/b.test.ts', 'skipped'],
    ]);
    expect(harness.skippedNotifications).toEqual([['/b.test.ts']]);
    expect(harness.fatalErrorRef.current).toBeNull();
  });
});
