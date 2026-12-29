import { createHook } from 'node:async_hooks';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { Context } from 'node:vm';
import { isMainThread, threadId } from 'node:worker_threads';
import type { FileCoverageData } from 'istanbul-lib-coverage';
import { normalize } from 'pathe';
import type {
  AssetFiles,
  CoverageCollectOptions,
  MaybePromise,
  RunnerHooks,
  RuntimeConfig,
  RunWorkerOptions,
  RawTestFileResult,
  WorkerSourceMaps,
  WorkerState,
} from '../../types';
import type {
  CollectTaskResult,
  TestEnvironmentModuleFallback,
} from '../../pool/protocol';
import { decompressSourceMap, getAssetText } from '../../utils/assetFiles';
import {
  RSTEST_API_GLOBAL_KEY,
  RSTEST_IMPORT_META_GLOBAL_KEY,
} from '../../utils/constants';
import { getFileTaskId } from '../../utils/helper';
import { color } from '../../utils/logger';
import { isVmPoolType } from '../../utils/workers';
import { getRealNow, getRealTimers, setRealTimers } from '../realTimers';
import { formatTestError, formatTestErrors } from '../util';
import { clearFileContext, fileContext } from '../fileContext';
import { withPackageExports } from '../api/packageExports';
import { disposeRstestUtilities } from '../api/utilities';
import { createRstestRuntime } from '../api';
import type { FileCleanupHooks } from '../runner';
import {
  cleanupWorkerFixtures,
  workerFixtureManager,
} from '../runner/fixtures';
import { hasWorkerCleanups } from '../runner/workerCleanup';
import { takeFileCleanups } from '../runner/fileCleanup';
import { runSetupFiles } from '../runner/setup';
import { createAsyncLeakDetector } from './asyncLeaks';
import { applyRuntimeColors } from './color';
import { beginSetupExpect } from './setupExpect';
import { createCustomConsole } from './console';
import { createFederationConsole } from './federationConsole';
import { environmentLoaders } from './env/registry';
import { loadTestEnvironmentModule } from './env/testEnvironmentModule';
import { installGlobalApis, installGlobalProperty } from './globalProperty';
import { createLazyPrepareStackTrace } from './lazyPrepareStackTrace';
import {
  type CachedSourceMapReader,
  type EnvironmentBundleInfo,
  extractEvalOriginLeafSource,
  isProvablyUnmappedSource,
} from './sourceMapLookup';
import {
  clearCompilationCache as clearEsModuleCompilationCache,
  clearModuleCache as clearEsModuleCache,
  setRunningTestPath,
  getLoadedAssetFiles as getLoadedEsModuleAssetFiles,
  loadModule as loadEsModule,
  wrapperLength as esModuleWrapperLength,
} from './loadEsModule';
import { PhaseTracker } from './phaseTracker';
import { getCachedWorkerSourceMap, loadTaskAssets } from './vm/assetCache';
import { disableVmCompilationCache } from './vm/compilationCache';
import { stripVmContext } from './vm/context';
import type { VmRuntimeGlobal } from './vm/nodeGlobals';
import { installVmProcessGuards } from './vm/process';
import {
  createRuntimeRpc,
  createWorkerRpcOptions,
  waitForPendingRpcWrites,
} from './rpc';
import { setFederationDynamicImportOrigin } from './runtimeHooks';
import { createSilentConsoleController } from './silentConsole';
import { RstestSnapshotEnvironment } from './snapshot';
import {
  createNodeTaskContext,
  isFromCompletedFile,
  markFileCompleted,
  runWithFileTaskContext,
} from './taskContext.node';
import type { TaskContext } from './taskContext';
import { loadVmExternalModules } from './vm/externalModulesLoader';
import { workerCache } from './vm/cache';

// The ESM loader's surface used by the loader-agnostic call sites, assembled
// from named imports so both `outputModule` branches return the same shape.
const esmLoader = {
  clearModuleCache: clearEsModuleCache,
  getLoadedAssetFiles: getLoadedEsModuleAssetFiles,
  wrapperLength: esModuleWrapperLength,
};

let sourceMaps: WorkerSourceMaps = {};
let currentEnvironmentBundle: EnvironmentBundleInfo | undefined;
// Active only for reused non-VM workers (`isolate: false`), rotated on rebuild
// so cross-file callbacks keep mapping to earlier files in the same build.
let buildSourceMapCache: CachedSourceMapReader | undefined;

// Threads-pool workers all share `process.pid` with the host, and each
// worker_thread has its own JS context, so PhaseTracker's `nextThreadId`
// restarts at 1 inside every thread. Without a synthetic pid the merged
// Perfetto trace would collapse multiple threads onto the same `(pid, tid)`
// track and misattribute timing. Forks workers run as the main thread of a
// child_process and keep the real `process.pid`.
const tracePid = isMainThread ? undefined : process.pid * 1_000_000 + threadId;

// Source map support is installed lazily on the first formatted stack trace
// that contains a frame that may have a bundled or external source map.
// Stacks composed solely of native, `node:*` internal, or known environment
// bundle frames bypass loading `worker-source-map-support.cjs` completely.
const workerRequire = createRequire(import.meta.url);

type WorkerSourceMapSupport = Pick<
  typeof import('./sourceMapSupport'),
  'install'
>;

const mayHaveSourceMapFrame = (stack: NodeJS.CallSite[]): boolean => {
  for (let i = 0; i < stack.length; i += 1) {
    const frame = stack[i]!;
    if (frame.isNative()) {
      continue;
    }
    const source = frame.getFileName() || frame.getScriptNameOrSourceURL?.();
    if (source) {
      if (!isProvablyUnmappedSource(source, currentEnvironmentBundle)) {
        return true;
      }
      continue;
    }
    if (frame.isEval()) {
      const origin = frame.getEvalOrigin();
      if (!origin) continue;
      const leafSource = extractEvalOriginLeafSource(origin);
      if (
        !leafSource ||
        !isProvablyUnmappedSource(leafSource, currentEnvironmentBundle)
      ) {
        return true;
      }
    }
  }
  return false;
};

const installWorkerSourceMap = (support: WorkerSourceMapSupport) => {
  support.install({
    getSourceMaps: () => sourceMaps,
    getEnvironmentBundle: () => currentEnvironmentBundle,
    getCachedSourceMaps: () => buildSourceMapCache,
  });
  return Error.prepareStackTrace;
};

