import { beforeEach, describe, expect, it, rs } from '@rstest/core';
import type { TestSequencer } from '../../src/types';
import type { RsbuildInstance } from '@rsbuild/core';
import { createSetupFileState } from '../../src/core/config/setupFileState';
import {
  createCoverageResourceLoaders,
  createNodeExecutor,
} from '../../src/core/execution/nodeExecutor';
import { RunTimer } from '../../src/core/execution/runTimer';
import type { Rstest } from '../../src/core/rstest';
import { createDeferred, createTraceController } from '../../src/utils';

type MockPoolRunParams = {
  project: { name: string; environmentName: string };
  entries: Array<{ testPath: string; distPath: string }>;
  onEnqueued?: () => void;
};

let poolRunTestsImpl: (
  params: MockPoolRunParams,
) => Promise<{ results: any[]; testResults: any[]; bundleCoverage: any[] }>;
let poolCloseImpl: () => Promise<void>;
let poolCleanupErrors: Error[];
let poolDrainIdleCalls: number;
let poolCloseCalls: number;
let closeServerCalls: number;
let getRsbuildStatsImpl: (options: { environmentName: string }) => Promise<any>;
let runGlobalSetupImpl: (
  context: unknown,
  project: { environmentName: string },
) => Promise<{ success: boolean; errors?: any[] }>;
let envReadyForImpl: (environmentName: string) => Promise<void>;
let envReadyAllImpl: () => Promise<void>;
let envCleanupCalls: number;
let lastPrepareEnvOptions:
  { awaitReady?: boolean; signal?: AbortSignal } | undefined;

rs.mock('../../src/pool', () => ({
  createPool: async () => ({
    runTests: (params: MockPoolRunParams) => poolRunTestsImpl(params),
    collectTests: async () => [],
    cleanupWorkerFixtures: async () => poolCleanupErrors,
    drainWorkerStopErrors: async () => [],
    drainIdle: () => {
      poolDrainIdleCalls += 1;
    },
    interrupt: () => {},
    close: async () => {
      poolCloseCalls += 1;
      await poolCloseImpl();
    },
  }),
}));

rs.mock('../../src/core/build/rsbuild', () => ({
  CompileFailedError: class CompileFailedError extends Error {
    error: Error;
    constructor(error: Error) {
      super(error.message);
      this.error = error;
    }
  },
  getInspectedConfig: () => undefined,
  createRsbuildServer: async () => ({
    getRsbuildStats: (options: { environmentName: string }) =>
      getRsbuildStatsImpl(options),
    closeServer: async () => {
      closeServerCalls += 1;
    },
  }),
}));

rs.mock('../../src/core/environment/envDependencies', () => ({
  ensureTestEnvironmentDependencies: async () => {},
}));

rs.mock('../../src/core/environment/testEnvironmentModule', () => ({
  prepareTestEnvironmentModules: async (options: {
    awaitReady?: boolean;
    signal?: AbortSignal;
  }) => {
    lastPrepareEnvOptions = options;
    return {
      modules: new Map(),
      readyFor: (environmentName: string) => envReadyForImpl(environmentName),
      readyAll: () => envReadyAllImpl(),
      update: async () => {},
      cleanup: async () => {
        envCleanupCalls += 1;
      },
    };
  },
  settleServerAndTestEnvironmentModules: async ({
    server,
    modules,
  }: {
    server: Promise<unknown>;
    modules: Promise<unknown>;
  }) => ({
    server: await server,
    testEnvironmentModules: await modules,
  }),
}));

rs.mock('../../src/core/execution/globalSetup', () => ({
  shouldRunGlobalSetup: (
    _project: unknown,
    entriesCount: number,
    globalSetupCount: number,
  ) => entriesCount > 0 && globalSetupCount > 0,
  runGlobalSetup: (context: unknown, project: { environmentName: string }) =>
    runGlobalSetupImpl(context, project),
  cycleFailureOutcome: (errors: Error[]) => ({
    results: [],
    testResults: [],
    errors,
    failure: 'setup' as const,
  }),
}));

rs.mock('../../src/core/execution/resultsCache', () => ({
  readResultsCache: async () => undefined,
  writeResultsCache: async () => {},
  sequenceKey: (project: string, _root: string, testPath: string) =>
    `${project}:${testPath}`,
}));

