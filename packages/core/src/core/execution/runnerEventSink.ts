import type {
  InternalContext,
  InternalProjectContext,
  MaybePromise,
  Reporter,
  RawTestAttachment,
  RawTestCaseFailureInfo,
  RawTestCaseInfo,
  RawTestFileInfo,
  RawTestFileResult,
  RawTestInfo,
  RawTestResult,
  RawTestSuiteInfo,
  RawUserConsoleLog,
  RuntimeRPC,
  TestAttachment,
  TestFileInfo,
  TestFileResult,
  TestInfo,
  TestResult,
  UserConsoleLog,
} from '../../types';
import { relative } from 'pathe';
import { reporterFileKey } from '../../reporter/utils';
import { color, getTaskNameWithPrefix, logger, toError } from '../../utils';
import { getFileSummary } from '../../utils/testSummary';
import { resolveSnapshotPathDefault } from '../../utils/snapshotPath';
import { BlobReporter } from '../../reporter/blob';

type PendingReporterHooks = {
  files: Map<string, Set<Promise<void>>>;
  errors: Error[];
};

const pendingHooks = new WeakMap<InternalContext, PendingReporterHooks>();

// `constructor.name` only names class reporters. Object literals, bound
// functions, and defaults all resolve to a built-in constructor name, which
// would read as a class name in the error message.
const unnamedReporterConstructors = new Set(['Object', 'Function', '']);

const reporterLabel = (reporter: Reporter): string => {
  const name = reporter.constructor?.name;
  return name && !unnamedReporterConstructors.has(name) ? name : '<anonymous>';
};

/** Builds the attributed error every reporter hook failure is reported as. */
export const formatReporterError = (
  reporter: Reporter,
  index: number,
  hook: string,
  error: unknown,
): Error =>
  new Error(
    `Reporter ${reporterLabel(reporter)} (#${index + 1}) ${hook} failed: ${toError(error).message}`,
    { cause: error },
  );

const getPendingHooks = (context: InternalContext): PendingReporterHooks => {
  let pending = pendingHooks.get(context);
  if (!pending) {
    pending = { files: new Map(), errors: [] };
    pendingHooks.set(context, pending);
  }
  return pending;
};

/** Records an attributed reporter failure under the owning run, in call order. */
export const recordReporterError = (
  context: InternalContext,
  error: Error,
): void => {
  getPendingHooks(context).errors.push(error);
};

const joinHooks = async (
  hooksOf: () => Iterable<Set<Promise<void>>>,
): Promise<void> => {
  for (;;) {
    const pending = [...hooksOf()].flatMap((hooks) => [...hooks]);
    if (!pending.length) return;
    await Promise.all(pending);
  }
};

export async function drainReporterHooks(
  context: InternalContext,
): Promise<Error[]> {
  const pending = pendingHooks.get(context);
  if (!pending) {
    return [];
  }
  await joinHooks(() => pending.files.values());
  pending.files.clear();
  return pending.errors.splice(0);
}

/**
 * The single event pump for runner lifecycle events, shared by the node pool
 * RPC and the browser dispatch runner namespace. One implementation feeds
 * `stateManager`, fans out to reporters,
 * applies the per-project `onConsoleLog` filter, ingests snapshot results, and
 * resolves snapshot paths — so the two transports can no longer drift.
 *
 * Per-project binding is constructor-time: a sink instance is bound to one
 * project's `normalizedConfig`, making the `onConsoleLog` / `resolveSnapshotPath`
 * root-config drift impossible by construction.
 */
/**
 * Sink members the host drives directly — never carried over the wire
 * {@link RuntimeRPC}. Declared apart so the drift guard below derives its
 * exclusions from the classification instead of a hand-kept name list.
 */
interface HostDrivenEvents {
  discardAttempt(testPath: string): void;
  /**
   * AWAITED by both transports, and ingests `result.snapshotResult`. The pool
   * calls it after `pool.runTest` returns, the browser host after a client
   * file completes.
   */
  onTestFileResult(result: RawTestFileResult): Promise<TestFileResult>;
  /**
   * Reporter fanout without the filter, for output already filtered once — the
   * merge-reports replay, whose logs only reached the blob because the
   * recording run's filter admitted them. Re-filtering there could drop output
   * the recorded run kept, and honoring `disableConsoleIntercept` here would
   * let a merge-side config silently swallow logs the recording run captured.
   * Carries no project-scoped behavior, so any project's sink will do.
   */
  emitConsoleLog(log: RawUserConsoleLog): Promise<void>;
  /** Emits a synthesized case result without recording it in state. */
  emitTestCaseResult(result: RawTestResult): Promise<TestResult>;
}

