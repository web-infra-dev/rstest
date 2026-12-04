import type {
  InternalContext,
  RawTestFileResult,
} from '@rstest/core/internal/browser';
import {
  createDeferred,
  createFileCleanupTimeoutResult,
  FIXTURE_CLEANUP_TIMEOUT_MS,
  isDebug,
  logger,
  toError,
} from '@rstest/core/internal/browser';
import type { SnapshotUpdateState } from '@vitest/snapshot';
import { getTestPathKey } from './pathUtils';
import {
  type BrowserRuntime,
  resolveViewport,
  serializeForInlineScript,
} from './browserRsbuild';
import { getHeadlessConcurrency } from './concurrency';
import type { ConcurrencyLimiter } from './concurrencyLimiter';
import type { LaunchLease, LaunchPool } from './launchPool';
import type { HostDispatchRouterOptions } from './dispatchCapabilities';
import type { HostDispatchRouter } from './dispatchRouter';
import { attachHeadlessRunnerTransport } from './headlessTransport';
import type { FatalPayload } from './hostPayloads';
import type {
  BrowserClientMessage,
  BrowserHostConfig,
  BrowserProjectRuntime,
  FileCleanupDispatchPayload,
  TestFileInfo,
} from './protocol';
import {
  DISPATCH_NAMESPACE_FILE_CLEANUP,
  DISPATCH_NAMESPACE_RUNNER,
  toWireRow,
} from './protocol';
import type { BrowserProviderContext, BrowserProviderPage } from './providers';
import {
  createRunSession,
  type RunSession,
  RunSessionLifecycle,
} from './runSession';
import { RunnerSessionRegistry } from './sessionRegistry';
import {
  type BrowserV8CoverageRuntime,
  closeSecondaryPages,
  type DispatchPageResolver,
  expandToRows,
  groupRowsByProject,
  type HeadlessLaneResult,
  makeSkippedFileResult,
  type ScheduledTestFile,
} from './schedulerSeam';
import type { WatchSignals } from './watchSignals';

type HeadlessSchedulerContext = Pick<
  InternalContext,
  'command' | 'rootPath' | 'snapshotManager' | 'stateManager'
> & {
  normalizedConfig: Pick<InternalContext['normalizedConfig'], 'bail' | 'pool'>;
};

type HeadlessSchedulerDeps = {
  context: HeadlessSchedulerContext;
  /** Leases each row's browser by launch key (see `BrowserRuntime.launchPool`). */
  launchPool: LaunchPool;
  projectServers: BrowserRuntime['projectServers'];
  v8Coverage?: BrowserV8CoverageRuntime;
  getV8Coverage?: () => BrowserV8CoverageRuntime | undefined;
  skipInitialRun?: boolean;
  allTestFiles: TestFileInfo[];
  projectRuntimeConfigs: BrowserProjectRuntime[];
  /** Multi-lane runs only: the budget shared with headed lanes. */
  fileLimiter?: ConcurrencyLimiter;
  hostOptions: BrowserHostConfig;
  watchState: BrowserRuntime['watchState'];
  isWatchMode: boolean;
  createDispatchRouter: (
    options?: HostDispatchRouterOptions,
  ) => HostDispatchRouter;
  handlers: {
    handleFatal: (payload: FatalPayload) => Promise<void>;
    handleTestFileComplete: (payload: RawTestFileResult) => Promise<void>;
  };
  watchSignals: Pick<WatchSignals, 'addInterrupt'>;
  setDispatchPageResolver: (resolver: DispatchPageResolver) => void;
};

/**
 * True when the row may reuse one worker page across its consecutive batch
 * files: `isolate: false` opts a row into one shared page per batch. The batch
 * builder and the worker page lifecycle both read this one predicate.
 */
const shareWorkerFixtures = (row: BrowserProjectRuntime): boolean =>
  row.runtimeConfig?.isolate === false;

