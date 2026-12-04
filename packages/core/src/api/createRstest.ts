/** Instance implementation shared by the public entry and the CLI. */
import type { LoadConfigResult } from '@rsbuild/core';
import type { CommonOptions } from '../cli/init';
import { initRstestEnv } from '../cli/prepare';
import {
  buildResolvedRunner,
  type CreateRstestContextFn,
  isRelatedRun,
} from '../core/execution/buildRunner';
import { createRstest as createRstestContext } from '../core';
import {
  resolveRunnerInputs,
  resolveRunnerOperationInputs,
} from '../core/config/resolveConfig';
import { exitReporters } from '../reporter';
import { markReporterSkipsCoveragePayload } from '../reporter/utils';
import type {
  InternalContext,
  ListCommandResult,
  RawTestInfo,
  RstestConfig,
  TestInfo,
} from '../types';
import {
  getAbsolutePath,
  getTaskNameWithPrefix,
  ROOT_SUITE_NAME,
} from '../utils';
import type { PackageInstallerConfirm } from '../utils/packageInstaller';
import { createListTestsError, type ListTestsError } from './listTestsError';
import { createResultReporter, type ResultReporter } from './result';
import type {
  CreateRstestOptions,
  ListedTest,
  ListOptions,
  MergeReportsOptions,
  RstestContext,
  RstestInstance,
  RstestWatcher,
  RunOptions,
  TestRunResult,
  WatchCoverageOptions,
  WatchOptions,
  WatchRerunOptions,
} from './types';

type HostRuntime = {
  embedded: boolean;
  cliRoot?: string;
  packageInstallerConfirm?: PackageInstallerConfirm;
  onExitCodeChange?: (code: number) => void;
  onFatalWatchFailure?: (error: Error) => void;
};

const toCommonOptions = ({
  filters: _filters,
  ...common
}: RunOptions = {}): CommonOptions => common;

const listedRunModes = {
  run: undefined,
  skip: 'skip',
  todo: 'todo',
  only: undefined,
} satisfies Record<TestInfo['runMode'], ListedTest['runMode']>;

const applySnapshotUpdateOption = (
  context: InternalContext,
  update: boolean | undefined,
): void => {
  if (update === false) {
    context.snapshotManager.options.updateSnapshot = 'none';
  }
};

const flattenListedTests = (
  files: ListCommandResult[],
  options: ListOptions,
): ListedTest[] => {
  if (options.filesOnly) {
    return files.map((file) => ({
      testPath: file.testPath,
      project: file.project,
      type: 'file',
    }));
  }

  const listed: ListedTest[] = [];
  const visit = (test: RawTestInfo): void => {
    if (
      test.type === 'case' ||
      (options.includeSuites &&
        test.type === 'suite' &&
        test.name !== ROOT_SUITE_NAME)
    ) {
      // Structured consumers need skipped declarations to build a complete
      // test tree. The CLI renderer deliberately continues to omit them.
      listed.push({
        testPath: test.testPath,
        name: test.name,
        fullName: getTaskNameWithPrefix(test),
        parentNames: test.parentNames ?? [],
        project: test.project,
        location: test.location,
        runMode: listedRunModes[test.runMode],
        type: test.type,
      });
    }
    if (test.type === 'suite') {
      test.tests.forEach(visit);
    }
  };

  for (const file of files) {
    file.tests.forEach(visit);
  }
  return listed;
};

