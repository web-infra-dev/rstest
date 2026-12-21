import { Writable } from 'node:stream';
import { createResultReporter } from '../../src/api/result';
import { withDefaultConfig } from '../../src/config';
import { createExitCode } from '../../src/core/execution/exitCode';
import {
  finalizeRunCycle,
  notifyReportersOnTestRunEnd,
  notifyReportersOnTestRunStart,
} from '../../src/core/execution/finalizeRun';
import {
  createRunnerEventSink,
  drainReporterHooks,
  recordReporterError,
} from '../../src/core/execution/runnerEventSink';
import { TestStateManager } from '../../src/core/execution/stateManager';
import { Rstest } from '../../src/core/rstest';
import { BlobReporter } from '../../src/reporter/blob';
import {
  needsCoveragePayload,
  shouldFlushOutputStreams,
} from '../../src/reporter/utils';
import type {
  InternalContext,
  Reporter,
  TestRunEndPayload,
} from '../../src/types';
import type {
  CoverageMap,
  CoverageMapData,
  CoverageProvider,
} from '../../src/types/coverage';
import { logger, noopTraceSpan } from '../../src/utils';
import { emptyRunEndPayload } from '../reporter/helpers';

describe('finalizeRunCycle', () => {
  it('counts a case once when the browser publishes it before interrupted finalization', async () => {
    const context = new Rstest(
      { cwd: process.cwd(), command: 'run', projects: [] },
      {},
    );
    const onTestRunEnd = rs.fn<NonNullable<Reporter['onTestRunEnd']>>();
    context.reporters = [{ onTestRunEnd }];
    const sink = createRunnerEventSink(context, context.normalizedConfig);
    const browserCase = await sink.onTestCaseResult({
      testId: 'case-1',
      name: 'partial',
      project: 'browser',
      testPath: '/shared.test.ts',
      status: 'failed',
      errors: [{ message: 'browser failure' }],
    });
    const nodeCase = await sink.onTestCaseResult({
      ...browserCase,
      project: 'node',
      status: 'passed',
      errors: [],
    });
    // The headed controller can return its cases before the file itself ends.
    context.updateReporterResultState([], [browserCase]);
    context.exitCode.raise(143);
    await finalizeRunCycle(context, {
      outcomes: [
        {
          results: [],
          testResults: [browserCase],
          testPaths: [browserCase.testPath],
          errors: [],
          duration: { buildTime: 0, testTime: 0 },
        },
      ],
      duration: { totalTime: 0, testTime: 0, buildTime: 0 },
      mode: 'all',
      isWatchMode: false,
      getInterruptSignal: () => 'SIGTERM',
      coverageProvider: null,
      reportOnFailure: false,
      traceRun: {
        onEvents: undefined,
        span: noopTraceSpan,
        finalize: async () => {},
      },
    });
    const [payload] = onTestRunEnd.mock.calls[0]!;
    expect(payload.results).toEqual([]);
    expect(payload.summary.tests).toMatchObject({
      total: 2,
      failed: 1,
      passed: 1,
    });
    expect(payload.testResults).toEqual([browserCase, nodeCase]);
  });

  it.for(['none', 'pre-start', 'before', 'reporter', 'raw', 'coverage'])(
    'finalizes blob runs with interruption at %s',
    async (phase) => {
      let interrupted = phase === 'before' || phase === 'pre-start';
      const generatedReports: number[] = [];
      const collectedFile = {
        path: '/collected.ts',
        statementMap: {},
        fnMap: {},
        branchMap: {},
        s: { 0: 3 },
        f: {},
        b: {},
      };
      const coverageData: CoverageMapData = { '/collected.ts': collectedFile };
      const coverageMap: CoverageMap = {
        data: {},
        addFileCoverage() {},
        files: () => [],
        fileCoverageFor() {
          throw new Error('No file coverage');
        },
        filter() {
          delete coverageData['/collected.ts'];
        },
        getCoverageSummary() {
          throw new Error('No coverage summary');
        },
        merge() {},
        toJSON: () => coverageData,
      };
      const coverageProvider = {
        init() {},
        collect: () => null,
        async resolveRawCoverage() {
          if (phase === 'raw') {
            await Promise.resolve();
            interrupted = true;
            context.exitCode.raise(130);
          }
          return null;
        },
        createCoverageMap: () => coverageMap,
        generateCoverageForUntestedFiles: async () => [],
        async generateReports() {
          generatedReports.push(1);
          if (phase === 'coverage') context.exitCode.raise(1);
        },
        cleanup() {},
      } satisfies CoverageProvider;
      const blobReporter = Object.create(
        BlobReporter.prototype,
      ) as BlobReporter;
      blobReporter.onTestRunEnd = rs.fn(async (payload) => {
        if (!interrupted) {
          expect(payload.coverage).toEqual({ '/collected.ts': collectedFile });
          expect(coverageData).toEqual({});
        }
        if (phase === 'coverage') {
          expect(payload.status).toBe('failed');
          expect(generatedReports).toEqual([1]);
        }
        if (phase === 'reporter') {
          await Promise.resolve();
          interrupted = true;
          context.exitCode.raise(130);
        }
      });
      const finalizeTrace = rs.fn(async () => {});

      const context = {
        command: 'run',
        rootPath: process.cwd(),
        normalizedConfig: withDefaultConfig({ passWithNoTests: true }),
        projects: [],
        reporters: [blobReporter],
        stateManager: new TestStateManager(),
        reporterResults: { results: [], testResults: [] },
        snapshotManager: { summary: {} },
        exitCode: createExitCode(),
        updateReporterResultState: rs.fn(),
      } as unknown as InternalContext;

      if (interrupted) context.exitCode.raise(130);
      await finalizeRunCycle(context, {
        duration: { totalTime: 0, testTime: 0, buildTime: 0 },
        outcomes: [
          {
            results: [],
            testResults: [],
            errors: [],
            testPaths: [],
            duration: { buildTime: 0, testTime: 0 },
            coverage: { raw: [{}] },
          },
        ],
        mode: 'all',
        isWatchMode: false,
        getInterruptSignal: () => (interrupted ? 'SIGINT' : undefined),
        reportersStarted: phase !== 'pre-start',
        coverageProvider,
        reportOnFailure: false,
        traceRun: {
          onEvents: undefined,
          span: noopTraceSpan,
          finalize: finalizeTrace,
        },
      });

      expect(generatedReports).toEqual(
        interrupted && phase !== 'reporter' ? [] : [1],
      );
      expect(blobReporter.onTestRunEnd).toHaveBeenCalledTimes(
        phase === 'pre-start' ? 0 : 1,
      );
      expect(context.updateReporterResultState).toHaveBeenCalledTimes(1);
      expect(finalizeTrace).toHaveBeenCalledTimes(1);
      expect(context.exitCode.current).toBe(
        interrupted ? 130 : phase === 'coverage' ? 1 : 0,
      );
    },
  );

  it('skips cloning coverage data when only built-in non-blob reporters are active', async () => {
    const context = new Rstest(
      { cwd: process.cwd(), command: 'run', projects: [] },
      {
        passWithNoTests: true,
        reporters: [
          ['default', { summary: false }],
          ['dot', { summary: false }],
        ],
      },
    );
    await context.initializeReporters();
    expect(needsCoveragePayload(context.reporters)).toBe(false);

    const toJSON = rs.fn<CoverageMap['toJSON']>(() => ({}));
    const coverageMap: CoverageMap = {
      data: {},
      addFileCoverage() {},
      files: () => [],
      fileCoverageFor() {
        throw new Error('No file coverage');
      },
      filter() {},
      getCoverageSummary() {
        throw new Error('No coverage summary');
      },
      merge() {},
      toJSON,
    };
    const coverageProvider = {
      init() {},
      collect: () => null,
      createCoverageMap: () => coverageMap,
      generateCoverageForUntestedFiles: async () => [],
      generateReports: async () => {},
      cleanup() {},
    } satisfies CoverageProvider;

    await finalizeRunCycle(context, {
      outcomes: [
        {
          results: [],
          testResults: [],
          testPaths: [],
          errors: [],
          duration: { buildTime: 0, testTime: 0 },
        },
      ],
      duration: { totalTime: 0, testTime: 0, buildTime: 0 },
      mode: 'all',
      isWatchMode: false,
      coverageProvider,
      reportOnFailure: false,
      traceRun: {
        onEvents: undefined,
        span: noopTraceSpan,
        finalize: async () => {},
      },
    });

    expect(toJSON).not.toHaveBeenCalled();
  });

  it('clones coverage data for custom and blob reporters', async () => {
    const onTestRunEnd = rs.fn<NonNullable<Reporter['onTestRunEnd']>>();
    const collectedFile = {
      path: '/collected.ts',
      statementMap: {},
      fnMap: {},
      branchMap: {},
      s: { 0: 1 },
      f: {},
      b: {},
    };
    const coverageData: CoverageMapData = { '/collected.ts': collectedFile };
    const toJSON = rs.fn<CoverageMap['toJSON']>(() => coverageData);
    const coverageMap: CoverageMap = {
      data: {},
      addFileCoverage() {},
      files: () => [],
      fileCoverageFor() {
        throw new Error('No file coverage');
      },
      filter() {
        delete coverageData['/collected.ts'];
      },
      getCoverageSummary() {
        throw new Error('No coverage summary');
      },
      merge() {},
      toJSON,
    };
    const coverageProvider = {
      init() {},
      collect: () => null,
      createCoverageMap: () => coverageMap,
      generateCoverageForUntestedFiles: async () => [],
      generateReports: async () => {},
      cleanup() {},
    } satisfies CoverageProvider;

    const context = new Rstest(
      { cwd: process.cwd(), command: 'run', projects: [] },
      {
        passWithNoTests: true,
        reporters: [['default', { summary: false }], { onTestRunEnd }],
      },
    );
    await context.initializeReporters();
    expect(needsCoveragePayload(context.reporters)).toBe(true);

    await finalizeRunCycle(context, {
      outcomes: [
        {
          results: [],
          testResults: [],
          testPaths: [],
          errors: [],
          duration: { buildTime: 0, testTime: 0 },
        },
      ],
      duration: { totalTime: 0, testTime: 0, buildTime: 0 },
      mode: 'all',
      isWatchMode: false,
      coverageProvider,
      reportOnFailure: false,
      traceRun: {
        onEvents: undefined,
        span: noopTraceSpan,
        finalize: async () => {},
      },
    });

    expect(toJSON).toHaveBeenCalledTimes(1);
    expect(onTestRunEnd.mock.calls[0]?.[0].coverage).toEqual({
      '/collected.ts': collectedFile,
    });

    const blobContext = new Rstest(
      { cwd: process.cwd(), command: 'run', projects: [] },
      { reporters: ['blob'] },
    );
    await blobContext.initializeReporters();
    expect(needsCoveragePayload(blobContext.reporters)).toBe(true);
  });

  it('tracks stream flushing internally per reporter without exposing it on Reporter', async () => {
    const createWritable = () =>
      new Writable({
        write(_chunk, _encoding, callback) {
          callback();
        },
      });
    const customLogger = {
      outputStream: createWritable(),
      errorStream: createWritable(),
      getColumns: () => 80,
    };

    const context = new Rstest(
      { cwd: process.cwd(), command: 'run', projects: [] },
      {
        reporters: [
          ['default', { summary: false }],
          ['default', { summary: false, logger: customLogger }],
          ['dot', { summary: false }],
          ['dot', { summary: false, logger: customLogger }],
          'github-actions',
          'blob',
          { onTestRunEnd() {} },
        ],
      },
    );
    await context.initializeReporters();
    const capture = createResultReporter(context);
    onTestFinished(async () => {
      for (const reporter of context.reporters) {
        await reporter.onExit?.();
      }
      await capture.reporter.onExit?.();
    });

    expect(context.reporters.map(shouldFlushOutputStreams)).toEqual([
      true,
      false,
      true,
      false,
      true,
      false,
      true,
    ]);
    expect(shouldFlushOutputStreams(capture.reporter)).toBe(false);

    const flushWrite = ((
      _chunk: string | Uint8Array,
      encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
      cb?: (err?: Error | null) => void,
    ) => {
      const done = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
      done?.();
      return true;
    }) as typeof process.stdout.write; // Overloaded Writable.write signature.
    const stdoutWrite = rs
      .spyOn(process.stdout, 'write')
      .mockImplementation(flushWrite);
    const stderrWrite = rs
      .spyOn(process.stderr, 'write')
      .mockImplementation(flushWrite);
    onTestFinished(() => {
      stdoutWrite.mockRestore();
      stderrWrite.mockRestore();
    });

    const skippedContext = new Rstest(
      { cwd: process.cwd(), command: 'run', projects: [] },
      {},
    );
    skippedContext.reporters = [capture.reporter];
    await notifyReportersOnTestRunEnd({
      context: skippedContext,
      payload: { ...emptyRunEndPayload },
    });
    expect(stdoutWrite).not.toHaveBeenCalled();
    expect(stderrWrite).not.toHaveBeenCalled();

    const flushingContext = new Rstest(
      { cwd: process.cwd(), command: 'run', projects: [] },
      {},
    );
    flushingContext.reporters = [{ onTestRunEnd() {} }];
    await notifyReportersOnTestRunEnd({
      context: flushingContext,
      payload: { ...emptyRunEndPayload },
    });
    expect(stdoutWrite).toHaveBeenCalledTimes(1);
    expect(stderrWrite).toHaveBeenCalledTimes(1);
  });
});