const installSourceMapSupport = () => {
  // Keep this guard inline so Rspack DCEs the source-mode fallback in `dist/worker.js`.
  if (
    typeof __RSTEST_WORKER_BUILD__ !== 'undefined' &&
    __RSTEST_WORKER_BUILD__
  ) {
    return installWorkerSourceMap(
      workerRequire(
        './worker-source-map-support.cjs',
      ) as WorkerSourceMapSupport,
    );
  }

  // Dev/source-mode unit tests run outside `dist/`; prefer the compiled worker
  // bundle when present so dev and built workers execute identical mapping logic.
  let builtSupport: WorkerSourceMapSupport | undefined;
  try {
    builtSupport = workerRequire(
      '../../../dist/worker-source-map-support.cjs',
    ) as WorkerSourceMapSupport;
  } catch {
    builtSupport = undefined;
  }
  if (builtSupport) {
    return installWorkerSourceMap(builtSupport);
  }

  const { install } = workerRequire('source-map-support') as Pick<
    typeof import('source-map-support'),
    'install'
  >;
  install({
    environment: 'node',
    handleUncaughtExceptions: false,
    retrieveSourceMap: (source) => {
      const rawSourceMap =
        sourceMaps[source] ?? buildSourceMapCache?.get(source);
      if (rawSourceMap?.length) {
        return {
          url: source,
          map: JSON.parse(decompressSourceMap(rawSourceMap)),
        };
      }
      if (
        source === currentEnvironmentBundle?.path ||
        source === currentEnvironmentBundle?.url
      ) {
        return {
          url: source,
          map: { version: 3, sources: [], names: [], mappings: '' },
        };
      }
      return null;
    },
  });
  return Error.prepareStackTrace;
};

Error.prepareStackTrace = createLazyPrepareStackTrace(
  installSourceMapSupport,
  mayHaveSourceMapFrame,
);

/**
 * Restores task-scoped global mutations at the next task boundary for regular
 * `isolate: false` pools, so late callbacks keep the console and RPC they
 * captured. VM pools drain the same list during file teardown so the completed
 * realm is not retained when worker memory is sampled.
 */
const globalCleanups: (() => void)[] = [];

const runGlobalCleanups = (): void => {
  const cleanups = globalCleanups.splice(0);
  const errors: unknown[] = [];
  for (const cleanup of cleanups) {
    try {
      cleanup();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) {
    throw errors[0];
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, 'Failed to restore worker globals.');
  }
};

/**
 * Node reports a promise rejected without a handler only after the microtask
 * queue drains. When the file's last test or hook leaves one, the report would
 * arrive after the runtime stops collecting errors and reach the worker's fatal
 * handler, which crashes the worker. Waiting one macrotask collects it into
 * `unhandledErrors` first.
 */
const waitForPendingRejections = (): Promise<unknown> =>
  new Promise((resolve) => getRealTimers().setTimeout(resolve));

const isTimer = (type: string): boolean =>
  type === 'Timeout' || type === 'Immediate';
const getActiveResourcesInfo = process.getActiveResourcesInfo.bind(process);
const hasActiveTimers = (): boolean => getActiveResourcesInfo().some(isTimer);

let isTeardown = false;
/**
 * Test environment kept alive across files on a reused worker
 * (`isolate: false`).
 *
 * User modules persist per worker under `isolate: false` (#1373), and a
 * persisted module may capture environment values at evaluation time —
 * testing-library's `screen` binds `document.body` once, at import. The
 * environment must therefore live exactly as long as the module registry, or
 * such captures dangle on a torn-down window from the second file on. This is
 * the same staleness class #1376 solved for context-bound core APIs via live
 * bindings — an option third-party modules do not have, so here the
 * environment's lifetime moves instead.
 *
 * The scheduler restricts non-VM reuse to tasks whose `environmentKey` matches
 * (`Pool.wakeWaiters`). VM workers create a new environment per file. No
 * teardown runs at worker exit — the host owns termination and process death
 * reclaims the environment, same as the kept module cache.
 */
let activeEnvironmentKey: string | undefined;
/**
 * Last per-compile `buildId` this (possibly reused) worker loaded; a change
 * means a watch rebuild and triggers a full cache flush below (#1373).
 *
 * Invariant the `isolate: false` cache sharing rests on: `buildId` is a single
 * `run()`-scoped counter shared by every concurrently-dispatched project, so a
 * reused worker serving project A→B→A within one round sees an identical
 * `buildId` for all of them — the full flush fires exactly once per rebuild,
 * never spuriously between sibling projects. If `buildId` ever became
 * per-project, this single module-global would ping-pong between concurrent
 * projects on a reused worker and flush mid-round, evicting a sibling's live
 * runtime chunk and reintroducing the cross-project regression (#1376).
 */
let lastBuildId: number | undefined;
const setErrorName = (error: Error, type: string): Error => {
  try {
    error.name = type;
    return error;
  } catch {
    try {
      Object.defineProperty(error, 'name', {
        value: type,
        configurable: true,
      });
      return error;
    } catch {
      const fallbackError = new Error(error.message);
      fallbackError.name = type;
      fallbackError.stack = error.stack;
      return fallbackError;
    }
  }
};

const setupEnv = (
  env: Partial<NodeJS.ProcessEnv> | undefined,
  deletedEnvKeys: string[],
) => {
  for (const key of deletedEnvKeys) {
    Reflect.deleteProperty(process.env, key);
  }
  if (env) {
    for (const key of Object.keys(env)) {
      const value = env[key];
      if (value === undefined) {
        Reflect.deleteProperty(process.env, key);
      } else {
        process.env[key] = value;
      }
    }
  }
};

const createOriginalLogWriter = () => {
  const stdoutWrite = process.stdout.write.bind(process.stdout);
  const stderrWrite = process.stderr.write.bind(process.stderr);

  return ({
    content,
    type,
  }: {
    content: string;
    type: 'stderr' | 'stdout';
  }) => {
    if (type === 'stderr') {
      stderrWrite(content);
      return;
    }

    stdoutWrite(content);
  };
};