export interface RunnerEventSink extends HostDrivenEvents {
  /** Attempt-local lifecycle hook; it is not exposed to reporters. */
  onTestCaseFailure(test: RawTestCaseFailureInfo): Promise<void>;
  onTestCaseStart(test: RawTestCaseInfo): Promise<void>;
  onTestFileStart(test: RawTestFileInfo): Promise<void>;
  onTestFileReady(test: RawTestFileInfo): Promise<void>;
  onTestSuiteStart(test: RawTestSuiteInfo): Promise<void>;
  onTestSuiteResult(result: RawTestResult): Promise<void>;
  onTestCaseResult(result: RawTestResult): Promise<TestResult>;
  /** Applies the owning project's `onConsoleLog` filter before reporter fanout. */
  onConsoleLog(log: RawUserConsoleLog): Promise<void>;
  getCountOfFailedTests(): number;
  /** Resolves via the owning project's `resolveSnapshotPath` (per-project). */
  resolveSnapshotPath(testPath: string): string;
}

export function createRunnerEventSink(
  context: InternalContext,
  projectConfig: InternalProjectContext['normalizedConfig'],
): RunnerEventSink {
  const { reporters } = context;
  const attempts = new Map<string, number>();

  const run = getPendingHooks(context);

  // Blob replay already carries enrichment from the recording run's root.
  // Defaults precede the payload so replay preserves those recorded values.
  const relativeTestPathCache = new Map<string, string>();
  const relativeTestPathFor = (testPath: string): string => {
    const cached = relativeTestPathCache.get(testPath);
    if (cached !== undefined) return cached;
    const relativeTestPath = relative(context.rootPath, testPath);
    relativeTestPathCache.set(testPath, relativeTestPath);
    return relativeTestPath;
  };
  const enrichTask = <T extends RawTestCaseInfo | RawTestSuiteInfo>(
    task: T,
  ): T & { fullName: string; relativeTestPath: string } => ({
    fullName: getTaskNameWithPrefix(task),
    relativeTestPath: relativeTestPathFor(task.testPath),
    ...task,
  });
  const enrichAttachments = (
    attachments?: RawTestAttachment[],
  ): TestAttachment[] | undefined =>
    attachments?.length
      ? attachments.map((attachment) => ({
          relativePath: relative(context.rootPath, attachment.path),
          ...attachment,
        }))
      : undefined;
  const enrichResult = <T extends RawTestResult>(
    result: T,
  ): Omit<T, 'attachments'> & {
    fullName: string;
    relativeTestPath: string;
    attachments?: TestAttachment[];
  } => {
    const { attachments: rawAttachments, ...rest } = result;
    const attachments = enrichAttachments(rawAttachments);
    return {
      fullName: getTaskNameWithPrefix(rest),
      relativeTestPath: relativeTestPathFor(rest.testPath),
      ...rest,
      ...(attachments && { attachments }),
    };
  };
  const enrichInfo = (test: RawTestInfo): TestInfo =>
    test.type === 'suite'
      ? { ...enrichTask(test), tests: test.tests.map(enrichInfo) }
      : enrichTask(test);
  const enrichFileInfo = (test: RawTestFileInfo): TestFileInfo => ({
    relativeTestPath: relativeTestPathFor(test.testPath),
    ...test,
    tests: test.tests.map(enrichInfo),
  });
  const enrichLog = (log: RawUserConsoleLog): UserConsoleLog => ({
    relativeTestPath: relativeTestPathFor(log.testPath),
    ...log,
  });

  const fileHooks = (file: { project: string; testPath: string }) => {
    const key = reporterFileKey(file.project, file.testPath);
    let hooks = run.files.get(key);
    if (!hooks) {
      hooks = new Set();
      run.files.set(key, hooks);
    }
    return hooks;
  };

  type FileScopedReporterHook = Exclude<
    keyof Reporter,
    'onTestRunStart' | 'onTestRunEnd' | 'onExit'
  >;
  type HookPayload<K extends FileScopedReporterHook> = Parameters<
    NonNullable<Reporter[K]>
  >[0];

  const invokeHooks = <K extends FileScopedReporterHook>(
    hook: K,
    payload: HookPayload<K>,
  ): Promise<void | void[]> | undefined => {
    let dispatched: Promise<void>[] | undefined;
    for (let index = 0; index < reporters.length; index += 1) {
      const reporter = reporters[index]!;
      let result: MaybePromise<void>;
      try {
        // The hook key correlates its callback with this payload type.
        const invoke = reporter[hook] as
          ((payload: HookPayload<K>) => MaybePromise<void>) | undefined;
        result = invoke?.call(reporter, payload);
        if (!result?.then) continue;
      } catch (error) {
        recordReporterError(
          context,
          formatReporterError(reporter, index, hook, error),
        );
        continue;
      }
      (dispatched ??= []).push(
        Promise.resolve(result).catch((error) => {
          recordReporterError(
            context,
            formatReporterError(reporter, index, hook, error),
          );
        }),
      );
    }
    if (!dispatched) return;
    return dispatched.length === 1 ? dispatched[0] : Promise.all(dispatched);
  };

  // State is recorded the moment an event arrives; reporters hear it only once
  // the cycle's run is open (`InternalContext.openReporterRun`). Neither
  // transport awaits its file-start send, so a later event can reach here
  // while the file-start handler is still opening the run — gating every
  // fanout, not just the first, is what keeps `onTestRunStart` ahead of all.
  const dispatch = <K extends FileScopedReporterHook>(
    hook: K,
    payload: HookPayload<K>,
  ): Promise<void> => {
    const expectedAttempt = attempts.get(payload.testPath);
    const opened = context.openReporterRun?.();
    const delivery = opened
      ? opened.then((runStartFailure) => {
          // The failed run start is recorded once and reported as the run
          // failure; gated events are dropped rather than duplicating it.
          if (runStartFailure) return;
          if (expectedAttempt === attempts.get(payload.testPath)) {
            return invokeHooks(hook, payload);
          }
          return;
        })
      : invokeHooks(hook, payload);
    if (!delivery) return Promise.resolve();
    const hooks = fileHooks(payload);
    const tracked = delivery.then(
      () => {
        hooks.delete(tracked);
      },
      (error) => {
        hooks.delete(tracked);
        run.errors.push(toError(error));
      },
    );
    hooks.add(tracked);
    return tracked;
  };

  return {
    discardAttempt(testPath) {
      attempts.set(testPath, (attempts.get(testPath) ?? 0) + 1);
      // A discarded attempt is the one point where the per-path cache can be
      // bounded without walking it.
      relativeTestPathCache.clear();
      context.stateManager.onTestFileStart({
        project: projectConfig.name,
        testPath,
        relativeTestPath: relative(context.rootPath, testPath),
      });
      for (const reporter of reporters) {
        if (reporter instanceof BlobReporter) {
          reporter.discardAttempt(projectConfig.name, testPath);
        }
      }
    },
    onTestCaseStart(test) {
      const enriched = enrichTask(test);
      context.stateManager.onTestCaseStart(enriched);
      return dispatch('onTestCaseStart', enriched);
    },
    async onTestCaseFailure() {},
    async onTestCaseResult(result) {
      const enriched = enrichResult(result);
      context.stateManager.onTestCaseResult(enriched);
      // Reporter delivery is joined per file before `onTestFileResult` (and by
      // `drainReporterHooks` at finalize), so the transport reply never waits
      // for a hook body.
      void dispatch('onTestCaseResult', enriched);
      return enriched;
    },
    async onTestFileStart(test) {
      const enriched = enrichFileInfo(test);
      context.stateManager.onTestFileStart(enriched);
      await dispatch('onTestFileStart', enriched);
    },
    async onTestFileReady(test) {
      const enriched = enrichFileInfo(test);
      await dispatch('onTestFileReady', enriched);
    },
    async onTestSuiteStart(test) {
      const enriched = enrichTask(test);
      await dispatch('onTestSuiteStart', enriched);
    },
    async onTestSuiteResult(result) {
      const enriched = enrichResult(result);
      await dispatch('onTestSuiteResult', enriched);
    },
    async onTestFileResult(result) {
      const pending = run.files.get(
        reporterFileKey(result.project, result.testPath),
      );
      if (pending) await joinHooks(() => [pending]);
      const results = result.results.map(enrichResult);
      const {
        coverageRaw: _coverageRaw,
        traceEvents: _traceEvents,
        ...fileResult
      } = result;
      const enriched: TestFileResult = {
        summary: getFileSummary(results),
        ...enrichResult(fileResult),
        results,
      };
      context.stateManager.onTestFileResult(enriched);
      await dispatch('onTestFileResult', enriched);
      if (enriched.snapshotResult) {
        context.snapshotManager.add(enriched.snapshotResult);
      }
      return enriched;
    },
    async onConsoleLog(log) {
      if (projectConfig.disableConsoleIntercept) {
        return;
      }
      // Worker log delivery is fire-and-forget; report filter errors here.
      // Reporter hook errors are recorded by dispatch in run.errors.
      try {
        if (projectConfig.onConsoleLog?.(log.content, log.type) === false) {
          return;
        }
      } catch (error) {
        logger.error(
          color.red('Failed to handle console log:'),
          toError(error),
        );
        return;
      }
      await dispatch('onUserConsoleLog', enrichLog(log));
    },
    emitConsoleLog(log) {
      const enriched = enrichLog(log);
      return dispatch('onUserConsoleLog', enriched);
    },
    async emitTestCaseResult(result) {
      const enriched = enrichResult(result);
      await dispatch('onTestCaseResult', enriched);
      return enriched;
    },
    getCountOfFailedTests() {
      // `stateManager` is cleared before every cycle (the non-watch
      // top-of-run reset, and core's watch cycle driver ahead of each cycle
      // including a session's first), so this read is already cycle-scoped —
      // bail decisions never see failures a previous cycle, or a sibling
      // executor's cycle, recorded. Both the node pool and the browser host's
      // cross-file bail gate consult this.
      return context.stateManager.getCountOfFailedTests();
    },
    resolveSnapshotPath(testPath) {
      return resolveSnapshotPathDefault(
        testPath,
        projectConfig.resolveSnapshotPath,
      );
    },
  };
}

