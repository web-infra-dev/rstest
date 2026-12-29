import {
  type BrowserTestExecutor,
  type BrowserTestRunResult,
  buildBrowserCoverageMap,
  type CreateBrowserExecutorOptions,
  type ExecutorCycleOutcome,
  type ExecutorInvalidationCallback,
  type ExecutorRunCycleOptions,
  type InternalContext,
  type ListCommandResult,
  type TestFileResult,
} from '@rstest/core/internal/browser';
import { validateBrowserCoverageConfig } from './configValidation';
import { listBrowserTests, runBrowserController } from './hostController';
import type { BrowserWatchSession } from './schedulerSeam';
import { cleanupWatchRuntime } from './watchRuntime';

const emptyOutcome = (): ExecutorCycleOutcome => ({
  results: [],
  testResults: [],
  errors: [],
  testPaths: [],
  duration: { buildTime: 0, testTime: 0 },
});

/**
 * The browser side of the {@link TestExecutor} seam. It delegates into the
 * existing `hostController` in place (no file split this phase) and adapts the
 * host's `BrowserTestRunResult` into the shared `ExecutorCycleOutcome`.
 *
 * Watch and non-watch differ only in what one `runCycle` means. Non-watch: one
 * `runBrowserController` invocation that returns a deferred `close`. Watch: the
 * first cycle boots the persistent runtime and hands back a live
 * {@link BrowserWatchSession}; every cycle after it is a rerun the host's own
 * triggers signalled through `onInvalidate` and core scheduled. Either way core
 * finalizes, so this adapter never touches reporters or the exit code.
 */
