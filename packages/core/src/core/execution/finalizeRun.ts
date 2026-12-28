import {
  cloneCoverageMapData,
  resolveAndMergeRawCoverage,
} from '../../coverage';
import { BlobReporter } from '../../reporter/blob';
import {
  computeSummary,
  needsCoveragePayload,
  shouldFlushOutputStreams,
} from '../../reporter/utils';
import type {
  Duration,
  ExecutorCycleOutcome,
  SelectedTestFile,
  SourceMapInput,
  TestRunEndPayload,
  TestRunStartPayload,
} from '../../types';
import type { CoverageProvider } from '../../types/coverage';
import {
  bgColor,
  color,
  getNoTestFilesMessage,
  isDebug,
  flushOutputStreams,
  logger,
  type TraceRun,
} from '../../utils';
import type { InternalContext } from '../../types';
import { getFileSummary } from '../../utils/testSummary';
import { toSerializedError } from '../../utils/error';
import { createDeferred, getFileTaskId } from '../../utils/helper';
import {
  drainReporterHooks,
  formatReporterError,
  recordReporterError,
} from './runnerEventSink';

const reportNoTestFiles = ({ context }: { context: InternalContext }): void => {
  if (context.command === 'watch') {
    logger.log(color.yellow('No test files found.'));
  } else {
    const code = context.normalizedConfig.passWithNoTests ? 0 : 1;
    const message = getNoTestFilesMessage({
      context,
      code,
      defaultMessage: `No test files found, exiting with code ${code}.`,
    });

    context.exitCode.raise(code);
    if (code === 0) {
      logger.log(message);
      return;
    }
    logger.error(color.red(message));
  }

  if (context.relatedFilters?.length) {
    logger.log(
      color.gray('related: '),
      context.relatedFilters.join(color.gray(', ')),
    );
  } else if (context.fileFilters?.length) {
    logger.log(
      color.gray('filter: '),
      context.fileFilters.join(color.gray(', ')),
    );
  }

  context.projects.forEach((p) => {
    if (context.projects.length > 1) {
      logger.log('');
      logger.log(color.gray('project:'), p.name);
    }
    logger.log(color.gray('root:'), p.rootPath);

    logger.log(
      color.gray('include:'),
      p.normalizedConfig.include.join(color.gray(', ')),
    );
    logger.log(
      color.gray('exclude:'),
      p.normalizedConfig.exclude.patterns.join(color.gray(', ')),
    );
  });
};

/**
 * Notifies every reporter of the run start and records each failure once.
 * Resolves to the first attributed failure when the run must abort; callers
 * propagate the abort (barrier, watch open) instead of the error itself, so
 * each failure has exactly one owner: the pending-hooks record drained by
 * finalize.
 */
export const notifyReportersOnTestRunStart = async (
  context: InternalContext,
  files: SelectedTestFile[],
): Promise<Error | undefined> => {
  const payload: TestRunStartPayload = {
    files: files.map((file) => ({
      ...file,
      testId: getFileTaskId(file.testPath),
    })),
  };
  // Selection can finish before workers exist; hold a referenced handle so a
  // hook that settles from a signal or unref'd timer is not cut off when the
  // event loop would otherwise be empty.
  const keepAlive = setInterval(() => {}, 2 ** 30);
  try {
    let firstFailure: Error | undefined;
    // Every reporter is notified even when an earlier one fails: a broken
    // reporter must not swallow the hook for the rest of the run.
    for (const [index, reporter] of context.reporters.entries()) {
      try {
        await reporter.onTestRunStart?.(payload);
      } catch (error) {
        const reporterError = formatReporterError(
          reporter,
          index,
          'onTestRunStart',
          error,
        );
        recordReporterError(context, reporterError);
        // The run cannot produce trustworthy results once a reporter failed
        // before it started, so the cycle aborts after this loop.
        firstFailure ??= reporterError;
      }
    }
    return firstFailure;
  } finally {
    clearInterval(keepAlive);
  }
};