export const createHeadlessScheduler = async ({
  context,
  launchPool,
  projectServers,
  v8Coverage,
  getV8Coverage,
  skipInitialRun = false,
  allTestFiles,
  projectRuntimeConfigs,
  fileLimiter,
  hostOptions,
  watchState,
  isWatchMode,
  createDispatchRouter,
  handlers: { handleFatal, handleTestFileComplete },
  watchSignals,
  setDispatchPageResolver,
}: HeadlessSchedulerDeps): Promise<HeadlessLaneResult> => {
  // Session-based scheduling path: lifecycle + session index + dispatch routing.
  type ActiveHeadlessRun = RunSession & {
    contexts: Set<BrowserProviderContext>;
    coverageCollectors: Set<() => Promise<void>>;
  };

  const rowsByProject = groupRowsByProject(projectRuntimeConfigs);
  const resolveV8Coverage = (): BrowserV8CoverageRuntime | undefined =>
    getV8Coverage ? getV8Coverage() : v8Coverage;

  const runLifecycle = new RunSessionLifecycle<ActiveHeadlessRun>();
  const sessionRegistry = new RunnerSessionRegistry();
  setDispatchPageResolver((target) => ({
    runnerPage: target?.sessionId
      ? sessionRegistry.getById(target.sessionId)?.page
      : undefined,
  }));
  let dispatchRequestCounter = 0;

  const nextDispatchRequestId = (namespace: string): string => {
    return `${namespace}-${++dispatchRequestCounter}`;
  };

  const closeContextSafely = async (
    browserContext: BrowserProviderContext,
  ): Promise<void> => {
    try {
      await browserContext.close();
    } catch {
      // ignore
    }
  };

  /** Per-worker state that outlives one batch: the lease and its in-flight closes. */
  type WorkerSlot = {
    row: BrowserProjectRuntime;
    lease: LaunchLease;
    /** Set once the lease was given back; the slot no longer owns it. */
    leaseReleased: boolean;
    /** Contexts still closing in the background, awaited before release. */
    pendingCloses: Promise<void>[];
  };

  // Idempotent: an abandoned teardown can release before the slot is finished,
  // and `launchPool`'s release is a bare `refs--` that must not run twice.
  const releaseSlotLease = (slot: WorkerSlot): void => {
    if (slot.leaseReleased) {
      return;
    }
    slot.lease.release();
    slot.leaseReleased = true;
  };

  /**
   * Settle a worker slot: join background context closes before releasing the
   * lease, so the lease never outlives a live context under it.
   */
  const finishSlot = async (slot: WorkerSlot): Promise<void> => {
    await Promise.all(slot.pendingCloses.splice(0));
    releaseSlotLease(slot);
  };

  const cancelRun = async (
    run: ActiveHeadlessRun,
    waitForDone = true,
  ): Promise<void> => {
    await runLifecycle.cancel(run, {
      waitForDone,
      onCancel: async (session) => {
        await Promise.all(
          Array.from(session.contexts).map((browserContext) =>
            closeContextSafely(browserContext),
          ),
        );
      },
    });
  };

  const collectRunCoverage = async (run: ActiveHeadlessRun): Promise<void> => {
    const results = await Promise.allSettled(
      Array.from(run.coverageCollectors, (collect) => collect()),
    );
    for (const result of results) {
      if (result.status === 'rejected') {
        const error = toError(result.reason);
        await handleFatal({ message: error.message, stack: error.stack });
      }
    }
  };

  const dispatchRouter = createDispatchRouter({
    isRunTokenStale: (runToken) => runLifecycle.isTokenStale(runToken),
    onStale: (request) => {
      if (isDebug && request.namespace === DISPATCH_NAMESPACE_RUNNER) {
        logger.debug(
          `[Headless] Dropped stale message "${request.method}" for ${request.target?.testFile ?? 'unknown'}`,
        );
      }
    },
  });
  const fileCleanupHandlers = new Map<
    string,
    {
      end: (payload: FileCleanupDispatchPayload) => Promise<void> | void;
      workerStart: () => Promise<void> | void;
      workerEnd: () => Promise<void> | void;
      start: (payload: FileCleanupDispatchPayload) => Promise<void> | void;
    }
  >();
  dispatchRouter.register(DISPATCH_NAMESPACE_FILE_CLEANUP, async (request) => {
    const sessionId = request.target?.sessionId;
    if (!sessionId) {
      throw new Error('File cleanup dispatch is missing a browser session.');
    }
    const handler = fileCleanupHandlers.get(sessionId);
    if (!handler) {
      return;
    }
    const payload = request.args as FileCleanupDispatchPayload;
    if (request.method === 'start') {
      await handler.start(payload);
    } else if (request.method === 'worker-start') {
      await handler.workerStart();
    } else if (request.method === 'end') {
      await handler.end(payload);
    } else if (request.method === 'worker-end') {
      await handler.workerEnd();
    }
  });

  const dispatchRunnerMessage = async (
    run: ActiveHeadlessRun,
    files: ScheduledTestFile[],
    sessionId: string,
    message: BrowserClientMessage,
  ): Promise<void> => {
    const payload = 'payload' in message ? message.payload : undefined;
    const testPath =
      payload && typeof payload === 'object' && 'testPath' in payload
        ? String(payload.testPath)
        : files[0]!.testPath;
    const file =
      files.find(
        (candidate) =>
          getTestPathKey(candidate.testPath) === getTestPathKey(testPath),
      ) ?? files[0]!;
    const response = await dispatchRouter.dispatch({
      requestId: nextDispatchRequestId(DISPATCH_NAMESPACE_RUNNER),
      runToken: run.token,
      namespace: DISPATCH_NAMESPACE_RUNNER,
      method: message.type,
      args: 'payload' in message ? message.payload : undefined,
      target: {
        sessionId,
        testFile: file.testPath,
        projectName: file.projectName,
      },
    });

    if (response.stale) {
      return;
    }

    if (response.error) {
      throw new Error(response.error);
    }
  };

  const runWorkerFiles = async (
    run: ActiveHeadlessRun,
    files: ScheduledTestFile[],
    slot: WorkerSlot,
    rawCoverage: unknown[],
    updateSnapshot: SnapshotUpdateState,
  ): Promise<void> => {
    if (run.cancelled || runLifecycle.isTokenStale(run.token)) {
      return;
    }

    const file = files[0]!;
    let activeFile = file;
    const row = file.row;
    const browserContext = await slot.lease.browser.newContext({
      providerOptions: row.providerOptions,
      viewport: resolveViewport(row.viewport),
    });
    if (run.cancelled || runLifecycle.isTokenStale(run.token)) {
      await closeContextSafely(browserContext);
      releaseSlotLease(slot);
      return;
    }
    run.contexts.add(browserContext);

    const activeV8Coverage = resolveV8Coverage();

    let page: BrowserProviderPage | null = null;
    let sessionId: string | null = null;
    let coverageCollection: Promise<void> | undefined;
    let settled = false;
    let resolveDone: (() => void) | null = null;
    let workerCleanupTimer: ReturnType<typeof setTimeout> | undefined;
    let dispatchQueue = Promise.resolve();
    const completedFiles = new Set<string>();
    const keepWorkerFixtures = shareWorkerFixtures(row);
    const fileCleanupStates = new Map<
      string,
      {
        timer?: ReturnType<typeof setTimeout>;
        finished: boolean;
        result?: RawTestFileResult;
      }
    >();

    const handleWorkerCleanupTimeout = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      void (async () => {
        await closeContextSafely(browserContext);
        // The page may be synchronously blocked by the cleanup callback.
        // Coverage collection uses the same renderer and is intentionally
        // skipped after this timeout so it cannot prevent settlement.
        await handleFatal({
          message: `Worker fixture cleanup did not finish within ${FIXTURE_CLEANUP_TIMEOUT_MS}ms`,
        });
        resolveDone?.();
      })();
    };

    const armWorkerCleanupDeadline = (): void => {
      if (workerCleanupTimer) {
        clearTimeout(workerCleanupTimer);
      }
      workerCleanupTimer = setTimeout(
        handleWorkerCleanupTimeout,
        FIXTURE_CLEANUP_TIMEOUT_MS,
      );
    };

    const disarmWorkerCleanupDeadline = (): void => {
      if (!workerCleanupTimer) {
        return;
      }
      clearTimeout(workerCleanupTimer);
      workerCleanupTimer = undefined;
    };

    const markDone = (): void => {
      if (!settled) {
        settled = true;
        resolveDone?.();
      }
    };

    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    // The runner document owns test and hook timeouts. If it disappears,
    // fail immediately without imposing a time limit on the entire file.
    // Our own teardown has already marked the run as settled or cancelled.
    const crashDeferred = createDeferred<string>();
    const onPageDead = (reason: string): void => {
      if (settled || run.cancelled || !runLifecycle.isTokenActive(run.token)) {
        return;
      }
      settled = true;
      crashDeferred.resolve(reason);
    };

    let coverageStarted = false;
    // Validation guarantees a v8 run selects only chromium rows, so every
    // row collects CDP coverage whenever the v8 provider is present.
    const collectCoverage = async (restart = false): Promise<void> => {
      if (!page || !activeV8Coverage) {
        return;
      }
      if (!coverageCollection) {
        if (!coverageStarted) {
          return;
        }
        coverageStarted = false;
        coverageCollection = (async () => {
          const coverage = await activeV8Coverage.take(
            page,
            file.row.projectRoot,
            file.projectName,
          );
          if (coverage) {
            rawCoverage.push(coverage);
          }
          // Playwright's take() stops JavaScript coverage collection. A
          // non-isolated page runs multiple files, so restart collection
          // before acknowledging file-complete and loading the next file.
          if (
            restart &&
            !settled &&
            !run.cancelled &&
            runLifecycle.isTokenActive(run.token)
          ) {
            await activeV8Coverage.start(page);
            coverageStarted = true;
          }
        })().finally(() => {
          coverageCollection = undefined;
        });
      }
      await coverageCollection;
    };
    const collectFinalCoverage = (): Promise<void> => collectCoverage(false);

    const abortRun = async (): Promise<void> => {
      markDone();
      await collectRunCoverage(run);
      await cancelRun(run, false);
    };

    try {
      page = await browserContext.newPage();
      if (activeV8Coverage) {
        await activeV8Coverage.start(page);
        coverageStarted = true;
      }
      run.coverageCollectors.add(collectFinalCoverage);
      page.on('crash', () =>
        onPageDead(
          `Browser page crashed while running ${activeFile.testPath}.`,
        ),
      );
      page.on('close', () =>
        onPageDead(
          `Browser page closed unexpectedly while running ${activeFile.testPath}.`,
        ),
      );

      const session = sessionRegistry.register({
        testFile: file.testPath,
        projectName: file.projectName,
        runToken: run.token,
        mode: 'headless-page',
        context: browserContext,
        page,
      });
      sessionId = session.id;

      fileCleanupHandlers.set(session.id, {
        workerStart: armWorkerCleanupDeadline,
        end: (payload) => {
          const state = fileCleanupStates.get(payload.testPath);
          if (!state) {
            return;
          }
          state.finished = true;
          if (state.timer) {
            clearTimeout(state.timer);
            state.timer = undefined;
          }
        },
        workerEnd: () => {
          disarmWorkerCleanupDeadline();
        },
        start: async (payload) => {
          const state = fileCleanupStates.get(payload.testPath) ?? {
            finished: false,
          };
          if (state.finished) {
            return;
          }
          state.result = payload.result;
          if (state.timer) {
            clearTimeout(state.timer);
          }
          state.timer = setTimeout(() => {
            void (async () => {
              if (settled) {
                return;
              }
              settled = true;
              const message = `File fixture cleanup did not finish within ${FIXTURE_CLEANUP_TIMEOUT_MS}ms`;
              try {
                completedFiles.add(payload.testPath);
                await handleTestFileComplete(
                  createFileCleanupTimeoutResult({
                    message,
                    projectName: file.row.reportedName,
                    result: state.result,
                    testPath: payload.testPath,
                  }),
                );
                for (const pendingFile of files) {
                  if (completedFiles.has(pendingFile.testPath)) {
                    continue;
                  }
                  completedFiles.add(pendingFile.testPath);
                  await handleTestFileComplete(
                    createFileCleanupTimeoutResult({
                      message: `${message}; file was not run because the previous file cleanup timed out`,
                      projectName: pendingFile.row.reportedName,
                      testPath: pendingFile.testPath,
                    }),
                  );
                }
              } catch (error) {
                const formatted = toError(error);
                await closeContextSafely(browserContext);
                await handleFatal({
                  message: formatted.message,
                  stack: formatted.stack,
                });
              } finally {
                resolveDone?.();
              }
            })();
          }, FIXTURE_CLEANUP_TIMEOUT_MS);
          fileCleanupStates.set(payload.testPath, state);
          // The client waits for this acknowledgement before it can finish
          // the file. Coverage is collected from the acknowledged
          // file-complete message instead, after file/worker fixture cleanup
          // has run, so cleanup-only execution is included in the report.
        },
      });

      await attachHeadlessRunnerTransport(page, {
        onDispatchMessage: (envelope) => {
          const queued = dispatchQueue.then(async () => {
            try {
              const message = envelope.message;
              if (settled) {
                return;
              }
              if (message.type === 'file-start') {
                const startedPath = getTestPathKey(message.payload.testPath);
                activeFile =
                  files.find(
                    (candidate) =>
                      getTestPathKey(candidate.testPath) === startedPath,
                  ) ?? activeFile;
              }
              if (message.type === 'fatal') {
                await collectCoverage(false);
              }
              await dispatchRunnerMessage(run, files, session.id, message);
              if (message.type === 'file-complete') {
                const completedPath = message.payload.testPath;
                completedFiles.add(completedPath);
                const hasMoreFiles = completedFiles.size < files.length;
                if (hasMoreFiles && page) {
                  try {
                    await closeSecondaryPages(
                      browserContext,
                      new Set([page]),
                      FIXTURE_CLEANUP_TIMEOUT_MS,
                    );
                  } catch (error) {
                    // A wedged same-origin popup can block the shared renderer,
                    // so drop this page's coverage collector before aborting.
                    run.coverageCollectors.delete(collectFinalCoverage);
                    throw error;
                  }
                }
                await collectCoverage(hasMoreFiles && keepWorkerFixtures);
              }
              if (
                message.type === 'complete' ||
                (message.type === 'file-complete' &&
                  files.length === 1 &&
                  !keepWorkerFixtures)
              ) {
                disarmWorkerCleanupDeadline();
                markDone();
              } else if (message.type === 'fatal') {
                await abortRun();
              }
            } catch (error) {
              const formatted = toError(error);
              await handleFatal({
                message: formatted.message,
                stack: formatted.stack,
              });
              await abortRun();
            }
          });
          dispatchQueue = queued.catch(() => {});
          return queued;
        },
        onDispatchRpc: async (request) => {
          return dispatchRouter.dispatch({
            ...request,
            runToken: run.token,
            target: {
              ...request.target,
              sessionId: session.id,
              testFile: request.target?.testFile ?? activeFile.testPath,
              projectName: file.projectName,
              instanceName: file.row.instanceName,
            },
          });
        },
      });

      const inlineOptions: BrowserHostConfig = {
        ...hostOptions,
        // The runner page resolves only its own `(project, browser)` row; a
        // worker page never needs the other rows of this run.
        projects: [toWireRow(file.row)],
        snapshot: {
          updateSnapshot,
        },
        testFile: file.testPath,
        testFiles: files.map((item) => item.testPath),
        runId: `${run.token}:${session.id}`,
        // The runner resolves its `(project, instance)` runtime row through
        // this identity; results and screenshot RPCs attribute through it too.
        instanceName: file.row.instanceName,
      };
      // The first top-level document is runner.html. A second one replaces
      // the runner even on reload. Hash and history changes do not rerun
      // the init script, and child frames must not count as runner pages.
      const documentStart = '__rstest_document_start__';
      let runnerDocumentStarted = false;
      await page.exposeFunction(documentStart, () => {
        if (runnerDocumentStarted) {
          onPageDead(
            `Browser page navigated away while running ${activeFile.testPath}.`,
          );
        }
        runnerDocumentStarted = true;
      });
      await page.addInitScript(
        `if (window === window.top) window.${documentStart}();
         window.__RSTEST_BROWSER_OPTIONS__ = ${serializeForInlineScript(inlineOptions)};`,
      );

      const projectServer = projectServers.get(file.projectName);
      if (!projectServer) {
        throw new Error(
          `No browser dev server for project "${file.projectName}" (test file: ${file.testPath}).`,
        );
      }
      await page.goto(`${projectServer.origin}/runner.html`, {
        waitUntil: 'load',
      });

      const state = await Promise.race([
        donePromise.then(() => ({ type: 'done' as const })),
        crashDeferred.promise.then((reason) => ({
          type: 'crash' as const,
          reason,
        })),
        run.cancelSignal.then(() => ({ type: 'cancelled' as const })),
      ]);

      if (state.type === 'cancelled') {
        return;
      }

      if (
        state.type === 'crash' &&
        runLifecycle.isTokenActive(run.token) &&
        !run.cancelled
      ) {
        await collectRunCoverage(run);
        await handleFatal({ message: state.reason });
        await cancelRun(run, false);
      }
    } catch (error) {
      if (runLifecycle.isTokenActive(run.token) && !run.cancelled) {
        await collectRunCoverage(run);
        const formatted = toError(error);
        await handleFatal({
          message: formatted.message,
          stack: formatted.stack,
        });
        await cancelRun(run, false);
      }
    } finally {
      for (const state of fileCleanupStates.values()) {
        if (state.timer) {
          clearTimeout(state.timer);
        }
      }
      if (workerCleanupTimer) {
        clearTimeout(workerCleanupTimer);
      }
      if (sessionId) {
        fileCleanupHandlers.delete(sessionId);
      }
      run.coverageCollectors.delete(collectFinalCoverage);
      // A superseded run can hold a renderer that will never answer again:
      // its test file may have been deleted mid-flight, leaving the page
      // waiting on a chunk the bundler will never produce, and closing such
      // a page blocks for as long as the renderer stays wedged. The cycle
      // waits on this teardown for a normal end only; for an abandoned run
      // it is detached — its results are already discarded, and the
      // replacement cycle must not be held up by a page nobody is reading.
      // The lease goes back at once in that case: closing the evicted
      // browser closes this context too.
      const abandoned = run.cancelled || runLifecycle.isTokenStale(run.token);
      if (sessionId) {
        sessionRegistry.deleteById(sessionId);
      }
      run.contexts.delete(browserContext);
      if (abandoned) {
        void closeContextSafely(browserContext);
        releaseSlotLease(slot);
      } else {
        // In-band close, tracked on the slot: the next same-row batch starts
        // while this context closes in the background, and the worker releases
        // the lease only once every context it created under the lease has
        // closed. `context.close()` closes the page too, so no separate
        // `page.close()` round trip is issued.
        slot.pendingCloses.push(closeContextSafely(browserContext));
      }
    }
  };

  const runFilesWithPool = async (
    files: TestFileInfo[],
    updateSnapshot: SnapshotUpdateState = hostOptions.snapshot.updateSnapshot,
    rowFilter?: (row: BrowserProjectRuntime) => boolean,
  ): Promise<unknown[]> => {
    const rawCoverage: unknown[] = [];
    if (files.length === 0) {
      return rawCoverage;
    }

    const activeRowsByProject = rowFilter
      ? groupRowsByProject(projectRuntimeConfigs.filter(rowFilter))
      : rowsByProject;
    const expanded = expandToRows(files, activeRowsByProject);
    if (expanded.length === 0) {
      return rawCoverage;
    }

    const previous = runLifecycle.activeSession;
    if (previous) {
      await cancelRun(previous);
    }

    const run = runLifecycle.createSession((token) => ({
      ...createRunSession(token),
      contexts: new Set<BrowserProviderContext>(),
      coverageCollectors: new Set<() => Promise<void>>(),
    }));

    // Launch groups whose browser is already open go first, so a capped watch
    // pool reuses them before evicting them. `expandToRows` keeps each group
    // contiguous and the partition is stable.
    const queue = [
      ...expanded.filter((file) => launchPool.isOpen(file.row.launchKey)),
      ...expanded.filter((file) => !launchPool.isOpen(file.row.launchKey)),
    ];
    const concurrency = getHeadlessConcurrency(context, queue.length);
    const bail = context.normalizedConfig.bail;
    const bailReached = (): boolean =>
      Boolean(bail && context.stateManager.getCountOfFailedTests() >= bail);
    const nonIsolatedBatchSize = Math.max(
      1,
      bail ? 1 : Math.ceil(queue.length / Math.max(concurrency, 1)),
    );

    const worker = async (): Promise<void> => {
      // One worker slot per worker: the lease stays alive across consecutive
      // same-row batches so context closes can finish in the background while
      // the next batch starts, and it is released only after every context
      // created under it has closed.
      let workerSlot: WorkerSlot | undefined;
      try {
        while (
          queue.length > 0 &&
          !run.cancelled &&
          runLifecycle.isTokenActive(run.token)
        ) {
          // Mixed runs share one file budget with the headed lane. Acquire ahead
          // of the bail gate and the queue pop so a worker parked on the limiter
          // never picks a file against stale state; every exit below releases.
          const releaseFileSlot = await fileLimiter?.acquire();
          try {
            if (
              queue.length === 0 ||
              run.cancelled ||
              !runLifecycle.isTokenActive(run.token)
            ) {
              return;
            }
            // Cross-file bail gate (parity with the node pool's pickup-time skip
            // at `runInPool.ts`): once the cycle-wide failed count reaches `bail`,
            // drain the remaining files as skipped instead of running them. The
            // count is cycle-scoped because core clears `stateManager` ahead of
            // every cycle, a watch session's first one included — so a mixed
            // launch cannot drain this queue on the node initial cycle's
            // failures.
            if (bailReached()) {
              let skipped = queue.shift();
              while (skipped) {
                await handleTestFileComplete(
                  makeSkippedFileResult(
                    skipped.testPath,
                    skipped.row.reportedName,
                  ),
                );
                skipped = queue.shift();
              }
              return;
            }
            const next = queue.shift();
            if (!next) {
              return;
            }
            const batch = [next];
            // Batches never mix rows: a page belongs to one context/viewport pair.
            if (shareWorkerFixtures(next.row)) {
              while (
                batch.length < nonIsolatedBatchSize &&
                queue[0]?.row === next.row
              ) {
                batch.push(queue.shift()!);
              }
            }
            // A row change ends this worker's business with the old browser:
            // its contexts close before the lease goes back, and the new lease
            // is acquired after that — releasing before acquiring is what lets
            // a capped pool evict the idle old browser instead of deadlocking
            // on this worker's own lease.
            if (workerSlot && workerSlot.row !== next.row) {
              await finishSlot(workerSlot);
              workerSlot = undefined;
            }
            workerSlot ??= {
              row: next.row,
              lease: await launchPool.acquire(next.row.launchKey),
              leaseReleased: false,
              pendingCloses: [],
            };
            await runWorkerFiles(
              run,
              batch,
              workerSlot,
              rawCoverage,
              updateSnapshot,
            );
          } finally {
            // The lease must not span a file slot. Settle it before the file
            // slot is released whenever it cannot be reused next round: in a
            // mixed run the limiter can park this worker on the next
            // `acquire()` with the lease still held (file slot first, lease
            // second), and a row change makes the lease unusable regardless.
            if (
              workerSlot &&
              (fileLimiter || queue[0]?.row !== workerSlot.row)
            ) {
              await finishSlot(workerSlot);
              workerSlot = undefined;
            }
            releaseFileSlot?.();
          }
        }
      } finally {
        if (workerSlot) {
          await finishSlot(workerSlot);
        }
      }
    };

    // Any worker failure (a launch failure included) rejects the cycle: stop
    // the other workers from taking files, wait for them, then rethrow.
    let failure: { error: unknown } | undefined;
    run.done = Promise.allSettled(
      Array.from(
        { length: Math.min(queue.length, Math.max(concurrency, 1)) },
        () =>
          worker().catch(async (error) => {
            failure ??= { error };
            await cancelRun(run, false);
          }),
      ),
    ).then(() => {});

    await run.done;
    runLifecycle.clearIfActive(run);
    if (failure) {
      throw failure.error;
    }
    return rawCoverage;
  };

  // Invalidating the token first makes every late dispatch from the cancelled
  // run a no-op. Cancellation deliberately does not await run.done: the run's
  // own cycle awaits it, so a queued replacement or the session abort's runtime
  // teardown can start at once.
  //
  // This callback never tears down browser contexts. A rebuild trigger reaches
  // it inside the bundler's dev-compile hook; a page still fetching from the dev
  // server that hook is holding up cannot be closed, so the run would never end.
  // Signalling is enough: the run's own teardown closes page and context as it
  // unwinds, and every page operation it can be sitting in is bounded by the
  // driver's own timeout. On session abort, the controller destroys the runtime
  // after this callback returns.
  watchSignals.addInterrupt(async () => {
    const active = runLifecycle.activeSession;
    if (!active || active.cancelled) {
      return;
    }
    runLifecycle.invalidateActiveToken();
    await runLifecycle.cancel(active, { waitForDone: false });
  }, 'headless');

  let testTime = 0;
  let rawCoverage: unknown[] = [];
  if (!skipInitialRun) {
    const testStart = Date.now();
    rawCoverage = await runFilesWithPool(allTestFiles);
    testTime = Date.now() - testStart;
  }

  // A queued scope can go stale before its cycle is dequeued — a later trigger
  // may have rebuilt the file set without one of these files — so a path that
  // no longer resolves is skipped rather than failing the cycle beside its
  // still-valid siblings.
  const runScope = async (
    testPaths: string[],
    updateSnapshot: SnapshotUpdateState,
    rowFilter?: (row: BrowserProjectRuntime) => boolean,
  ): Promise<unknown[]> => {
    const pathSet = new Set(
      testPaths.map((testPath) => getTestPathKey(testPath)),
    );
    return runFilesWithPool(
      watchState.lastTestFiles.filter(
        (file) =>
          rowsByProject.has(file.projectName) &&
          pathSet.has(getTestPathKey(file.testPath)),
      ),
      updateSnapshot,
      rowFilter,
    );
  };

  const cancelActiveRun = async (): Promise<void> => {
    const active = runLifecycle.activeSession;
    if (!active) {
      return;
    }
    runLifecycle.invalidateActiveToken();
    await cancelRun(active, true);
  };

  const closeHeadlessLane = !isWatchMode
    ? async () => {
        sessionRegistry.clear();
      }
    : undefined;

  return {
    testTime,
    rawCoverage,
    runScope,
    cancelActiveRun,
    close: closeHeadlessLane,
  };
};