describe('run-level reporter hook failures', () => {
  const makeReporterContext = (reporters: Reporter[]): InternalContext =>
    ({
      command: 'run',
      rootPath: process.cwd(),
      normalizedConfig: withDefaultConfig({ passWithNoTests: true }),
      projects: [],
      reporters,
      reporterResults: { results: [], testResults: [] },
      snapshotManager: { summary: {} },
      exitCode: createExitCode(),
      updateReporterResultState: rs.fn(),
    }) as unknown as InternalContext;

  it('notifies every reporter on run start and records each failure with attribution', async () => {
    const calls: string[] = [];
    class BrokenReporter {
      onTestRunStart() {
        calls.push('broken');
        throw new Error('run-start boom');
      }
    }
    const context = makeReporterContext([
      new BrokenReporter(),
      {
        onTestRunStart() {
          calls.push('anonymous');
          throw new Error('anonymous boom');
        },
      },
      {
        onTestRunStart() {
          calls.push('healthy');
        },
      },
    ]);

    const firstFailure = await notifyReportersOnTestRunStart(context, [
      { testPath: '/root/a.test.ts', project: 'default' },
    ]);
    expect(firstFailure?.message).toBe(
      'Reporter BrokenReporter (#1) onTestRunStart failed: run-start boom',
    );
    expect(calls).toEqual(['broken', 'anonymous', 'healthy']);
    expect(
      (await drainReporterHooks(context)).map((error) => error.message),
    ).toEqual([
      'Reporter BrokenReporter (#1) onTestRunStart failed: run-start boom',
      'Reporter <anonymous> (#2) onTestRunStart failed: anonymous boom',
    ]);
  });

  it('keeps notifying reporters on run end and fails the process after the payload', async () => {
    const calls: string[] = [];
    class BrokenReporter {
      onTestRunEnd() {
        calls.push('broken');
        throw new Error('run-end boom');
      }
    }
    const context = makeReporterContext([
      new BrokenReporter(),
      {
        onTestRunEnd() {
          calls.push('healthy');
        },
      },
    ]);
    const stderr = rs
      .spyOn(logger, 'stderr')
      .mockImplementation(() => undefined);
    onTestFinished(() => {
      stderr.mockRestore();
    });

    await notifyReportersOnTestRunEnd({
      context,
      payload: { ...emptyRunEndPayload },
    });

    expect(calls).toEqual(['broken', 'healthy']);
    expect(context.exitCode.current).toBe(1);
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('Unhandled Reporter Error'),
    );
  });

  it('records one reporter failure once when the run start aborts every executor', async () => {
    const recordedError = new Error(
      'Reporter BrokenReporter (#1) onTestRunStart failed: run-start boom',
    );
    const payloads: TestRunEndPayload[] = [];
    const context = makeReporterContext([
      {
        onTestRunEnd(payload) {
          payloads.push(payload);
        },
      },
    ]);
    recordReporterError(context, recordedError);
    // Aborted executors contribute empty outcomes; the recorded failure has a
    // single owner and must not be duplicated per executor.
    const outcome = {
      results: [],
      testResults: [],
      errors: [],
      testPaths: [],
      duration: { buildTime: 0, testTime: 0 },
    };

    await finalizeRunCycle(context, {
      duration: { totalTime: 0, testTime: 0, buildTime: 0 },
      outcomes: [outcome, { ...outcome }],
      mode: 'all',
      isWatchMode: false,
      reportersStarted: true,
      coverageProvider: null,
      reportOnFailure: false,
      traceRun: {
        onEvents: undefined,
        span: noopTraceSpan,
        finalize: async () => {},
      },
    });

    expect(payloads).toHaveLength(1);
    expect(payloads[0]!.unhandledErrors.map((error) => error.message)).toEqual([
      recordedError.message,
    ]);
    expect(payloads[0]!.status).toBe('error');
    expect(context.exitCode.current).toBe(1);
  });

  it('dispatches run end before surfacing a trace finalization failure', async () => {
    const payloads: TestRunEndPayload[] = [];
    const context = makeReporterContext([
      {
        onTestRunEnd(payload) {
          payloads.push(payload);
        },
      },
    ]);
    const traceError = new Error('trace write failed');
    const outcome = {
      results: [],
      testResults: [],
      errors: [],
      testPaths: [],
      duration: { buildTime: 0, testTime: 0 },
    };

    await expect(
      finalizeRunCycle(context, {
        duration: { totalTime: 0, testTime: 0, buildTime: 0 },
        outcomes: [outcome],
        mode: 'all',
        isWatchMode: false,
        reportersStarted: true,
        coverageProvider: null,
        reportOnFailure: false,
        traceRun: {
          onEvents: undefined,
          span: noopTraceSpan,
          finalize: async () => {
            throw traceError;
          },
        },
      }),
    ).rejects.toThrow('trace write failed');

    // The start/end hooks stay paired even when finalization fails.
    expect(payloads).toHaveLength(1);
  });
});