export const createRunStartBarrier = (
  executorCount: number,
  onSelected: (files: SelectedTestFile[]) => Promise<Error | undefined>,
): Array<(files: SelectedTestFile[]) => Promise<Error | undefined>> => {
  const selections = Array.from({ length: executorCount }, () =>
    createDeferred<SelectedTestFile[]>(),
  );
  const started = Promise.all(selections.map(({ promise }) => promise)).then(
    (files) => onSelected(files.flat()),
  );
  return selections.map(({ resolve }) => (files) => {
    resolve(files);
    return started;
  });
};

export const resolveRunStatus = ({
  exitCode,
  summary,
  unhandledErrors,
}: Pick<TestRunEndPayload, 'summary' | 'unhandledErrors'> & {
  exitCode: number;
}): TestRunEndPayload['status'] =>
  unhandledErrors.length
    ? 'error'
    : exitCode !== 0 || summary.files.failed > 0
      ? 'failed'
      : 'passed';

export const notifyReportersOnTestRunEnd = async ({
  context,
  payload,
}: {
  context: InternalContext;
  payload: TestRunEndPayload;
}): Promise<void> => {
  const failures: Error[] = [];
  for (const [index, reporter] of context.reporters.entries()) {
    try {
      await reporter.onTestRunEnd?.(payload);
    } catch (error) {
      failures.push(
        formatReporterError(reporter, index, 'onTestRunEnd', error),
      );
    } finally {
      if (shouldFlushOutputStreams(reporter)) {
        await flushOutputStreams();
      }
    }
  }
  if (!failures.length) {
    return;
  }
  // The payload has already been dispatched, so these failures cannot join its
  // `unhandledErrors`. Surface them here and fail the process instead.
  context.exitCode.raise(1);
  const { printError } = await import('../../utils/error');
  for (const failure of failures) {
    logger.stderr('');
    logger.stderr(bgColor('bgRed', ' Unhandled Reporter Error '));
    await printError(
      toSerializedError(failure),
      payload.getSourcemap,
      context.rootPath,
    );
  }
};

type LifecycleStepOptions = {
  slowAfter?: number;
  slowMessage?: string;
  slowDoneMessage?: string;
};

export const runLifecycleStep = async <T>(
  label: string,
  fn: () => Promise<T>,
  options?: LifecycleStepOptions,
): Promise<T> => {
  const { slowAfter, slowMessage, slowDoneMessage } = options ?? {};
  let didShowSlowMessage = false;
  const slowTimer = slowMessage
    ? setTimeout(() => {
        didShowSlowMessage = true;
        logger.info(slowMessage);
      }, slowAfter ?? 1000)
    : undefined;

  if (!isDebug) {
    try {
      const result = await fn();
      if (didShowSlowMessage && slowDoneMessage) {
        logger.info(slowDoneMessage);
      }
      return result;
    } finally {
      if (slowTimer) {
        clearTimeout(slowTimer);
      }
    }
  }

  const startTime = Date.now();
  logger.debug(`lifecycle: start ${label}`);

  try {
    const result = await fn();
    logger.debug(`lifecycle: finish ${label} (${Date.now() - startTime}ms)`);
    if (didShowSlowMessage && slowDoneMessage) {
      logger.info(slowDoneMessage);
    }
    return result;
  } catch (error) {
    logger.debug(`lifecycle: fail ${label} (${Date.now() - startTime}ms)`);
    throw error;
  } finally {
    if (slowTimer) {
      clearTimeout(slowTimer);
    }
  }
};

/**
 * The single finalize implementation shared by node-only, browser-only, and
 * mixed runs. Reduces every executor's {@link ExecutorCycleOutcome} into the
 * run verdict: merged results/errors, summed duration, coverage merge + report,
 * reporter `onTestRunEnd`, exit code, and the bail message.
 */