const preparePool = async (
  {
    entryInfo: { distPath, testPath },
    updateSnapshot,
    context,
    deletedEnvKeys,
    color: colorEnabled,
    environmentKey,
  }: RunWorkerOptions['options'],
  taskContext: TaskContext,
  tracker?: PhaseTracker,
  onTestEnvironmentFallback?: (fallback: TestEnvironmentModuleFallback) => void,
  onTaskErrorHandlingChange?: (active: boolean) => void,
) => {
  const environmentBundlePath = context.testEnvironmentModule?.bundlePath;
  currentEnvironmentBundle = environmentBundlePath
    ? {
        path: environmentBundlePath,
        url: pathToFileURL(environmentBundlePath).href,
      }
    : undefined;

  // Reset globalCleanups only when preparePool is called again (running without isolation)
  runGlobalCleanups();

  const writeOriginalLog = createOriginalLogWriter();
  setRealTimers();

  const cleanupFns: (() => MaybePromise<void>)[] = [];
  const isVmPool = isVmPoolType(context.pool);
  let restoreFileSpies: (() => void) | undefined;
  let vmContext: Context | undefined;
  let initialVmContextKeys: Set<string | symbol> | undefined;
  let runtimeGlobal = globalThis as VmRuntimeGlobal;
  let runtimeError = Error;
  let setVirtualConsoleTarget: ((target: Console) => void) | undefined;

  const disposeFns: (() => void)[] = [];
  const { rpc } = createRuntimeRpc(
    createWorkerRpcOptions({ isVmPool, dispose: disposeFns }),
  );

  let preparedPoolCleaned = false;
  const cleanupPreparedPool = async (forceGlobalCleanup = false) => {
    if (preparedPoolCleaned) {
      return;
    }
    preparedPoolCleaned = true;
    onTaskErrorHandlingChange?.(false);

    const errors: unknown[] = [];
    // File callbacks may still use timers and environment resources.
    const fileCleanupResults = await Promise.allSettled(
      takeFileCleanups().map(async (cleanup) => cleanup()),
    );
    for (const result of fileCleanupResults) {
      if (result.status === 'rejected') {
        errors.push(result.reason);
      }
    }
    try {
      if (isVmPool) {
        disposeRstestUtilities();
      } else if (
        !context.runtimeConfig.isolate &&
        context.runtimeConfig.restoreMocks
      ) {
        // The next file's setup runs before its first beforeEach. A stale spy
        // would restore the old descriptor over the new setup's replacement.
        restoreFileSpies?.();
      }
    } catch (error) {
      errors.push(error);
    }
    const cleanupResults = await Promise.allSettled(
      cleanupFns.map((fn) => fn()),
    );
    for (const result of cleanupResults) {
      if (result.status === 'rejected') {
        errors.push(result.reason);
      }
    }

    if (isVmPool || forceGlobalCleanup) {
      try {
        runGlobalCleanups();
      } catch (error) {
        errors.push(error);
      }
    }
    if (vmContext && initialVmContextKeys) {
      try {
        const { flushAllLoaderCaches } = await import('./interop');
        await flushAllLoaderCaches();
      } catch (error) {
        errors.push(error);
      }
      const { disposeVmExternalModules } = await loadVmExternalModules();
      disposeVmExternalModules(vmContext);
      try {
        stripVmContext(vmContext, initialVmContextKeys);
      } catch (error) {
        errors.push(error);
      }
    }
    if (isVmPool) {
      clearFileContext();
      sourceMaps = {};
    }

    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, 'Failed to clean up the test runtime.');
    }
  };

  try {
    globalCleanups.push(() => {
      disposeFns.forEach((fn) => {
        fn();
      });
      rpc.$close();
    });

    const {
      runtimeConfig: {
        globals,
        printConsoleTrace,
        disableConsoleIntercept,
        silent,
        testEnvironment,
        snapshotFormat,
        env,
        isolate,
      },
    } = context;

    setupEnv(env, deletedEnvKeys);
    applyRuntimeColors(colorEnabled);

    if (isVmPool) {
      const [{ prepareVmRuntimeRealm }, { isolateSnapshotSerializers }] =
        await Promise.all([
          import('./vm/realm'),
          import('../api/snapshot'),
          loadVmExternalModules(),
        ]);
      // The snapshot runtime is shared by VM files even with isolate: false.
      // Keep serializers alive through file/environment cleanup, then release
      // their VM closures along with the other task-scoped global mutations.
      globalCleanups.push(isolateSnapshotSerializers());
      const vmRealm = await prepareVmRuntimeRealm(
        context,
        cleanupFns,
        onTestEnvironmentFallback,
      );
      vmContext = vmRealm.vmContext;
      runtimeGlobal = vmRealm.runtimeGlobal;
      runtimeError = vmRealm.runtimeError;
      initialVmContextKeys = vmRealm.initialKeys;
      setVirtualConsoleTarget = vmRealm.setVirtualConsoleTarget;
    }

    const federation = context.runtimeConfig.federation === true;
    runtimeGlobal.__rstest_federation__ = federation;
    // With `isolate: false` a previous file in this worker may have installed the
    // global dynamic-import fallback. Hide it from
    // non-federation files so federation stays strictly opt-in, and hand it back
    // on federation re-entry — the installing runtime chunk is kept across files
    // and never re-executes, so dropping it outright would be permanent.
    setFederationDynamicImportOrigin(federation, testPath, runtimeGlobal);

    const shouldInterceptConsole =
      !disableConsoleIntercept || silent === true || silent === 'passed-only';

    const silentConsoleController = createSilentConsoleController({
      runtimeConfig: {
        disableConsoleIntercept,
        silent,
      },
      emitInterceptedLog: (log) => {
        // Forwarding console output to the host is best-effort, fire-and-forget:
        // the result is never awaited. With `isolate: false` a captured console
        // (e.g. a logger that flushes from a late `setTimeout`/microtask) can fire
        // after this file's birpc channel has been closed or disposed by the host,
        // so the call rejects — immediately once the channel is `$close()`d, or
        // later when `$close()` rejects the still-pending request. Swallowing it
        // drops such an orphan log instead of surfacing an `unhandledRejection`
        // that fails the run and is misattributed to whichever file is currently
        // running. A dropped late log also stays subject to the host's
        // `onConsoleLog` policy, matching `isolate: true` where late logs are lost
        // as the worker is torn down.
        // See https://github.com/web-infra-dev/rstest/issues/1367.
        void rpc.onConsoleLog(log).catch(() => {
          // Worker-scoped cleanup runs after the host has disposed the final
          // task RPC. Preserve diagnostics from that cleanup by falling back to
          // the worker's original stream when the reporting channel is closed.
          if (silent !== true) {
            writeOriginalLog({
              content: `${log.content}\n`,
              type: log.type,
            });
          }
        });
      },
      writeOriginalLog,
    });

    let fileConsole = globalThis.console;
    if (shouldInterceptConsole) {
      // Keep a minimal internal interception path when `silent` is enabled.
      // In `disableConsoleIntercept + silent` mode, logs are buffered in the
      // worker first and later replayed to the original worker streams according
      // to the silent policy, instead of being reported to the host.

      fileConsole = createCustomConsole({
        silent: silent === true,
        onConsoleLog: (log) => {
          silentConsoleController.onConsoleLog(log);
        },
        testPath,
        project: context.project,
        printConsoleTrace: !disableConsoleIntercept && printConsoleTrace,
        getCurrentTask: () => taskContext.getCurrent(),
      });
    }

    if (shouldInterceptConsole || isVmPool) {
      globalCleanups.push(
        installGlobalProperty(runtimeGlobal, 'console', fileConsole),
      );
    }
    if (federation) {
      // Restore the file's console at teardown. Native non-isolated workers
      // keep the underlying console for late logs until the next task starts.
      cleanupFns.push(
        installGlobalProperty(
          runtimeGlobal,
          'console',
          createFederationConsole(fileConsole),
        ),
      );
    }

    if (isVmPool && runtimeGlobal.console) {
      setVirtualConsoleTarget?.(runtimeGlobal.console);
    }

    const interopDefault = true;

    const workerState: WorkerState = {
      ...context,
      snapshotOptions: {
        updateSnapshot,
        snapshotEnvironment: new RstestSnapshotEnvironment({
          resolveSnapshotPath: (filepath: string) =>
            rpc.resolveSnapshotPath(filepath),
        }),
        snapshotFormat,
      },
      distPath,
      testPath,
      environment: 'node',
    };

    const unhandledErrors: Error[] = [];

    const handleError = (e: Error | string, type: string) => {
      // The worker-wide listener forwards these without charging this file.
      if (isFromCompletedFile()) return;
      const rawError: Error = typeof e === 'string' ? new Error(e) : e;
      const error =
        !rawError.name || rawError.name === 'Error'
          ? setErrorName(rawError, type)
          : rawError;

      if (isTeardown) {
        error.stack = `${color.yellow('Caught error after test environment was torn down:')}\n\n${error.stack}`;
        console.error(error);
      } else {
        console.error(error);
        unhandledErrors.push(error);
      }
    };

    const uncaughtException = (e: Error) => handleError(e, 'uncaughtException');
    const unhandledRejection = (e: Error) =>
      handleError(e, 'unhandledRejection');

    process.on('uncaughtException', uncaughtException);
    process.on('unhandledRejection', unhandledRejection);
    onTaskErrorHandlingChange?.(true);

    globalCleanups.push(() => {
      onTaskErrorHandlingChange?.(false);
      process.off('uncaughtException', uncaughtException);
      process.off('unhandledRejection', unhandledRejection);
    });

    const { api, resolveImportMetaRstest, runner } = await createRstestRuntime(
      workerState,
      {
        taskContext,
        runtimeGlobal,
      },
    );
    restoreFileSpies = api.rstest.restoreAllMocks;

    if (isVmPool) {
      const { isolateExpectExtensions } = await import('../api/expect');
      // Capture after the singleton's built-in matchers are installed, before
      // environment setup and user code can extend the shared assertion state.
      globalCleanups.push(isolateExpectExtensions());
    }

    tracker?.transition('envSetup');
    const hasPinnedEnvironment =
      !isVmPool && activeEnvironmentKey !== undefined;
    if (hasPinnedEnvironment && activeEnvironmentKey !== environmentKey) {
      // Unreachable: the scheduler only reuses a worker for tasks matching its
      // pinned environment (`Pool.wakeWaiters`). The throw guards against a
      // future regression in that affinity — swapping environments here would
      // leave persisted modules holding captures of the previous one.
      throw new Error(
        `Test environment changed on a reused worker: ${activeEnvironmentKey} -> ${environmentKey}`,
      );
    }
    // `node` is the no-op fast path; every other environment is resolved through
    // the registry so adding one is a single entry instead of a new switch arm.
    // teardown is `MaybePromise<void>` and is awaited via `Promise.all` in
    // `cleanup`, so a single uniform wrapper preserves both the sync (jsdom) and
    // async (happy-dom) teardown shapes.
    if (!isVmPool && testEnvironment.name !== 'node' && !hasPinnedEnvironment) {
      const loadEnvironment = environmentLoaders[testEnvironment.name];
      if (!loadEnvironment) {
        throw new Error(`Unknown test environment: ${testEnvironment.name}`);
      }
      const scope = isolate ? 'file' : 'worker';
      const [{ setup }, environmentModule] = await Promise.all([
        loadEnvironment(),
        loadTestEnvironmentModule(
          context.testEnvironmentModule,
          onTestEnvironmentFallback,
        ),
      ]);
      const { teardown } = await setup(
        runtimeGlobal as typeof globalThis,
        testEnvironment.options || {},
        { scope },
        environmentModule,
      );
      if (scope === 'file') {
        cleanupFns.push(() => teardown(runtimeGlobal as typeof globalThis));
      }
    }
    // Pin only after setup succeeded. A setup failure (e.g. an invalid jsdom
    // option) surfaces as a file-level failure and leaves the worker reusable;
    // pinning eagerly would make every later same-key task skip setup and run
    // bare-Node against a config the user asked to be a DOM.
    if (!isVmPool && !isolate) {
      activeEnvironmentKey = environmentKey;
    }
    tracker?.transition('prepare');

    if (globals) {
      globalCleanups.push(installGlobalApis(api, runtimeGlobal));
    }

    const rstestContext = {
      global: runtimeGlobal,
      // A reused CJS factory captures both the wrapper arguments and the
      // require closure. Resolve console from the worker global on each call.
      ...(isVmPool || isolate ? { console: runtimeGlobal.console } : {}),
      Error: runtimeError,
    };

    Object.assign(rstestContext.global, {
      [RSTEST_API_GLOBAL_KEY]: withPackageExports(api),
      [RSTEST_IMPORT_META_GLOBAL_KEY]: resolveImportMetaRstest,
    });

    return {
      interopDefault,
      rstestContext,
      runner,
      rpc,
      silentConsoleController,
      api,
      vmContext,
      unhandledErrors,
      cleanup: cleanupPreparedPool,
    };
  } catch (error) {
    try {
      await cleanupPreparedPool(true);
    } catch (cleanupError) {
      // eslint-disable-next-line preserve-caught-error -- cleanupError is preserved in AggregateError.errors; setting cause duplicates it in walkErrorTree
      throw new AggregateError(
        [error, cleanupError],
        'Failed to prepare and clean up the test runtime.',
      );
    }
    throw error;
  }
};

