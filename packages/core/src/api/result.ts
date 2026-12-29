import { resolveRunStatus } from '../core/execution/finalizeRun';
import {
  computeSummary,
  markInternalReporter,
  markReporterSkipsStreamFlush,
} from '../reporter/utils';
import type { InternalContext, Reporter } from '../types';
import type { TestRunResult, WatchOptions } from './types';

export type WatchTestRunResult = TestRunResult & { rerunTestPaths: string[] };

export type ResultReporter = {
  reporter: Reporter;
  nextResult(): Promise<TestRunResult>;
  clearLastResult(): void;
  consumeLastResult(): WatchTestRunResult | undefined;
  createCancelledResult(): WatchTestRunResult;
};

export function createResultReporter(
  context: InternalContext,
  { onResult }: Pick<WatchOptions, 'onResult'> = {},
): ResultReporter {
  let captured: TestRunResult | undefined;
  let lastResult: WatchTestRunResult | undefined;
  let resolveResult: ((result: TestRunResult) => void) | undefined;

  const removeCycleEndListener = context.exitCode.onCycleEnd(() => {
    if (!captured) {
      return;
    }
    const trace = context.getTraceOutput?.();
    const result: TestRunResult = {
      ...captured,
      // Global teardown (or a reporter closing hook) can raise the exit code
      // after the payload was dispatched, so the resolved result still reports
      // the failure even though `onTestRunEnd` kept its captured status.
      status:
        captured.status === 'passed' && context.exitCode.current !== 0
          ? 'failed'
          : captured.status,
      ...(trace && { trace }),
    };
    captured = undefined;
    const watchResult: WatchTestRunResult = {
      ...result,
      rerunTestPaths: result.rerunTestPaths ?? [],
    };
    lastResult = watchResult;
    resolveResult?.(result);
    resolveResult = undefined;
    if (onResult) {
      try {
        Promise.resolve(onResult(watchResult)).catch(() => {});
      } catch {
        // A host callback cannot interrupt or close the watch session, whether
        // it throws synchronously or rejects asynchronously.
      }
    }
  });

  const reporter: Reporter = {
    onTestRunEnd({ getSourcemap: _getSourcemap, ...payload }) {
      captured = {
        ...payload,
        // The next watch cycle mutates the reporter's live arrays.
        results: [...payload.results],
        testResults: [...payload.testResults],
      };
    },
    onExit() {
      captured = undefined;
      lastResult = undefined;
      resolveResult = undefined;
      removeCycleEndListener();
    },
  };
  markInternalReporter(reporter);
  markReporterSkipsStreamFlush(reporter);

  return {
    reporter,
    nextResult: () =>
      new Promise<TestRunResult>((resolve) => {
        resolveResult = resolve;
      }),
    clearLastResult: () => {
      lastResult = undefined;
    },
    consumeLastResult: () => {
      const result = lastResult;
      lastResult = undefined;
      return result;
    },
    createCancelledResult: () => {
      const results = [...context.reporterResults.results];
      const testResults = [...context.reporterResults.testResults];
      const summary = computeSummary(results);
      const trace = context.getTraceOutput?.();
      return {
        status: resolveRunStatus({
          exitCode: context.exitCode.current,
          summary,
          unhandledErrors: [],
        }),
        cancelled: true,
        results,
        testResults,
        summary,
        duration: { totalTime: 0, buildTime: 0, testTime: 0 },
        snapshotSummary: context.snapshotManager.summary,
        unhandledErrors: [],
        rerunTestPaths: [],
        ...(trace && { trace }),
      };
    },
  };
}