export async function finalizeRunCycle(
  context: InternalContext,
  {
    outcomes,
    duration,
    mode,
    isWatchMode,
    getInterruptSignal = () => undefined,
    isClosing = () => false,
    cancelled = false,
    reportersStarted = true,
    coverageProvider,
    reportOnFailure,
    traceRun,
  }: {
    outcomes: ExecutorCycleOutcome[];
    duration: Duration;
    mode: 'all' | 'on-demand';
    isWatchMode: boolean;
    getInterruptSignal?: () => NodeJS.Signals | undefined;
    /** Whether watch session teardown has started mid-cycle. */
    isClosing?: () => boolean;
    /** Whether this cycle was explicitly cancelled via programmatic watch cancel. */
    cancelled?: boolean;
    /**
     * Whether `onTestRunStart` fired for this cycle. False finalizes state
     * without `onTestRunEnd` or a coverage report: a run cancelled before it
     * started, or a watch cycle that ran nothing and has nothing to report.
     */
    reportersStarted?: boolean;
    coverageProvider: CoverageProvider | null;
    reportOnFailure: boolean;
    /**
     * The cycle's trace buffer — the one the run loop rotated in for it, so a
     * cycle's spans and the events an executor emitted during it land together.
     */
    traceRun: TraceRun;
  },
): Promise<void> {
  // Combined route-aware source map resolver: try each executor's resolver in
  // order, fall through to null when none handles the path.
  const getSourcemap = async (
    sourcePath: string,
  ): Promise<SourceMapInput | null> => {
    for (const outcome of outcomes) {
      const resolved = await outcome.resolveSourcemap?.(sourcePath);
      if (resolved?.handled) {
        return resolved.sourcemap;
      }
    }
    return null;
  };

  const results = outcomes.flatMap((o) => o.results);
  const testResults = outcomes.flatMap((o) => o.testResults);
  // The run-start failure has a single owner: it is recorded once by
  // `notifyReportersOnTestRunStart` and aborted consumers contribute nothing.
  const errors = [
    ...outcomes.flatMap((o) => o.errors),
    ...(await drainReporterHooks(context)),
  ];

  const isAborted = () =>
    cancelled || Boolean(getInterruptSignal()) || isClosing();

  // Coverage flows through the outcome contract: merge every executor's istanbul
  // `map` into the run's map, then resolve the concatenated v8 `raw` batches.
  // Each executor owns its own per-file merge (node in the pool, browser at
  // outcome assembly), so nothing is read off individual results here.
  const mergedCoverageMap = isAborted()
    ? undefined
    : coverageProvider?.createCoverageMap();
  if (mergedCoverageMap) {
    await traceRun.span('coverage:merge-maps', 'coverage', () => {
      for (const outcome of outcomes) {
        if (outcome.coverage?.map) {
          mergedCoverageMap.merge(outcome.coverage.map);
        }
      }
    });
  }

  const loadCoverageResources = async (
    filenames: string[],
    resource: 'loadAssetFiles' | 'loadSourceMaps',
  ) => {
    const loadedResources: Record<string, string> = {};
    await Promise.all(
      outcomes.map(async (outcome) => {
        const load = outcome.coverage?.[resource];
        Object.assign(loadedResources, await load?.(filenames));
      }),
    );
    return loadedResources;
  };

  const rawCoverageResults = outcomes.flatMap((o) => o.coverage?.raw ?? []);
  await resolveAndMergeRawCoverage({
    coverageProvider: isAborted() ? null : coverageProvider,
    mergedCoverageMap,
    rawCoverageResults,
    resolveOptions: {
      loadAssetFiles: (filenames) =>
        loadCoverageResources(filenames, 'loadAssetFiles'),
      loadSourceMaps: (filenames) =>
        loadCoverageResources(filenames, 'loadSourceMaps'),
    },
    runCoverageStep: (name, fn, options) =>
      traceRun.span(name, 'coverage', () =>
        runLifecycleStep(name, fn, options),
      ),
  });

  const isFailure =
    results.some((r) => r.status === 'failed') || errors.length > 0;
  const noTestsDiscovered = results.length === 0 && errors.length === 0;
  let testPaths = outcomes.flatMap((o) => o.testPaths);
  if (cancelled) {
    const startedPaths = new Set<string>([
      ...context.stateManager.testModules.map((file) => file.testPath),
      ...Array.from(context.stateManager.runningModules.keys(), (key) =>
        key.slice(key.indexOf('\0') + 1),
      ),
    ]);
    testPaths = testPaths.filter((testPath) => startedPaths.has(testPath));
  }
  const deletedTestPaths = outcomes.flatMap((o) => o.deletedTestPaths ?? []);

  if (getInterruptSignal()) {
    // Rebuild the one-shot run's case list from the event sink. An interrupted
    // executor may lose its batch, or publish cases for a file it never finishes.
    const { testModules, runningModules } = context.stateManager;
    context.reporterResults.testResults = [];
    context.updateReporterResultState(testModules, [
      ...testModules.flatMap((file) => file.results),
      ...Array.from(runningModules.values()).flatMap((file) => file.results),
    ]);
  } else {
    context.updateReporterResultState(results, testResults, deletedTestPaths);
  }

  // Only a scope the user chose says so; a rebuild's empty scope is not a run
  // (see `InternalContext.openReporterRun`).
  if (!isAborted() && noTestsDiscovered && mode === 'all') {
    reportNoTestFiles({ context });
  }

  if (!cancelled && isFailure) {
    context.exitCode.raise(1);
  }

  // Only clone when a reporter (blob, custom, or programmatic API capture)
  // consumes `payload.coverage`; built-in CLI reporters ignore it.
  const collectedCoverage =
    !isAborted() &&
    reportersStarted &&
    mergedCoverageMap &&
    needsCoveragePayload(context.reporters)
      ? await traceRun.span('coverage:clone-map', 'coverage', () =>
          cloneCoverageMapData(mergedCoverageMap),
        )
      : undefined;

  const defersCoverageReport =
    coverageProvider?.supportsDeferredCoverageFinalization === true &&
    context.reporters.some((reporter) => reporter instanceof BlobReporter);

  // Coverage and trace finalization run before the payload so it carries the
  // final verdict. A failure in either must not break the run-start/run-end
  // pair: remember it, dispatch run end, then surface it.
  let finalizeError: unknown;
  try {
    // Blob output is a merge input, so final filtering, untested-file
    // backfill, reports, and thresholds belong to the merge-reports process
    // that sees the complete coverage map rather than to every partial shard.
    if (
      !isAborted() &&
      reportersStarted &&
      coverageProvider &&
      !defersCoverageReport &&
      (!isFailure || reportOnFailure)
    ) {
      const { generateCoverage } = await import('../../coverage/generate');
      await runLifecycleStep(
        'coverage report generation',
        async () =>
          !isAborted() &&
          generateCoverage(
            context,
            mergedCoverageMap!,
            coverageProvider,
            traceRun.span,
          ),
      );
    }

    await runLifecycleStep('trace run finalize', () => traceRun.finalize());
  } catch (error) {
    finalizeError = error;
  }

  if (reportersStarted) {
    const reporterResults = context.reporterResults.results;
    const interruptedBy = getInterruptSignal();
    const summary = computeSummary(reporterResults);
    if (interruptedBy) {
      summary.tests = getFileSummary(context.reporterResults.testResults);
    }
    const unhandledErrors = errors.map(toSerializedError);
    await runLifecycleStep('reporter onTestRunEnd', () =>
      notifyReportersOnTestRunEnd({
        context,
        payload: {
          ...(interruptedBy && { interruptedBy }),
          ...(cancelled && { cancelled: true }),
          results: reporterResults,
          testResults: context.reporterResults.testResults,
          summary,
          status: resolveRunStatus({
            exitCode: context.exitCode.current,
            summary,
            unhandledErrors,
          }),
          coverage: collectedCoverage,
          duration,
          getSourcemap,
          unhandledErrors,
          snapshotSummary: context.snapshotManager.summary,
          rerunTestPaths: isWatchMode ? testPaths : undefined,
        },
      }),
    );
  }

  if (finalizeError) {
    throw finalizeError;
  }

  if (!isAborted() && isFailure) {
    const bail = context.normalizedConfig.bail;
    if (bail && context.stateManager.getCountOfFailedTests() >= bail) {
      logger.log(
        color.yellow(
          `Test run aborted due to reaching the bail limit of ${bail} failed test(s).`,
        ),
      );
    }
  }
}