const loadFiles = async ({
  setupEntries,
  sequence,
  assetFiles,
  rstestContext,
  distPath,
  runtimeDistPath,
  testPath,
  interopDefault,
  isolate,
  outputModule,
  federation,
  vmContext,
  runtimeGlobal,
  tracker,
}: {
  setupEntries: RunWorkerOptions['options']['setupEntries'];
  sequence: RuntimeConfig['sequence'];
  assetFiles: AssetFiles;
  rstestContext: Record<string, any>;
  distPath: string;
  runtimeDistPath?: string;
  testPath: string;
  interopDefault: boolean;
  isolate: boolean;
  outputModule: boolean;
  federation: boolean;
  vmContext?: Context;
  runtimeGlobal: Record<string, unknown>;
  tracker?: PhaseTracker;
}): Promise<void> => {
  // The ESM loader is part of the worker entry graph; only the CJS loader is
  // still loaded on demand.
  const loadModule = outputModule
    ? loadEsModule
    : (await import('./loadModule')).loadModule;

  const reusesChunks = !isolate && !vmContext;

  // A reused worker can hold several projects' runtime chunks at once, so pass
  // the current entry path to every self-scoped cleaner. Only its
  // owning chunk can map that path to a cached module id.
  if (reusesChunks) {
    await loadModule({
      codeContent: `if (global && global.__rstest_cache_cleaners__) {
  global.__rstest_cache_cleaners__.forEach((fn) => fn(${JSON.stringify(normalize(testPath))}));
  }`,
      distPath: '',
      testPath,
      rstestContext,
      assetFiles,
      interopDefault,
    });
  }

  // run setup files
  tracker?.transition('setupFiles');
  // Setup files can run in parallel, so no single path fits them. Their chunks
  // resolve from the setup file that loaded them.
  setRunningTestPath(undefined);
  // ESM entries statically import the same runtime chunk. Link it once before
  // starting concurrent entry graphs so SourceTextModule never sees it mid-link.
  if (sequence.setupFiles === 'parallel' && outputModule && runtimeDistPath) {
    await loadModule({
      codeContent: getAssetText(assetFiles, runtimeDistPath),
      distPath: runtimeDistPath,
      runtimeDistPath,
      testPath,
      rstestContext,
      assetFiles,
      interopDefault,
      vmContext,
      cacheCompilation: vmContext !== undefined,
    });
  }
  const finishSetup =
    reusesChunks && setupEntries.length > 0
      ? beginSetupExpect(setupEntries)
      : undefined;
  await runSetupFiles(
    setupEntries,
    async ({ distPath: setupDistPath, testPath: setupTestPath }) => {
      setFederationDynamicImportOrigin(
        federation,
        setupTestPath,
        runtimeGlobal,
      );
      await loadModule({
        codeContent: getAssetText(assetFiles, setupDistPath),
        distPath: setupDistPath,
        runtimeDistPath,
        testPath: setupTestPath,
        rstestContext,
        assetFiles,
        interopDefault,
        vmContext,
        cacheCompilation: vmContext !== undefined,
      });
    },
    sequence.setupFiles,
  ).finally(finishSetup);

  tracker?.transition('collect');
  setRunningTestPath(reusesChunks ? testPath : undefined);
  setFederationDynamicImportOrigin(federation, testPath, runtimeGlobal);
  await loadModule({
    codeContent: getAssetText(assetFiles, distPath),
    distPath,
    runtimeDistPath,
    testPath,
    rstestContext,
    assetFiles,
    interopDefault,
    vmContext,
    cacheCompilation: vmContext !== undefined,
  });
};

