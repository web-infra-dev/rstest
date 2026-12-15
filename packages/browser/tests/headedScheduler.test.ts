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
  const createSchedulerHarness = ({
    bail = 0,
    files,
    fileLimiter,
    v8Coverage,
    completeAs,
    onReload,
    onFatal,
    notifySkipped,
  }: {
    bail?: number;
    files: string[];
    fileLimiter?: ReturnType<typeof createConcurrencyLimiter>;
    v8Coverage?: { start: () => Promise<void>; take: () => Promise<unknown> };
    completeAs?: () => 'passed' | 'failed';
    onReload?: (testPath: string, runId: string) => void;
    onFatal?: (payload: FatalPayload) => Promise<void>;
    notifySkipped?: () => Promise<void>;
  }) => {
    let failedCount = 0;
    let hostMethods: HostRpcMethods | undefined;
    const reloaded: string[] = [];
    const skipped: string[][] = [];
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
    ) => {
      if (!hostMethods) throw new Error('Expected headed RPC methods');
      return hostMethods.dispatch({
        namespace: DISPATCH_NAMESPACE_RUNNER,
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
            acquire: async () => ({ browser: {}, release: () => {} }),
          },
          containerServer: { port: 3000 },
          wss: {},
          wsPort: 4000,
          wsToken: 'test-ws-token',
          setContainerOptions: () => {},
          rpcHub: {
            register: (_id: string, methods: HostRpcMethods) => {
              hostMethods = methods;
              return {
                isConnected: false,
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
                notifyTestFileUpdate: async () => {},
                notifyTestFilesSkipped: async (testFiles: string[]) => {
                  skipped.push(testFiles);
                  await notifySkipped?.();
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
                  page: {} as BrowserProviderPage,
                  context: {} as BrowserProviderContext,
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
        v8Coverage,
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
      reloaded,
      skipped,
      completed,
      fatalErrorRef,
      abort: () => abortHandlers.forEach((fn) => fn()),
      setFailedCount: (n: number) => {
        failedCount = n;
      },
      reset: () => {
        failedCount = 0;
        reloaded.length = completed.length = skipped.length = 0;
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
});