export async function createBrowserExecutor(
  context: InternalContext,
  options: CreateBrowserExecutorOptions,
): Promise<BrowserTestExecutor> {
  const {
    projects,
    coverageProvider,
    getCoverageProvider = () => coverageProvider,
    autoRun = true,
    shardedEntries,
    freezeShardedEntries,
    filesOnly,
    allowEmptyRun,
    appliedModifyRstestConfigEnvironments,
  } = options;
  const isWatchMode = context.command === 'watch';
  let currentAutoRun = autoRun;
  let deferredClose: (() => Promise<void>) | undefined;
  const abortController = new AbortController();
  // A close racing a launching cycle sees no deferredClose yet and would leak
  // the launching browser and servers, so close waits for the cycle to settle.
  let inFlightCycle: Promise<unknown> | undefined;
  // Registered before the first cycle: booting the runtime installs the watch
  // triggers, and the first rebuild can signal as soon as it does.
  let invalidationCallback: ExecutorInvalidationCallback | undefined;
  let watchSession: BrowserWatchSession | undefined;

  // Merge the host's per-file Istanbul coverage, then preserve browser V8 raw
  // batches for the shared core finalizer to remap on the host.
  const foldOutcome = (
    result: BrowserTestRunResult | void,
  ): ExecutorCycleOutcome => {
    if (!result) {
      return emptyOutcome();
    }
    const map = buildBrowserCoverageMap(
      result.results as TestFileResult[],
      context.normalizedConfig.coverage.provider === 'istanbul'
        ? getCoverageProvider()
        : null,
    );
    return {
      results: result.results,
      testResults: result.testResults,
      errors: result.unhandledErrors ?? [],
      failure: result.failure,
      testPaths: result.results.map((r) => r.testPath),
      duration: {
        buildTime: result.duration.buildTime,
        testTime: result.duration.testTime,
      },
      coverage:
        map?.files().length || result.rawCoverage?.length
          ? {
              map: map?.toJSON(),
              raw: result.rawCoverage,
              loadAssetFiles: result.loadAssetFiles,
              loadSourceMaps: result.loadSourceMaps,
            }
          : undefined,
      resolveSourcemap: result.resolveSourcemap,
    };
  };

  return {
    name: 'browser',
    projects,
    async init(): Promise<void> {
      // Server/provider launch stays inside `runBrowserController` (delegate in
      // place). Kept as an explicit hook so the plan → init → runCycle barrier
      // holds structurally for both executors, and so browser-side work that
      // must precede the first cycle has somewhere to go.
    },
    async runCycle(
      opts: ExecutorRunCycleOptions,
    ): Promise<ExecutorCycleOutcome> {
      if (watchSession) {
        // A watch rerun: invalidations carry the host-resolved scope, while
        // programmatic reruns resolve their own scope without draining
        // queued invalidation scopes.
        const cycle = watchSession.runCycle({
          testPaths: opts.fileFilters,
          updateSnapshot: opts.updateSnapshot,
          onSelected: opts.onSelected,
          fromInvalidation: opts.fromInvalidation,
          rawFileFilters: opts.rawFileFilters,
          projectFilter: opts.projectFilter,
          signal: opts.signal,
        });
        inFlightCycle = cycle;
        try {
          return await cycle;
        } finally {
          inFlightCycle = undefined;
        }
      }

      const cycle = runBrowserController(context, {
        projects,
        shardedEntries,
        freezeShardedEntries,
        allowEmptyRun,
        appliedModifyRstestConfigEnvironments,
        onTraceEvents: opts.onTraceEvents,
        signal: abortController.signal,
        onSelected: opts.onSelected,
        env: opts.env,
        updateSnapshot: opts.updateSnapshot,
        autoRun: currentAutoRun,
        getCoverageProvider,
        // Keep non-async so folded cycles preserve exact Promise identity for browserWatchCoordinator.
        onInvalidate: isWatchMode
          ? (hint) => invalidationCallback?.(hint)
          : undefined,
      });
      inFlightCycle = cycle;
      try {
        const result = await cycle;
        // Non-watch runs return a deferred `close`; collapse teardown into the
        // shared `executors.close()` exit path.
        deferredClose = result?.close;
        watchSession = result?.watchSession;
        return foldOutcome(result);
      } finally {
        inFlightCycle = undefined;
      }
    },
    async prepareWatch(opts): Promise<void> {
      if (watchSession) {
        return;
      }
      const cycle = runBrowserController(context, {
        projects,
        shardedEntries,
        freezeShardedEntries,
        allowEmptyRun: true,
        appliedModifyRstestConfigEnvironments,
        onTraceEvents: opts?.onTraceEvents,
        signal: abortController.signal,
        env: opts?.env,
        skipInitialRun: true,
        autoRun: currentAutoRun,
        getCoverageProvider,
        onInvalidate: isWatchMode
          ? (hint) => invalidationCallback?.(hint)
          : undefined,
      });
      inFlightCycle = cycle;
      try {
        const result = await cycle;
        watchSession = result?.watchSession;
        if (result?.unhandledErrors?.length) {
          throw result.unhandledErrors[0];
        }
      } finally {
        inFlightCycle = undefined;
      }
    },
    setAutoRun(enabled: boolean): void {
      currentAutoRun = enabled;
      watchSession?.setAutoRun(enabled);
    },
    validateCoverage(coverage, provider, projectFilter): void {
      validateBrowserCoverageConfig(context, coverage, provider, projectFilter);
    },
    onInvalidate(cb: ExecutorInvalidationCallback): void {
      invalidationCallback = cb;
    },
    async requestRerun(
      testPaths?: string[],
      updateSnapshot?: ExecutorRunCycleOptions['updateSnapshot'],
    ): Promise<void> {
      // Core arms rerun shortcuts only after startup establishes the session.
      await watchSession!.requestRerun(testPaths, updateSnapshot);
    },
    async collect(opts): Promise<{ list: ListCommandResult[] }> {
      const pending = listBrowserTests(context, {
        projects,
        shardedEntries,
        freezeShardedEntries,
        filesOnly,
        appliedModifyRstestConfigEnvironments,
        env: opts.env,
      });
      inFlightCycle = pending;
      try {
        const { list, close } = await pending;
        deferredClose = close;
        return { list };
      } finally {
        inFlightCycle = undefined;
      }
    },
    async interrupt(): Promise<void> {
      abortController.abort();
    },
    async close(): Promise<void> {
      if (inFlightCycle) {
        // A rejected cycle cleans up host-side; settling is all that's needed.
        await inFlightCycle.catch(() => undefined);
      }
      if (isWatchMode) {
        // The watch runtime spans every cycle, so it is not a per-cycle
        // deferred close — the executor is its owner.
        watchSession = undefined;
        await cleanupWatchRuntime();
        return;
      }
      const close = deferredClose;
      deferredClose = undefined;
      await close?.();
    },
  };
}