/**
 * Adapt a {@link RunnerEventSink} to the wire {@link RuntimeRPC} shape (minus
 * the task-scoped `getAssetsByEntry`, which stays where it is built). The
 * runner-facing method SET is compile-checked below, so the wire type and the
 * sink cannot drift — the #1389 class.
 */
export function sinkToRuntimeRpc(
  sink: RunnerEventSink,
): Omit<RuntimeRPC, 'getAssetsByEntry'> {
  return {
    onTestFileStart: (test) => sink.onTestFileStart(test),
    onTestFileReady: (test) => sink.onTestFileReady(test),
    onTestSuiteStart: (test) => sink.onTestSuiteStart(test),
    onTestSuiteResult: (result) => sink.onTestSuiteResult(result),
    onTestCaseFailure: (test) => sink.onTestCaseFailure(test),
    onTestCaseStart: (test) => sink.onTestCaseStart(test),
    onTestCaseResult: async (result) => {
      await sink.onTestCaseResult(result);
    },
    getCountOfFailedTests: async () => sink.getCountOfFailedTests(),
    onConsoleLog: (log) => sink.onConsoleLog(log),
    resolveSnapshotPath: (testPath) => sink.resolveSnapshotPath(testPath),
  };
}

// Compile-time drift guard: the sink covers exactly the runner-facing RuntimeRPC
// methods — everything except the task-scoped `getAssetsByEntry` and whatever
// {@link HostDrivenEvents} declares. Adding a runner event on one side without
// the other collapses one of these to `never` and fails the assignment. The
// exclusions derive from that interface, so silencing this guard means moving a
// method into the host-driven category on purpose, not editing a name list.
type RunnerRpcMethod = keyof Omit<RuntimeRPC, 'getAssetsByEntry'>;
type SinkRpcMethod = keyof Omit<RunnerEventSink, keyof HostDrivenEvents>;
/**
 * Reporter-visible lifecycle events, excluding host-answered queries and
 * attempt-only hooks that blob reports do not replay.
 */
export type RunnerLifecycleEvent = Exclude<
  SinkRpcMethod,
  'getCountOfFailedTests' | 'onTestCaseFailure' | 'resolveSnapshotPath'
>;
type _SinkCoversRpc = RunnerRpcMethod extends SinkRpcMethod ? true : never;
type _RpcCoversSink = SinkRpcMethod extends RunnerRpcMethod ? true : never;
export const RUNNER_EVENT_SINK_MATCHES_RPC: _SinkCoversRpc & _RpcCoversSink =
  true;