type RunInPoolLifecycleHooks = FileCleanupHooks & {
  onTaskErrorHandlingChange?: (active: boolean) => void;
  onWorkerCleanupStart?: (result?: RawTestFileResult) => MaybePromise<void>;
  onWorkerCleanupEnd?: (error?: unknown) => MaybePromise<void>;
  onTestEnvironmentFallback?: (fallback: TestEnvironmentModuleFallback) => void;
};

export function runInPool(
  options: RunWorkerOptions['options'] & { type: 'collect' },
  lifecycleHooks?: RunInPoolLifecycleHooks,
): Promise<CollectTaskResult>;
export function runInPool(
  options: RunWorkerOptions['options'] & { type: 'run' },
  lifecycleHooks?: RunInPoolLifecycleHooks,
): Promise<RawTestFileResult>;
export function runInPool(
  options: RunWorkerOptions['options'],
  lifecycleHooks?: RunInPoolLifecycleHooks,
): Promise<CollectTaskResult | RawTestFileResult>;
export async function runInPool(
  options: RunWorkerOptions['options'],
  lifecycleHooks: RunInPoolLifecycleHooks = {},
): Promise<CollectTaskResult | RawTestFileResult> {
  const taskContext = createNodeTaskContext();
  const run = () => runFile(options, lifecycleHooks, taskContext);
  return options.type === 'run' &&
    !options.context.runtimeConfig.isolate &&
    !isVmPoolType(options.context.pool)
    ? runWithFileTaskContext(taskContext, run)
    : run();
}