export async function createRstestInstance(
  options: CreateRstestOptions,
  runtime: HostRuntime,
): Promise<RstestInstance> {
  initRstestEnv();

  const cwd = options.cwd
    ? getAbsolutePath(process.cwd(), options.cwd)
    : process.cwd();
  const config = options.config ?? {};

  let result: LoadConfigResult<RstestConfig>;

  if ('content' in config && 'filePath' in config) {
    result = {
      ...config,
      dependencies: config.dependencies ?? [],
      content: config.content,
      filePath:
        config.filePath === null ? null : getAbsolutePath(cwd, config.filePath),
    };
  } else {
    result = { content: config, filePath: null, dependencies: [] };
  }

  const initialInputs = await resolveRunnerInputs({
    result,
    options: { configLoader: options.configLoader },
    cwd,
  });
  const initialContext = createRstestContext(
    {
      ...initialInputs,
      embedded: runtime.embedded,
      initializeReporters: false,
    },
    'run',
    undefined,
  ).context;
  const context: RstestContext = {
    version: initialContext.version,
    rootPath: initialContext.rootPath,
    config: initialContext.normalizedConfig,
    projects: initialContext.projects.map((project) => ({
      name: project.name,
      rootPath: project.rootPath,
      configFilePath: project.configFilePath,
      configFileDependencies: project.configFileDependencies,
    })),
  };

  const createHostContext: CreateRstestContextFn = (
    input,
    command,
    filters,
  ) => {
    const instance = createRstestContext(
      { ...input, cliRoot: runtime.cliRoot },
      command,
      filters,
    );
    instance.context.packageInstallerConfirm = runtime.packageInstallerConfirm;
    instance.context.onFatalWatchFailure = runtime.onFatalWatchFailure;
    if (runtime.onExitCodeChange) {
      instance.context.exitCode.onChange(runtime.onExitCodeChange);
    }
    return instance;
  };

  const build = async (
    command: 'run' | 'watch' | 'list' | 'merge-reports',
    runOptions: RunOptions,
    commonOptions = toCommonOptions(runOptions),
  ) => {
    const engine = await buildResolvedRunner({
      inputs: resolveRunnerOperationInputs({
        inputs: initialInputs,
        options: commonOptions,
      }),
      options: commonOptions,
      command,
      filters: runOptions.filters,
      createRstestContext: createHostContext,
      embedded: runtime.embedded,
    });
    return engine;
  };

  type Engine = Awaited<ReturnType<typeof build>>;
  const withEngine = async <Result>(
    command: 'run' | 'list' | 'merge-reports',
    runOptions: RunOptions,
    commonOptions: CommonOptions | undefined,
    operation: (engine: Engine) => Promise<Result>,
  ): Promise<Result> => {
    let engine: Engine | undefined;
    try {
      engine = await build(command, runOptions, commonOptions);
      return await operation(engine);
    } finally {
      if (engine) {
        await exitReporters(engine.context);
      }
    }
  };

  const registerResultReporter = (
    context: InternalContext,
    onResult?: WatchOptions['onResult'],
  ): ResultReporter => {
    const capture = createResultReporter(context, { onResult });
    if (!runtime.embedded) {
      markReporterSkipsCoveragePayload(capture.reporter);
    }
    context.reporters.push(capture.reporter);
    return capture;
  };

  const withCapturedResult = async (
    command: 'run' | 'merge-reports',
    runOptions: RunOptions,
    commonOptions: CommonOptions | undefined,
    operation: (engine: Engine) => Promise<void>,
  ): Promise<TestRunResult> => {
    return withEngine(command, runOptions, commonOptions, async (engine) => {
      const capture = registerResultReporter(engine.context);
      const result = capture.nextResult();
      await operation(engine);
      return await result;
    });
  };

  return {
    context,

    async run(runOptions: RunOptions = {}): Promise<TestRunResult> {
      return withCapturedResult(
        'run',
        runOptions,
        undefined,
        async (engine) => {
          applySnapshotUpdateOption(engine.context, runOptions.update);
          await engine.runTests();
        },
      );
    },

    async watch(
      watchOptions: WatchOptions & RunOptions = {},
    ): Promise<RstestWatcher> {
      const {
        onResult,
        initialRun = true,
        autoRun = true,
        ...runOptions
      } = watchOptions;
      const commonOptions = toCommonOptions(runOptions);
      if (isRelatedRun(commonOptions)) {
        throw new Error(
          'watch() does not support the `related` or `changed` options. Use run() for a one-shot related run.',
        );
      }
      const engine = await build('watch', runOptions, commonOptions);
      engine.context.watchOptions = { initialRun, autoRun };
      let capture: ResultReporter;
      try {
        capture = registerResultReporter(engine.context, onResult);
        applySnapshotUpdateOption(engine.context, runOptions.update);
        const initialResult = initialRun ? capture.nextResult() : undefined;
        await engine.runTests();
        if (initialResult) {
          await initialResult;
          capture.consumeLastResult();
        }
      } catch (error) {
        await exitReporters(engine.context);
        throw error;
      }

      const watchSession = engine.context.watchSession;
      const closeWatchSession = engine.context.closeWatchSession;
      let closePromise: Promise<void> | undefined;
      return {
        get autoRun(): boolean {
          return watchSession?.autoRun ?? autoRun;
        },
        get coverageEnabled(): boolean {
          return (
            watchSession?.coverageEnabled ??
            engine.context.normalizedConfig.coverage.enabled
          );
        },
        rerun(options?: WatchRerunOptions) {
          if (!watchSession) {
            return Promise.reject(new Error('Watch session is closed.'));
          }
          return watchSession.rerun(options, {
            clearResult: capture.clearLastResult,
            consumeResult: capture.consumeLastResult,
            createCancelledResult: capture.createCancelledResult,
          });
        },
        cancel(): Promise<void> {
          return watchSession?.cancel() ?? Promise.resolve();
        },
        setAutoRun(enabled: boolean): void {
          watchSession?.setAutoRun(enabled);
        },
        setCoverage(coverage: boolean | WatchCoverageOptions): Promise<void> {
          if (!watchSession) {
            return Promise.reject(new Error('Watch session is closed.'));
          }
          return watchSession.setCoverage(coverage);
        },
        close(): Promise<void> {
          if (!closePromise) {
            closePromise =
              closeWatchSession?.() ?? exitReporters(engine.context);
          }
          return closePromise;
        },
      };
    },

    async listTests(
      listOptions: ListOptions & RunOptions = {},
    ): Promise<ListedTest[]> {
      const commonOptions = toCommonOptions(listOptions);
      return withEngine('list', listOptions, commonOptions, async (engine) => {
        const result = await engine.listTests({
          filesOnly: listOptions.filesOnly,
        });
        let collectionError: ListTestsError | undefined;
        try {
          if (
            result.list.some((file) => file.errors?.length) ||
            result.errors.length
          ) {
            collectionError = await createListTestsError(result);
          }
        } finally {
          await result.close();
        }
        if (collectionError) {
          throw collectionError;
        }
        if (engine.context.exitCode.current !== 0) {
          throw new Error('Failed to list tests.');
        }
        return flattenListedTests(result.list, listOptions);
      });
    },

    async mergeReports(
      mergeOptions: MergeReportsOptions = {},
    ): Promise<TestRunResult> {
      const { path, cleanup, reporters, coverage } = mergeOptions;
      return withCapturedResult(
        'merge-reports',
        { reporters, coverage },
        undefined,
        async (engine) => {
          await engine.mergeReports({ path, cleanup });
        },
      );
    },
  };
}

/**
 * Create a reusable Rstest instance.
 *
 * The configuration is resolved during creation and reused as the instance's
 * base configuration. Operation options are applied without mutating it.
 */
export const createRstest = (
  options: CreateRstestOptions = {},
): Promise<RstestInstance> => createRstestInstance(options, { embedded: true });