const createMockProject = (
  name: string,
  options?: { globalSetup?: string[] },
) => ({
  name,
  environmentName: name,
  rootPath: '/repo',
  outputModule: true,
  normalizedConfig: {
    name,
    globalSetup: options?.globalSetup ?? [],
  },
});

const createMockContext = (sequencer?: TestSequencer) =>
  ({
    rootPath: '/repo',
    normalizedConfig: {
      bail: 0,
      sequence: { hooks: 'stack', setupFiles: 'list', sequencer },
      onlyFailures: false,
      testNamePattern: undefined,
      shard: undefined,
      isolate: false,
    },
    stateManager: {
      testFiles: undefined,
      getCountOfFailedTests: () => 0,
    },
    exitCode: {
      raise: () => {},
    },
  }) as unknown as Rstest;

const createMockStats = (testPath: string, hasGlobalSetup = false) => ({
  assetNames: [],
  entries: [{ testPath, distPath: `${testPath}.js`, files: [] }],
  setupEntries: [],
  globalSetupEntries: hasGlobalSetup
    ? [{ testPath: 'globalSetup.ts', distPath: 'globalSetup.js', files: [] }]
    : [],
  getAssetFiles: async () => ({}),
  getSourceMaps: async () => ({}),
  diskSourceMapPaths: undefined,
  affectedEntries: [],
  deletedEntries: [],
});

describe('createCoverageResourceLoaders', () => {
  it('loads resources by normalized aliases using canonical asset names', async () => {
    const privateAsset = '/private/var/folders/project/dist/Chunk.js';
    const windowsAsset = 'C:/Repo/dist/Other.js';
    const privateAlias = '/var/folders/project/dist/chunk.js';
    const windowsAlias = 'c:\\repo\\dist\\other.js';
    const requestedAssets = [privateAlias, windowsAlias];
    const getAssetFiles = rs.fn(async (names: string[]) =>
      Object.fromEntries(
        names.map((name) => [name, Buffer.from(`source:${name}`)]),
      ),
    );
    const getSourceMaps = rs.fn(async (names: string[]) =>
      Object.fromEntries(names.map((name) => [name, `map:${name}`])),
    );
    const loaders = createCoverageResourceLoaders([
      {
        assetNames: [privateAsset, windowsAsset],
        getAssetFiles,
        getSourceMaps,
      },
    ]);

    await expect(loaders.loadAssetFiles(requestedAssets)).resolves.toEqual({
      [privateAlias]: `source:${privateAsset}`,
      [windowsAlias]: `source:${windowsAsset}`,
    });
    await expect(loaders.loadSourceMaps(requestedAssets)).resolves.toEqual({
      [privateAlias]: `map:${privateAsset}`,
      [windowsAlias]: `map:${windowsAsset}`,
    });
    expect(getAssetFiles).toHaveBeenCalledWith([privateAsset, windowsAsset]);
    expect(getSourceMaps).toHaveBeenCalledWith([privateAsset, windowsAsset]);
  });
});