async function runFile(
  options: RunWorkerOptions['options'],
  lifecycleHooks: RunInPoolLifecycleHooks,
  taskContext: TaskContext,
): Promise<CollectTaskResult | RawTestFileResult> {
  isTeardown = false;
  const {
    entryInfo: { distPath, runtimeDistPath, testPath },
    setupEntries,
    assets,
    type,
    context: {
      project,
      buildId,
      runtimeConfig: { isolate, bail, detectAsyncLeaks, federation },
    },
  } = options;

  // Early exits can skip the normal rejection wait. Worker cleanup can also
  // schedule new rejections after the file's errors have been collected.
  let needsTeardownWait = true;
  const waitForFileRejections = async () => {
    if (hasActiveTimers()) {
      await waitForPendingRejections();
      return;
    }

    // A reused environment can report late errors at run level. Keep the
    // timers turn before disposal, for leak detection and for the final file.
    const { setImmediate: scheduleImmediate } = getRealTimers();
    if (options.deferTimers && !detectAsyncLeaks && scheduleImmediate) {
      await new Promise<void>((resolve) => scheduleImmediate(resolve));
      if (!hasActiveTimers()) {
        needsTeardownWait = false;
        return;
      }
      await waitForPendingRejections();
      return;
    }

    // Neither timer in a nested unref() pair appears in active resources.
    // Observe timers created during this turn, excluding our own wait.
    const pending = waitForPendingRejections();
    needsTeardownWait = false;
    const hook = createHook({
      init(_id, type) {
        if (isTimer(type)) needsTeardownWait = true;
      },
    });
    hook.enable();
    try {
      await pending;
    } finally {
      hook.disable();
    }
  };

  let deferredResult: RawTestFileResult | undefined;
  const cleanupWorkerFixtureScope = async (): Promise<unknown> => {
    if (!workerFixtureManager.hasInstances() && !hasWorkerCleanups()) {
      return;
    }
    needsTeardownWait = true;
    await lifecycleHooks.onWorkerCleanupStart?.(deferredResult);
    let cleanupError: unknown;
    try {
      await cleanupWorkerFixtures();
    } catch (error) {
      cleanupError = error;
    } finally {
      await lifecycleHooks.onWorkerCleanupEnd?.(cleanupError);
    }
    return cleanupError;
  };

  const importLoader = () =>
    options.context.outputModule
      ? Promise.resolve(esmLoader)
      : import('./loadModule');

  // Keeping the runtime chunk is correct within one compile, but a watch rebuild
  // (bumped `buildId`) would serve a changed shared module from the previous
  // build's cache. Fully flush every loader on the rebuild boundary before
  // loading (see `flushAllLoaderCaches` for why both loaders, not just this
  // task's).
  const isVmPool = isVmPoolType(options.context.pool);
  if (isVmPool) {
    disableVmCompilationCache();
  }
  const buildChanged = lastBuildId !== undefined && lastBuildId !== buildId;
  if (buildChanged) {
    workerCache.clear();
    buildSourceMapCache = undefined;
    const cjsLoader = await import('./loadModule');
    clearEsModuleCompilationCache();
    cjsLoader.clearCompilationCache();
    if (isVmPool) {
      const { clearVmExternalCompilationCache } = await loadVmExternalModules();
      clearVmExternalCompilationCache();
    }
  }
  if (!isVmPool && !isolate && buildChanged) {
    // A rebuild replaces fixture definitions too. Retire instances created by
    // the previous module graph before loading the new graph, otherwise both
    // generations can hold external resources in one reused worker.
    const cleanupError = await cleanupWorkerFixtureScope();
    if (cleanupError) {
      throw cleanupError;
    }
    const { flushAllLoaderCaches } = await import('./interop');
    await flushAllLoaderCaches();
  }
  lastBuildId = buildId;
  buildSourceMapCache =
    !isVmPool && !isolate
      ? (buildSourceMapCache ?? { get: getCachedWorkerSourceMap })
      : undefined;

  const cleanups: (() => MaybePromise<void>)[] = [];
  const pendingRunnerHooks = new Set<Promise<void>>();

  const trackRunnerHook = (call: Promise<void>): Promise<void> => {
    if (!isVmPool) {
      // Observe send errors even when the runner doesn't await the hook.
      // Reporter failures are recorded on the host.
      void call.catch(() => {});
      return call;
    }
    pendingRunnerHooks.add(call);
    void call.then(
      () => pendingRunnerHooks.delete(call),
      () => {
        // Keep rejected calls in the set so teardown can report them.
      },
    );
    return call;
  };

  // Guards cover preparation and teardown, including callbacks after the file
  // context is cleared. Retain this task's constructor until guards are restored.
  let processErrorConstructor: ErrorConstructor = Error;
  const restoreProcessGuards = installVmProcessGuards(
    () => processErrorConstructor,
  );

  const teardown = async () => {
    if (needsTeardownWait || hasActiveTimers()) {
      await waitForPendingRejections();
    }

    const errors: unknown[] = [];
    if (isVmPool) {
      const runnerHookResults = await Promise.allSettled(pendingRunnerHooks);
      pendingRunnerHooks.clear();
      for (const result of runnerHookResults) {
        if (result.status === 'rejected') {
          errors.push(result.reason);
        }
      }
    }
    const cleanupResults = await Promise.allSettled(cleanups.map((fn) => fn()));
    for (const result of cleanupResults) {
      if (result.status === 'rejected') {
        errors.push(result.reason);
      }
    }

    try {
      if (isVmPool) {
        const { flushAllLoaderCaches } = await import('./interop');
        await flushAllLoaderCaches();
      } else if (!isolate) {
        const { clearModuleCache } = await importLoader();
        // Keep the shared runtime chunk so imported module state survives across
        // files. Its cache-control runtime invalidates setup and the next current
        // entry immediately before that file loads. Evict the finished test entry
        // asset once coverage no longer needs loaded source buffers.
        // The ESM loader also keeps the shared chunks, so only entry chunks are
        // compiled for each file. The CommonJS loader needs no entry list: the
        // kept runtime does not require an installed chunk again.
        const evictAssetPaths =
          !coverageProvider || coverageProvider.needsCollectAssets === false
            ? [distPath]
            : undefined;
        clearModuleCache(runtimeDistPath, evictAssetPaths, [
          distPath,
          ...setupEntries.map((entry) => entry.distPath),
        ]);
      }
    } catch (error) {
      errors.push(error);
    } finally {
      restoreProcessGuards();
      isTeardown = true;
    }

    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, 'Failed to tear down the test runtime.');
    }
  };

  // Initialize coverage collector if coverage is enabled
  let coverageProvider: Awaited<
    ReturnType<typeof import('../../coverage').createCoverageProvider>
  > | null = null;

  if (type === 'collect') {
    let collectResult: CollectTaskResult | undefined;
    try {
      const {
        rstestContext,
        runner,
        rpc,
        cleanup,
        unhandledErrors,
        interopDefault,
        vmContext,
      } = await preparePool(
        options,
        taskContext,
        undefined,
        lifecycleHooks.onTestEnvironmentFallback,
        lifecycleHooks.onTaskErrorHandlingChange,
      );
      processErrorConstructor = rstestContext.Error;
      cleanups.push(cleanup);
      const { assetFiles, sourceMaps: sourceMapsFromAssets } =
        await loadTaskAssets(options, assets, rpc);
      sourceMaps = sourceMapsFromAssets;

      await loadFiles({
        rstestContext,
        distPath,
        runtimeDistPath,
        testPath,
        assetFiles,
        setupEntries,
        sequence: options.context.runtimeConfig.sequence,
        interopDefault,
        isolate,
        outputModule: options.context.outputModule,
        federation: federation === true,
        vmContext,
        runtimeGlobal: rstestContext.global,
      });
      const tests = await runner.collectTests();
      await waitForFileRejections();
      lifecycleHooks.onTaskErrorHandlingChange?.(false);
      collectResult = {
        project,
        testPath,
        tests,
        errors: await formatTestErrors(unhandledErrors),
      };
    } catch (err) {
      collectResult = {
        project,
        testPath,
        tests: [],
        errors: await formatTestError(err),
      };
    } finally {
      lifecycleHooks.onTaskErrorHandlingChange?.(false);
      try {
        if (isolate || isVmPool) {
          const workerCleanupError = await cleanupWorkerFixtureScope();
          if (workerCleanupError && collectResult) {
            collectResult.errors = [
              ...(collectResult.errors ?? []),
              ...(await formatTestError(workerCleanupError)),
            ];
          }
        }
      } finally {
        await teardown();
        sourceMaps = {};
      }
    }
    return collectResult!;
  }

  const tracker = new PhaseTracker(
    options.context.trace
      ? {
          trace: {
            testPath,
            project: options.context.project,
          },
          pid: tracePid,
        }
      : undefined,
  );
  let runResult: RawTestFileResult = {
    testId: getFileTaskId(testPath),
    project,
    testPath,
    status: 'failed',
    name: '',
    results: [],
    errors: [],
  };
  let loadDuration: number | undefined;
  let asyncLeakDetector: ReturnType<typeof createAsyncLeakDetector> | undefined;

  try {
    tracker.transition('prepare');
    const {
      rstestContext,
      runner,
      rpc,
      silentConsoleController,
      api,
      cleanup,
      unhandledErrors,
      interopDefault,
      vmContext,
    } = await preparePool(
      options,
      taskContext,
      tracker,
      lifecycleHooks.onTestEnvironmentFallback,
      lifecycleHooks.onTaskErrorHandlingChange,
    );
    processErrorConstructor = rstestContext.Error;
    cleanups.push(cleanup);
    if (detectAsyncLeaks) {
      asyncLeakDetector = createAsyncLeakDetector(taskContext);
      asyncLeakDetector.enable();
    }

    if (bail && (await rpc.getCountOfFailedTests()) >= bail) {
      runResult = {
        testId: getFileTaskId(testPath),
        project,
        testPath,
        status: 'skipped',
        name: '',
        results: [],
      };
      return runResult;
    }

    if (options.context.runtimeConfig.coverage?.enabled) {
      const { createCoverageProvider } = await import('../../coverage');
      coverageProvider = await createCoverageProvider(
        options.context.runtimeConfig.coverage,
        options.context.projectRoot,
      );
    }
    if (coverageProvider) {
      await coverageProvider.init({
        // Coverage providers execute in the worker realm, while instrumented
        // code executes in this file's VM realm.
        global: rstestContext.global as typeof globalThis,
        reuseModules: !isolate && !isVmPool,
      });
    }

    const loadStart = getRealNow();
    tracker.transition('load', loadStart);
    let assetFiles: AssetFiles;
    try {
      const loadedAssets = await loadTaskAssets(options, assets, rpc);
      assetFiles = loadedAssets.assetFiles;
      sourceMaps = loadedAssets.sourceMaps;

      // Observed for the same reason as `trackRunnerHook`.
      void rpc
        .onTestFileStart({
          testId: getFileTaskId(testPath),
          testPath,
          project,
          tests: [],
        })
        .catch(() => {});

      // Keep file-level context only while evaluating top-level module code.
      // Once the runner starts, suite/case tasks should own subsequent logs so
      // passed suite buffers are not replayed by the final file-level flush.
      taskContext.setFallback({
        taskId: getFileTaskId(testPath),
        taskType: 'file',
        testPath,
      });

      await loadFiles({
        rstestContext,
        distPath,
        runtimeDistPath,
        testPath,
        assetFiles,
        setupEntries,
        sequence: options.context.runtimeConfig.sequence,
        interopDefault,
        isolate,
        outputModule: options.context.outputModule,
        federation: federation === true,
        vmContext,
        runtimeGlobal: rstestContext.global,
        tracker,
      });
      taskContext.setFallback(undefined);
      // Snapshot setup awaits host RPC and must finish before describe callbacks
      // can replace process.nextTick with fake timers in child processes.
      await runner.prepareTests(testPath);
    } finally {
      const loadEnd = getRealNow();
      loadDuration = loadEnd - loadStart;
      // Keep the detailed phases inside the exact reported loading interval.
      tracker.end(loadEnd);
      tracker.recordFileLoad(loadStart, loadDuration);
      taskContext.setFallback(undefined);
    }

    tracker.transition('tests');
    const collectCoverage = async (
      result: RawTestFileResult,
    ): Promise<void> => {
      if (!coverageProvider) {
        return;
      }
      const provider = coverageProvider;
      tracker.transition('coverage');
      const collectOptions: CoverageCollectOptions = {
        outputModule: options.context.outputModule,
        knownCoverageStructures: options.knownCoverageStructures,
      };
      if (provider.needsCollectAssets !== false) {
        // Under `isolate: false` this file can run module instances that earlier
        // files in this worker loaded, so coverage sees their assets too.
        const { getLoadedAssetFiles, wrapperLength } = await importLoader();
        const loadedAssetFiles = getLoadedAssetFiles();
        const assets: Record<string, string> = {};
        for (const name of Object.keys(loadedAssetFiles)) {
          if (/\.[cm]?js$/.test(name)) {
            assets[name] = getAssetText(loadedAssetFiles, name);
          }
        }
        const maps: Record<string, string> = Object.create(null);
        for (const name of Object.keys(sourceMaps)) {
          maps[name] = decompressSourceMap(sourceMaps[name]!);
        }
        collectOptions.assetFiles = assets;
        collectOptions.sourceMaps = maps;
        collectOptions.wrapperLength = wrapperLength;
      }

      const collect = async () => {
        const coverageMap = await provider.collect(collectOptions);
        if (coverageMap) {
          result.coverage = {};
          Object.entries(coverageMap.toJSON()).forEach(([key, value]) => {
            if ('toJSON' in value)
              result.coverage![key] = value.toJSON() as FileCoverageData;
            else result.coverage![key] = value;
          });
        }
      };

      if (
        provider.collectRaw &&
        (provider.mergeRawCoverage || provider.resolveRawCoverage)
      ) {
        const rawCoverage = await provider.collectRaw(collectOptions);
        if (rawCoverage != null) {
          result.coverageRaw = rawCoverage;
        } else {
          await collect();
        }
      } else {
        await collect();
      }
      tracker.transition('tests');
    };

    let notifyFileCleanup = false;
    let fileCleanupResult: RawTestFileResult | undefined;
    const runnerHooks: RunnerHooks & FileCleanupHooks = {
      onTestFileReady: options.skipFileReady
        ? undefined
        : (test) => trackRunnerHook(rpc.onTestFileReady(test)),
      onTestSuiteStart: (test) =>
        trackRunnerHook(
          (async () => {
            tracker.recordSuiteStart(test);
            if (!options.skipSuiteEvents) {
              await rpc.onTestSuiteStart(test);
            }
          })(),
        ),
      onTestSuiteResult: (result) =>
        trackRunnerHook(
          (async () => {
            tracker.recordSuiteResult(result);
            silentConsoleController.flushBufferedLogsForTask({
              taskId: result.testId,
              status: result.status,
              taskParentNames: result.parentNames,
              taskType: 'suite',
              testPath: result.testPath,
            });
            if (!options.skipSuiteEvents) {
              await rpc.onTestSuiteResult(result);
            }
          })(),
        ),
      onTestCaseStart: (test) =>
        trackRunnerHook(
          (async () => {
            tracker.recordCaseStart(test);
            await rpc.onTestCaseStart(test);
          })(),
        ),
      onTestCaseFailure: (test) => trackRunnerHook(rpc.onTestCaseFailure(test)),
      onTestCaseResult: (result) =>
        trackRunnerHook(
          (async () => {
            tracker.recordCaseResult(result);
            silentConsoleController.flushBufferedLogsForTask({
              taskId: result.testId,
              status: result.status,
              taskParentNames: result.parentNames,
              taskType: 'case',
              testPath: result.testPath,
            });
            await rpc.onTestCaseResult(result);
          })(),
        ),
      onFileCleanupStart: async (result) => {
        fileCleanupResult = result;
        if (result && loadDuration !== undefined) {
          result.loadDuration = loadDuration;
        }
        notifyFileCleanup = fileContext().testRunner.hasFileFixtures();
        if (notifyFileCleanup) {
          await lifecycleHooks.onFileCleanupStart?.(result);
        } else {
          // The worker cleanup watchdog may still need a provisional result.
          // Keep coverage collected below out of that second IPC payload.
          deferredResult = coverageProvider && result ? { ...result } : result;
        }
      },
      onFileCleanupEnd: async () => {
        if (notifyFileCleanup) {
          await lifecycleHooks.onFileCleanupEnd?.();
        }
        if (fileCleanupResult) {
          await collectCoverage(fileCleanupResult);
        }
      },
      getCountOfFailedTests: async () => {
        return rpc.getCountOfFailedTests();
      },
    };
    const results = await runner.runTests(testPath, runnerHooks, api);

    if (asyncLeakDetector) {
      await waitForPendingRpcWrites();

      // Undo any time mocking before collecting leaks and before a reused worker
      // runs the next file. This must cover BOTH full fake timers and a
      // date-only `setSystemTime()` pin (which leaves `isFakeTimers()` false);
      // `useRealTimers()` is an idempotent no-op when nothing is mocked.
      api.rstest.useRealTimers();
      const asyncLeakErrors = await asyncLeakDetector.collectErrors();
      if (asyncLeakErrors.length > 0) {
        results.status = 'failed';
        results.errors = (results.errors || []).concat(asyncLeakErrors);
      }
    }

    await waitForFileRejections();
    // Deferred timers can fire during teardown, after the result is sealed
    // but before the next worker task starts.
    if (options.deferTimers) markFileCompleted(taskContext);
    lifecycleHooks.onTaskErrorHandlingChange?.(false);
    if (unhandledErrors.length > 0) {
      results.status = 'failed';
      results.errors = (results.errors || []).concat(
        ...(await formatTestErrors(unhandledErrors)),
      );
    }

    silentConsoleController.flushBufferedLogsForTask({
      taskId: results.testId,
      status: results.status,
      taskParentNames: results.parentNames,
      taskType: 'file',
      testPath: results.testPath,
    });

    runResult = results;
    return runResult;
  } catch (err) {
    runResult = {
      testId: getFileTaskId(testPath),
      project,
      testPath,
      status: 'failed',
      name: '',
      results: [],
      errors: await formatTestError(err),
    };
    return runResult;
  } finally {
    if (loadDuration !== undefined) {
      runResult.loadDuration = loadDuration;
    }
    lifecycleHooks.onTaskErrorHandlingChange?.(false);
    tracker.transition('teardown');
    taskContext.setFallback(undefined);
    asyncLeakDetector?.disable();
    const teardownErrors: unknown[] = [];
    try {
      if (isolate || isVmPool) {
        const workerCleanupError = await cleanupWorkerFixtureScope();
        if (workerCleanupError) {
          runResult.status = 'failed';
          runResult.errors = [
            ...(runResult.errors ?? []),
            ...(await formatTestError(workerCleanupError)),
          ];
        }
      }
    } catch (error) {
      teardownErrors.push(error);
    }
    try {
      coverageProvider?.cleanup();
    } catch (error) {
      teardownErrors.push(error);
    }
    try {
      await teardown();
    } catch (error) {
      teardownErrors.push(error);
    }
    tracker.end();
    if (teardownErrors.length > 0) {
      runResult.status = 'failed';
      runResult.errors = [
        ...(runResult.errors ?? []),
        ...(await formatTestErrors(teardownErrors)),
      ];
    }
    const traceEvents = tracker.getTraceEvents();
    if (traceEvents) {
      runResult.traceEvents = traceEvents;
    }
    sourceMaps = {};
  }
}