describe('createNodeExecutor pool lifecycle', () => {
  beforeEach(() => {
    poolDrainIdleCalls = 0;
    poolCloseCalls = 0;
    closeServerCalls = 0;
    envCleanupCalls = 0;
    lastPrepareEnvOptions = undefined;
    envReadyForImpl = async () => {};
    envReadyAllImpl = async () => {};
    poolCleanupErrors = [];
    poolCloseImpl = async () => {};
    runGlobalSetupImpl = async () => ({ success: true });
    poolRunTestsImpl = async ({ project, entries, onEnqueued }) => {
      onEnqueued?.();
      return {
        results: entries.map((entry) => ({
          testPath: entry.testPath,
          project: project.name,
          status: 'passed',
          results: [],
        })),
        testResults: [],
        bundleCoverage: [],
      };
    };
    getRsbuildStatsImpl = async ({ environmentName }) =>
      createMockStats(`/repo/${environmentName}.test.ts`);
  });

  const makeExecutor = (
    projects: ReturnType<typeof createMockProject>[],
    options?: { isWatchMode?: boolean; sequencer?: TestSequencer },
  ) => {
    const traceRun = createTraceController({
      enabled: false,
      rootPath: '/repo',
      embedded: false,
    }).beginRun();
    return createNodeExecutor(createMockContext(options?.sequencer), {
      rsbuildInstance: {} as RsbuildInstance,
      setupFileState: createSetupFileState(),
      globTestSourceEntries: async () => ({}),
      getPlan: () =>
        ({
          nodeProjectsToRun: projects,
          entriesCache: new Map(),
        }) as unknown as ReturnType<
          Parameters<typeof createNodeExecutor>[1]['getPlan']
        >,
      coverageProvider: null,
      isWatchMode: options?.isWatchMode ?? false,
      getTraceRun: () => traceRun,
      timer: new RunTimer(),
    });
  };

  it('drains idle workers and closes the pool before returning from a non-watch cycle', async () => {
    const executor = makeExecutor([createMockProject('app')]);

    const outcome = await executor.runCycle({
      buildId: 1,
      mode: 'all',
      updateSnapshot: 'none',
    });

    expect(outcome.results).toHaveLength(1);
    expect(outcome.errors).toEqual([]);
    expect(poolDrainIdleCalls).toBe(1);
    expect(poolCloseCalls).toBe(1);
    expect(closeServerCalls).toBe(0);

    await executor.close();
    expect(closeServerCalls).toBe(1);
  });

  it('keeps sibling results when a project sequencer rejects', async () => {
    const error = new Error('timings unavailable');
    const executor = makeExecutor(
      [createMockProject('app'), createMockProject('lib')],
      {
        async sequencer(paths, { projectName }) {
          if (projectName === 'app') throw error;
          return paths;
        },
      },
    );

    const outcome = await executor.runCycle({
      buildId: 1,
      mode: 'all',
      updateSnapshot: 'none',
      onSelected: async () => undefined,
    });

    expect(outcome.errors).toEqual([error]);
    expect(outcome.failure).toBe('setup');
    expect(outcome.testPaths).toEqual(['/repo/lib.test.ts']);
    expect(outcome.results).toHaveLength(1);
    expect(poolCloseCalls).toBe(1);
  });

  it('records pool close errors on the outcome without discarding test results', async () => {
    poolCloseImpl = async () => {
      throw new AggregateError(
        [new Error('worker-1 stop failed'), new Error('worker-2 stop failed')],
        'Failed to stop test workers.',
      );
    };
    const executor = makeExecutor([createMockProject('app')]);

    const outcome = await executor.runCycle({
      buildId: 1,
      mode: 'all',
      updateSnapshot: 'none',
    });

    expect(outcome.results).toHaveLength(1);
    expect(outcome.errors.map((error) => error.message)).toEqual([
      'worker-1 stop failed',
      'worker-2 stop failed',
    ]);
  });

  it('waits until all projects have enqueued tasks before draining idle workers when globalSetup delays a sibling', async () => {
    const setupGate = createDeferred<void>();
    let drainCallsWhenProjectAFinished = -1;

    getRsbuildStatsImpl = async ({ environmentName }) =>
      createMockStats(
        `/repo/${environmentName}.test.ts`,
        environmentName === 'slow-setup',
      );
    runGlobalSetupImpl = async (_context, project) => {
      if (project.environmentName === 'slow-setup') {
        await setupGate.promise;
      }
      return { success: true };
    };
    poolRunTestsImpl = async ({ project, entries, onEnqueued }) => {
      onEnqueued?.();
      if (project.environmentName === 'fast') {
        drainCallsWhenProjectAFinished = poolDrainIdleCalls;
        setupGate.resolve();
      }
      return {
        results: entries.map((entry) => ({
          testPath: entry.testPath,
          project: project.name,
          status: 'passed',
          results: [],
        })),
        testResults: [],
        bundleCoverage: [],
      };
    };

    const executor = makeExecutor([
      createMockProject('fast'),
      createMockProject('slow-setup', { globalSetup: ['globalSetup.ts'] }),
    ]);

    await executor.runCycle({
      buildId: 1,
      mode: 'all',
      updateSnapshot: 'none',
    });

    expect(drainCallsWhenProjectAFinished).toBe(0);
    expect(poolDrainIdleCalls).toBe(1);
    expect(poolCloseCalls).toBe(1);
  });

  it('waits for staggered dispatchAsReady builds before draining idle workers', async () => {
    const secondBuildGate = createDeferred<void>();
    let drainCallsAfterFirstProject = -1;

    getRsbuildStatsImpl = async ({ environmentName }) => {
      if (environmentName === 'second') {
        await secondBuildGate.promise;
      }
      return createMockStats(`/repo/${environmentName}.test.ts`);
    };
    poolRunTestsImpl = async ({ project, entries, onEnqueued }) => {
      onEnqueued?.();
      if (project.environmentName === 'first') {
        drainCallsAfterFirstProject = poolDrainIdleCalls;
        secondBuildGate.resolve();
      }
      return {
        results: entries.map((entry) => ({
          testPath: entry.testPath,
          project: project.name,
          status: 'passed',
          results: [],
        })),
        testResults: [],
        bundleCoverage: [],
      };
    };

    const executor = makeExecutor([
      createMockProject('first'),
      createMockProject('second'),
    ]);

    await executor.runCycle({
      buildId: 1,
      mode: 'all',
      updateSnapshot: 'none',
    });

    expect(drainCallsAfterFirstProject).toBe(0);
    expect(poolDrainIdleCalls).toBe(1);
    expect(poolCloseCalls).toBe(1);
  });

  it('keeps workers alive in watch mode', async () => {
    const executor = makeExecutor([createMockProject('app')], {
      isWatchMode: true,
    });

    await executor.runCycle({
      buildId: 1,
      mode: 'all',
      updateSnapshot: 'none',
    });

    expect(poolDrainIdleCalls).toBe(0);
    expect(poolCloseCalls).toBe(0);
    expect(lastPrepareEnvOptions?.awaitReady).toBe(true);

    await executor.close();
    expect(poolCloseCalls).toBe(1);
    expect(closeServerCalls).toBe(1);
    expect(envCleanupCalls).toBe(1);
  });

  it('dispatches pure-Node projects in dispatchAsReady without waiting for a slow sibling DOM prebundle', async () => {
    const domReadyGate = createDeferred<void>();
    const dispatchedProjects: string[] = [];
    let drainCallsAfterNodeProject = -1;

    envReadyForImpl = async (environmentName) => {
      if (environmentName === 'dom-app') {
        await domReadyGate.promise;
      }
    };
    poolRunTestsImpl = async ({ project, entries, onEnqueued }) => {
      dispatchedProjects.push(project.environmentName);
      onEnqueued?.();
      if (project.environmentName === 'node-app') {
        drainCallsAfterNodeProject = poolDrainIdleCalls;
        domReadyGate.resolve();
      }
      return {
        results: entries.map((entry) => ({
          testPath: entry.testPath,
          project: project.name,
          status: 'passed',
          results: [],
        })),
        testResults: [],
        bundleCoverage: [],
      };
    };

    const executor = makeExecutor([
      createMockProject('node-app'),
      createMockProject('dom-app'),
    ]);

    const outcome = await executor.runCycle({
      buildId: 1,
      mode: 'all',
      updateSnapshot: 'none',
    });

    expect(lastPrepareEnvOptions?.awaitReady).toBe(false);
    expect(dispatchedProjects).toEqual(['node-app', 'dom-app']);
    expect(drainCallsAfterNodeProject).toBe(0);
    expect(poolDrainIdleCalls).toBe(1);
    expect(outcome.results).toHaveLength(2);
    expect(outcome.errors).toEqual([]);
  });

  it('awaits readyAll before onSelected and dispatch when dispatchAsReady is disabled', async () => {
    const readyAllStarted = createDeferred<void>();
    const readyAllGate = createDeferred<void>();
    const events: string[] = [];

    let readyAllCount = 0;
    envReadyAllImpl = async () => {
      const callIndex = ++readyAllCount;
      if (callIndex === 1) {
        events.push('readyAll:start');
        readyAllStarted.resolve();
        await readyAllGate.promise;
        events.push('readyAll:done');
      }
    };
    poolRunTestsImpl = async ({ project, entries, onEnqueued }) => {
      events.push(`run:${project.environmentName}`);
      onEnqueued?.();
      return {
        results: entries.map((entry) => ({
          testPath: entry.testPath,
          project: project.name,
          status: 'passed',
          results: [],
        })),
        testResults: [],
        bundleCoverage: [],
      };
    };

    const executor = makeExecutor([
      createMockProject('node-app'),
      createMockProject('dom-app'),
    ]);

    const cyclePromise = executor.runCycle({
      buildId: 1,
      mode: 'all',
      updateSnapshot: 'none',
      onSelected: async () => {
        events.push('onSelected');
        return undefined;
      },
    });

    await readyAllStarted.promise;
    expect(events).toEqual(['readyAll:start']);

    readyAllGate.resolve();
    const outcome = await cyclePromise;

    expect(events).toEqual([
      'readyAll:start',
      'readyAll:done',
      'onSelected',
      'run:node-app',
      'run:dom-app',
    ]);
    expect(outcome.results).toHaveLength(2);
  });

  it('aborts pending prebundle preparation and skips pending projects on interrupt', async () => {
    const domReadyGate = createDeferred<void>();
    const nodeFinished = createDeferred<void>();
    const dispatchedProjects: string[] = [];

    envReadyForImpl = async (environmentName) => {
      if (environmentName === 'dom-app') {
        await domReadyGate.promise;
      }
    };
    envReadyAllImpl = async () => {
      await domReadyGate.promise;
    };
    poolRunTestsImpl = async ({ project, entries, onEnqueued }) => {
      dispatchedProjects.push(project.environmentName);
      onEnqueued?.();
      if (project.environmentName === 'node-app') {
        nodeFinished.resolve();
      }
      return {
        results: entries.map((entry) => ({
          testPath: entry.testPath,
          project: project.name,
          status: 'passed',
          results: [],
        })),
        testResults: [],
        bundleCoverage: [],
      };
    };

    const executor = makeExecutor([
      createMockProject('node-app'),
      createMockProject('dom-app'),
    ]);

    const cyclePromise = executor.runCycle({
      buildId: 1,
      mode: 'all',
      updateSnapshot: 'none',
    });

    await nodeFinished.promise;
    expect(lastPrepareEnvOptions?.signal?.aborted).toBe(false);

    await executor.interrupt!();
    expect(lastPrepareEnvOptions?.signal?.aborted).toBe(true);

    // Aborted prebundle settles cleanly, letting pool close and teardown run.
    domReadyGate.resolve();
    const outcome = await cyclePromise;

    expect(dispatchedProjects).toEqual(['node-app']);
    expect(outcome.results).toHaveLength(1);
    expect(outcome.errors).toEqual([]);

    await executor.close();
    expect(envCleanupCalls).toBe(1);
  });

  it('completes a non-streaming cycle without dispatching when interrupted during pending stats and prebundle', async () => {
    const statsRequested = createDeferred<void>();
    const neverSettlingStats =
      createDeferred<ReturnType<typeof createMockStats>>();
    const readyAllStarted = createDeferred<void>();
    const dispatchedProjects: string[] = [];

    getRsbuildStatsImpl = async () => {
      statsRequested.resolve();
      return neverSettlingStats.promise;
    };
    envReadyAllImpl = async () => {
      readyAllStarted.resolve();
      const signal = lastPrepareEnvOptions?.signal;
      if (!signal || signal.aborted) return;
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
    };
    poolRunTestsImpl = async ({ project, entries, onEnqueued }) => {
      dispatchedProjects.push(project.environmentName);
      onEnqueued?.();
      return {
        results: entries.map((entry) => ({
          testPath: entry.testPath,
          project: project.name,
          status: 'passed',
          results: [],
        })),
        testResults: [],
        bundleCoverage: [],
      };
    };

    // Single project disables dispatchAsReady (non-streaming wait path).
    const executor = makeExecutor([createMockProject('jsdom-app')]);

    const cyclePromise = executor.runCycle({
      buildId: 1,
      mode: 'all',
      updateSnapshot: 'none',
    });

    await Promise.all([statsRequested.promise, readyAllStarted.promise]);
    expect(lastPrepareEnvOptions?.signal?.aborted).toBe(false);

    await executor.interrupt!();
    expect(lastPrepareEnvOptions?.signal?.aborted).toBe(true);

    const outcome = await cyclePromise;
    expect(dispatchedProjects).toEqual([]);
    expect(outcome.results).toEqual([]);
    expect(outcome.errors).toEqual([]);

    await executor.close();
    expect(poolCloseCalls).toBe(1);
    expect(closeServerCalls).toBe(1);
    expect(envCleanupCalls).toBe(1);
  });
});
