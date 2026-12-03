import { describe, expect, it } from '@rstest/core';
import {
  type BrowserWatchInvalidationState,
  getAffectedBrowserTestFiles,
  type WatchModuleCompilation,
} from '../src/watchInvalidation';

type MockChunk = {
  runtime: ReadonlySet<string>;
};

type MockModule = {
  identifier: () => string;
  nameForCondition: () => string | undefined;
  modules?: MockModule[];
};

type MockConnection = {
  module: MockModule;
  originModule: MockModule;
  dependency?: { type?: string };
};

const MANIFEST_PATH = '/project/.rstest/virtual-manifest.ts';
const RUNNER_PATH = '/rstest/dist/client/runner.js';
const LAZY_CLIENT_ID = `javascript/esm|/node_modules/@rspack/core/hot/lazy-compilation-web.js?${encodeURIComponent('/_rspack/lazy/trigger')}`;
const LAZY_CLIENT_PATH =
  '/node_modules/@rspack/core/hot/lazy-compilation-web.js';

const createModuleGraphBuilder = () => {
  const modules = new Set<MockModule>();
  const allChunks = new Set<MockChunk>();
  const moduleChunks = new Map<unknown, MockChunk[]>();
  const moduleHashes = new Map<unknown, Map<string, string>>();
  const outgoing = new Map<unknown, MockConnection[]>();
  const incoming = new Map<unknown, MockConnection[]>();
  const entryModules = new Map<unknown, MockModule[]>();
  const runnerChunk: MockChunk = { runtime: new Set(['runner']) };
  allChunks.add(runnerChunk);

  const addModule = ({
    id,
    filePath,
    hash,
    runtime = 'runner',
    chunks,
    innerModules,
  }: {
    id?: string;
    filePath?: string;
    hash?: string;
    runtime?: string;
    chunks?: MockChunk[];
    innerModules?: MockModule[];
  }): MockModule => {
    const resolvedId = id ?? filePath ?? `anon-${modules.size}`;
    const mod: MockModule = {
      identifier: () => resolvedId,
      nameForCondition: () => filePath,
      modules: innerModules,
    };
    modules.add(mod);
    const assignedChunks =
      chunks ?? (hash !== undefined ? [{ runtime: new Set([runtime]) }] : []);
    for (const chunk of assignedChunks) {
      allChunks.add(chunk);
    }
    moduleChunks.set(mod, assignedChunks);
    if (hash !== undefined) {
      const byRuntime = new Map<string, string>();
      for (const chunk of assignedChunks) {
        const key = Array.from(chunk.runtime).sort().join('|');
        byRuntime.set(key, hash);
      }
      moduleHashes.set(mod, byRuntime);
    }
    return mod;
  };

  const connect = (
    from: MockModule,
    to: MockModule,
    dependency?: { type?: string },
  ): void => {
    const conn: MockConnection = {
      originModule: from,
      module: to,
      ...(dependency ? { dependency } : {}),
    };
    const outList = outgoing.get(from) ?? [];
    outList.push(conn);
    outgoing.set(from, outList);
    const inList = incoming.get(to) ?? [];
    inList.push(conn);
    incoming.set(to, inList);
  };

  const addRunnerEntry = (mod: MockModule): void => {
    const list = entryModules.get(runnerChunk) ?? [];
    list.push(mod);
    entryModules.set(runnerChunk, list);
  };

  // Wire standard runner -> virtual-manifest -> test ContextModule skeleton.
  const runnerMod = addModule({
    filePath: RUNNER_PATH,
    hash: 'h-runner',
    chunks: [runnerChunk],
  });
  const manifestMod = addModule({
    filePath: MANIFEST_PATH,
    hash: 'h-manifest',
    chunks: [runnerChunk],
  });
  const testContextMod = addModule({
    id: '/project|lazy|test-context',
    hash: 'h-ctx',
    chunks: [runnerChunk],
  });
  addRunnerEntry(runnerMod);
  connect(runnerMod, manifestMod);
  connect(manifestMod, testContextMod, { type: 'import.meta context' });

  const build = (): WatchModuleCompilation => ({
    modules,
    chunks: allChunks,
    entrypoints: new Map([['runner', { chunks: [runnerChunk] }]]),
    chunkGraph: {
      getModuleChunks: (mod) => moduleChunks.get(mod) ?? [],
      getModuleHash: (mod, runtime) => {
        const byRuntime = moduleHashes.get(mod);
        if (!byRuntime) {
          return null;
        }
        const key =
          typeof runtime === 'string'
            ? runtime
            : runtime
              ? Array.from(runtime).sort().join('|')
              : '';
        return byRuntime.get(key) ?? null;
      },
      getChunkEntryModulesIterable: (chunk) => entryModules.get(chunk) ?? [],
    },
    moduleGraph: {
      getOutgoingConnections: (mod) => outgoing.get(mod) ?? [],
      getIncomingConnections: (mod) => incoming.get(mod) ?? [],
    },
  });

  return {
    runnerChunk,
    runnerMod,
    manifestMod,
    testContextMod,
    addModule,
    addRunnerEntry,
    connect,
    build,
  };
};

const createTracker = (entryTestFiles: string[], setupFiles: string[] = []) => {
  const entrySet = new Set(entryTestFiles);
  const setupSet = new Set(setupFiles);
  const state: BrowserWatchInvalidationState = {};
  return (compilation: WatchModuleCompilation) =>
    getAffectedBrowserTestFiles({
      compilations: [compilation],
      entryTestFiles: entrySet,
      setupFiles: setupSet,
      manifestPath: MANIFEST_PATH,
      runnerEntryPath: RUNNER_PATH,
      state,
    });
};

describe('getAffectedBrowserTestFiles (ModuleGraph reachability)', () => {
  it('traces Web Worker runtime graphs, test-importing-test, and stops at manifest boundaries', () => {
    const testA = '/project/tests/a.test.ts';
    const testB = '/project/tests/b.test.ts';
    const testWorker = '/project/tests/worker.test.ts';
    const run = createTracker([testA, testB, testWorker]);

    const buildCompilation = ({
      aHash = 'ha1',
      bHash = 'hb1',
      workerHelperHash = 'wh1',
    }: {
      aHash?: string;
      bHash?: string;
      workerHelperHash?: string;
    }) => {
      const g = createModuleGraphBuilder();
      const modA = g.addModule({ filePath: testA, hash: aHash });
      const modB = g.addModule({ filePath: testB, hash: bHash });
      const modWorkerTest = g.addModule({
        filePath: testWorker,
        hash: 'hwt1',
      });
      const modWorkerEntry = g.addModule({
        filePath: '/project/src/worker.ts',
        hash: 'hw1',
        runtime: 'worker-runtime-id',
      });
      const modWorkerHelper = g.addModule({
        filePath: '/project/src/workerHelper.ts',
        hash: workerHelperHash,
        runtime: 'worker-runtime-id',
      });

      g.connect(g.testContextMod, modA);
      g.connect(g.testContextMod, modB);
      g.connect(g.testContextMod, modWorkerTest);
      // b.test.ts imports a.test.ts; worker.test.ts spawns worker -> workerHelper.
      g.connect(modB, modA);
      g.connect(modWorkerTest, modWorkerEntry);
      g.connect(modWorkerEntry, modWorkerHelper);
      return g.build();
    };

    expect(run(buildCompilation({}))).toEqual({
      rerunAll: false,
      affectedTestFiles: [],
    });

    // Editing a helper inside a separate Web Worker runtime only invalidates worker.test.ts.
    expect(run(buildCompilation({ workerHelperHash: 'wh2' }))).toEqual({
      rerunAll: false,
      affectedTestFiles: [testWorker],
    });

    // Editing b.test.ts only invalidates b.test.ts (does not leak via manifest/context to a).
    expect(
      run(buildCompilation({ workerHelperHash: 'wh2', bHash: 'hb2' })),
    ).toEqual({
      rerunAll: false,
      affectedTestFiles: [testB],
    });

    // Editing a.test.ts invalidates both a.test.ts and its importer b.test.ts.
    const outcome = run(
      buildCompilation({ workerHelperHash: 'wh2', bHash: 'hb2', aHash: 'ha2' }),
    );
    expect(outcome.rerunAll).toBe(false);
    expect(outcome.affectedTestFiles.sort()).toEqual([testA, testB]);
  });

  it('reruns all project tests when a source.preEntry dependency or setup entry changes or disappears', () => {
    const testA = '/project/tests/a.test.ts';
    const testB = '/project/tests/b.test.ts';
    const setupFile = '/project/setup.ts';
    const run = createTracker([testA, testB], [setupFile]);

    const buildCompilation = ({
      preHelperHash = 'ph1',
      includePreEntry = true,
      includeSetup = true,
      hmrDataHash = 'hmr1',
    }: {
      preHelperHash?: string;
      includePreEntry?: boolean;
      includeSetup?: boolean;
      hmrDataHash?: string;
    }) => {
      const g = createModuleGraphBuilder();
      // Rsbuild data-URI HMR client entry must not be misclassified as user preEntry.
      const hmrClient = g.addModule({
        id: 'javascript/esm|data:text/javascript,import%20hmr',
        filePath: 'data:text/javascript,import%20hmr',
        hash: hmrDataHash,
        chunks: [g.runnerChunk],
      });
      g.addRunnerEntry(hmrClient);

      if (includePreEntry) {
        const preEntry = g.addModule({
          filePath: '/project/src/preEntry.ts',
          hash: 'pe1',
          chunks: [g.runnerChunk],
        });
        const preHelper = g.addModule({
          filePath: '/project/src/preHelper.ts',
          hash: preHelperHash,
          chunks: [g.runnerChunk],
        });
        g.addRunnerEntry(preEntry);
        g.connect(preEntry, preHelper);
      }

      if (includeSetup) {
        const modSetup = g.addModule({ filePath: setupFile, hash: 'hs1' });
        g.connect(g.manifestMod, modSetup);
      }

      const modA = g.addModule({ filePath: testA, hash: 'ha1' });
      const modB = g.addModule({ filePath: testB, hash: 'hb1' });
      g.connect(g.testContextMod, modA);
      g.connect(g.testContextMod, modB);
      return g.build();
    };

    expect(run(buildCompilation({}))).toEqual({
      rerunAll: false,
      affectedTestFiles: [],
    });

    // Churn in Rsbuild's internal data-URI HMR client must not trigger a rerun.
    expect(run(buildCompilation({ hmrDataHash: 'hmr2' }))).toEqual({
      rerunAll: false,
      affectedTestFiles: [],
    });

    // Transitive edit under source.preEntry triggers a full project rerun.
    const preEdit = run(
      buildCompilation({ hmrDataHash: 'hmr2', preHelperHash: 'ph2' }),
    );
    expect(preEdit.rerunAll).toBe(true);
    expect(preEdit.reason).toBe('pre-entry');
    expect(preEdit.affectedTestFiles.sort()).toEqual([testA, testB]);

    // Setup disappearance triggers a full project rerun.
    const setupGone = run(
      buildCompilation({
        hmrDataHash: 'hmr2',
        preHelperHash: 'ph2',
        includeSetup: false,
      }),
    );
    expect(setupGone.rerunAll).toBe(true);
    expect(setupGone.reason).toBe('setup');
  });

  it('avoids spurious reruns on mid-session lazyCompilation activation while tracking subsequent edits', () => {
    const testA = '/project/tests/a.test.ts';
    const testB = '/project/tests/b.test.ts';
    const run = createTracker([testA, testB]);

    const buildCompilation = ({
      dyn2Activated,
      dyn2ProxyHash = 'p2-idle',
      dyn2HelperHash = 'dh1',
      sharedHash = 'sh1',
    }: {
      dyn2Activated: boolean;
      dyn2ProxyHash?: string;
      dyn2HelperHash?: string;
      sharedHash?: string;
    }) => {
      const g = createModuleGraphBuilder();
      const modA = g.addModule({ filePath: testA, hash: 'ha1' });
      const modB = g.addModule({ filePath: testB, hash: 'hb1' });
      const proxy1 = g.addModule({
        id: 'lazy-compilation-proxy|/project/src/dyn1.ts',
        hash: 'p1-active',
      });
      const proxy2 = g.addModule({
        id: 'lazy-compilation-proxy|/project/src/dyn2.ts',
        hash: dyn2ProxyHash,
      });
      const dyn1 = g.addModule({
        filePath: '/project/src/dyn1.ts',
        hash: 'd1',
      });
      const shared = g.addModule({
        filePath: '/project/src/shared.ts',
        hash: sharedHash,
      });

      g.connect(g.testContextMod, modA);
      g.connect(g.testContextMod, modB);
      g.connect(modA, proxy1);
      g.connect(proxy1, dyn1);
      g.connect(dyn1, shared);
      g.connect(modB, proxy2);

      if (dyn2Activated) {
        const dyn2 = g.addModule({
          filePath: '/project/src/dyn2.ts',
          hash: 'd2',
        });
        const dyn2Helper = g.addModule({
          filePath: '/project/src/dyn2Helper.ts',
          hash: dyn2HelperHash,
        });
        g.connect(proxy2, dyn2);
        g.connect(dyn2, shared);
        g.connect(dyn2, dyn2Helper);
      }

      return g.build();
    };

    // Baseline: dyn1 is active, dyn2 is still behind an idle lazy proxy.
    expect(run(buildCompilation({ dyn2Activated: false }))).toEqual({
      rerunAll: false,
      affectedTestFiles: [],
    });

    // Mid-session activation of dyn2 (which shares src/shared.ts with dyn1 and
    // introduces a private dyn2Helper) must not spuriously rerun either test.
    expect(
      run(
        buildCompilation({
          dyn2Activated: true,
          dyn2ProxyHash: 'p2-active',
        }),
      ),
    ).toEqual({
      rerunAll: false,
      affectedTestFiles: [],
    });

    // Subsequent edit to dyn2Helper traverses through the lazy proxy to testB only.
    expect(
      run(
        buildCompilation({
          dyn2Activated: true,
          dyn2ProxyHash: 'p2-active',
          dyn2HelperHash: 'dh2',
        }),
      ),
    ).toEqual({
      rerunAll: false,
      affectedTestFiles: [testB],
    });

    // Subsequent edit to shared.ts invalidates both testA and testB.
    const sharedEdit = run(
      buildCompilation({
        dyn2Activated: true,
        dyn2ProxyHash: 'p2-active',
        dyn2HelperHash: 'dh2',
        sharedHash: 'sh2',
      }),
    );
    expect(sharedEdit.rerunAll).toBe(false);
    expect(sharedEdit.affectedTestFiles.sort()).toEqual([testA, testB]);
  });

  it('handles ConcatenatedModule splits, Windows drive casing, user webpackContext, and newly resolved modules', () => {
    const testA = 'C:/repo/tests/a.test.ts';
    const testCtx = 'C:/repo/tests/ctx.test.ts';
    const run = createTracker([testA, testCtx]);

    const buildCompilation = ({
      concatenated,
      includeNewFixture = false,
      includeResolvedMissing = false,
    }: {
      concatenated: boolean;
      includeNewFixture?: boolean;
      includeResolvedMissing?: boolean;
    }) => {
      const g = createModuleGraphBuilder();

      const modA = concatenated
        ? g.addModule({
            id: 'c:/repo/tests/a.test.ts|40517808f94ed7d4',
            filePath: 'c:/repo/tests/a.test.ts',
            hash: 'hc1',
            innerModules: [
              // Absorbed inner modules have no emitted chunk of their own.
              g.addModule({
                id: 'c:/repo/tests/a.test.ts',
                filePath: 'c:\\repo\\tests\\a.test.ts',
                chunks: [],
              }),
              g.addModule({
                id: 'c:/repo/src/helper.ts',
                filePath: 'c:/repo/src/helper.ts',
                chunks: [],
              }),
            ],
          })
        : g.addModule({
            id: 'c:/repo/tests/a.test.ts',
            filePath: 'c:\\repo\\tests\\a.test.ts',
            hash: 'ha-plain',
          });

      const modCtxTest = g.addModule({
        filePath: 'c:/repo/tests/ctx.test.ts',
        hash: 'hct1',
      });
      // User-authored import.meta.webpackContext (not owned by virtual-manifest).
      const userContext = g.addModule({
        id: 'c:/repo/fixtures|sync|/\\.json$/',
        hash: 'huc1',
      });
      const existingFixture = g.addModule({
        filePath: 'c:/repo/fixtures/one.json',
        hash: 'hf1',
      });

      g.connect(g.testContextMod, modA);
      g.connect(g.testContextMod, modCtxTest);
      g.connect(modCtxTest, userContext);
      g.connect(userContext, existingFixture);

      if (includeNewFixture) {
        const addedFixture = g.addModule({
          filePath: 'c:/repo/fixtures/two.json',
          hash: 'hf2',
        });
        g.connect(userContext, addedFixture);
      }

      if (includeResolvedMissing) {
        const resolvedMissing = g.addModule({
          filePath: 'c:/repo/src/created.ts',
          hash: 'hash-new',
        });
        g.connect(modA, resolvedMissing);
      }

      return g.build();
    };

    expect(run(buildCompilation({ concatenated: true }))).toEqual({
      rerunAll: false,
      affectedTestFiles: [],
    });

    // Adding a file matched by a user's own webpackContext invalidates testCtx
    // even if the ContextModule hash itself stayed unchanged.
    expect(
      run(buildCompilation({ concatenated: true, includeNewFixture: true })),
    ).toEqual({
      rerunAll: false,
      affectedTestFiles: [testCtx],
    });

    // De-concatenating testA (wrapper identity changes) conservatively invalidates testA.
    expect(
      run(buildCompilation({ concatenated: false, includeNewFixture: true })),
    ).toEqual({
      rerunAll: false,
      affectedTestFiles: [testA],
    });

    // Attaching a brand-new module to an existing non-proxy importer invalidates testA.
    expect(
      run(
        buildCompilation({
          concatenated: false,
          includeNewFixture: true,
          includeResolvedMissing: true,
        }),
      ),
    ).toEqual({
      rerunAll: false,
      affectedTestFiles: [testA],
    });
  });

  it('tracks ConcatenatedModule identity changes and de-concatenation behind an active lazy-compilation-proxy', () => {
    const testA = '/project/tests/a.test.ts';
    const testB = '/project/tests/b.test.ts';
    const run = createTracker([testA, testB]);

    const buildCompilation = ({
      mode,
    }: {
      mode: 'inactive' | 'concat-v1' | 'concat-v2' | 'split';
    }) => {
      const g = createModuleGraphBuilder();
      const modA = g.addModule({ filePath: testA, hash: 'ha1' });
      const modB = g.addModule({ filePath: testB, hash: 'hb1' });
      const lazyClient = g.addModule({
        id: LAZY_CLIENT_ID,
        filePath: LAZY_CLIENT_PATH,
        hash: 'h-lazy-client',
      });
      const proxyB = g.addModule({
        id: 'lazy-compilation-proxy|/project/src/dynTarget.ts',
        hash: mode === 'inactive' ? 'p-idle' : 'p-active',
      });

      g.connect(g.testContextMod, modA);
      g.connect(g.testContextMod, modB);
      g.connect(modB, proxyB, { type: 'import()' });
      g.connect(proxyB, lazyClient, { type: 'cjs require' });

      if (mode === 'concat-v1' || mode === 'concat-v2') {
        const innerTarget = g.addModule({
          id: '/project/src/dynTarget.ts',
          filePath: '/project/src/dynTarget.ts',
          chunks: [],
        });
        const innerHelper = g.addModule({
          id: '/project/src/dynHelper.ts',
          filePath: '/project/src/dynHelper.ts',
          chunks: [],
        });
        const concatTarget = g.addModule({
          id:
            mode === 'concat-v1'
              ? '/project/src/dynTarget.ts|40517808f94ed7d4'
              : '/project/src/dynTarget.ts|91c8f201aa3477e0',
          filePath: '/project/src/dynTarget.ts',
          hash: mode === 'concat-v1' ? 'hc1' : 'hc2',
          innerModules: [innerTarget, innerHelper],
        });
        g.connect(proxyB, concatTarget, { type: 'lazy import()' });
      } else if (mode === 'split') {
        const standaloneTarget = g.addModule({
          id: '/project/src/dynTarget.ts',
          filePath: '/project/src/dynTarget.ts',
          hash: 'hdt1',
        });
        const standaloneHelper = g.addModule({
          id: '/project/src/dynHelper.ts',
          filePath: '/project/src/dynHelper.ts',
          hash: 'hdh1',
        });
        g.connect(proxyB, standaloneTarget, { type: 'lazy import()' });
        g.connect(standaloneTarget, standaloneHelper, { type: 'esm import' });
      }

      return g.build();
    };

    // Baseline: proxyB is inactive (only connected to lazy-compilation-web.js).
    expect(run(buildCompilation({ mode: 'inactive' }))).toEqual({
      rerunAll: false,
      affectedTestFiles: [],
    });

    // First lazy activation behind the previously inactive proxy seeds the
    // baseline without spuriously rerunning testB or sibling testA.
    expect(run(buildCompilation({ mode: 'concat-v1' }))).toEqual({
      rerunAll: false,
      affectedTestFiles: [],
    });

    // Structural edit changing the ConcatenatedModule `<root>|<hash>` behind
    // the now-active lazy proxy must invalidate testB only.
    expect(run(buildCompilation({ mode: 'concat-v2' }))).toEqual({
      rerunAll: false,
      affectedTestFiles: [testB],
    });

    // De-concatenation behind the active lazy proxy (splitting back into
    // standalone dynTarget + dynHelper) must also invalidate testB only.
    expect(run(buildCompilation({ mode: 'split' }))).toEqual({
      rerunAll: false,
      affectedTestFiles: [testB],
    });
  });

  it('deduplicates chunk runtimes and traverses ConcatenatedModule.modules once per compile', () => {
    const testA = '/project/tests/a.test.ts';
    const run = createTracker([testA]);

    const runtimeSet = new Set(['runner']);
    const workerRuntimeSet = new Set(['worker']);
    let runtimeGetterCalls = 0;
    const makeTrackedChunk = (rt: ReadonlySet<string>): MockChunk => ({
      get runtime() {
        runtimeGetterCalls++;
        return rt;
      },
    });

    const runnerChunks = Array.from({ length: 25 }, () =>
      makeTrackedChunk(runtimeSet),
    );
    const workerChunks = Array.from({ length: 3 }, () =>
      makeTrackedChunk(workerRuntimeSet),
    );

    const g = createModuleGraphBuilder();
    const sharedMod = g.addModule({
      filePath: '/project/src/shared.ts',
      hash: 'h-shared',
      chunks: [...runnerChunks, ...workerChunks],
    });
    const nullHashActiveMod = g.addModule({
      id: 'synthetic-no-hash-module',
      chunks: [runnerChunks[0]!],
    });
    let concatModulesGetterCalls = 0;
    const innerMod = g.addModule({
      filePath: '/project/src/inner.ts',
      chunks: [],
    });
    const concatMod = g.addModule({
      id: `${testA}|1122334455667788`,
      filePath: testA,
      hash: 'h-concat',
      chunks: [runnerChunks[0]!],
    });
    Object.defineProperty(concatMod, 'modules', {
      get() {
        concatModulesGetterCalls++;
        return [innerMod];
      },
    });
    g.connect(g.testContextMod, concatMod);
    g.connect(concatMod, sharedMod);
    g.connect(concatMod, nullHashActiveMod);

    const baseCompilation = g.build();
    let sharedHashCalls = 0;
    let sharedChunkCalls = 0;
    let nullHashChunkCalls = 0;
    const trackedCompilation: WatchModuleCompilation = {
      ...baseCompilation,
      chunkGraph: {
        ...baseCompilation.chunkGraph,
        getModuleHash: (mod, runtime) => {
          if (mod === sharedMod) {
            sharedHashCalls++;
          }
          return baseCompilation.chunkGraph.getModuleHash(mod, runtime);
        },
        getModuleChunks: (mod) => {
          if (mod === sharedMod) {
            sharedChunkCalls++;
          } else if (mod === nullHashActiveMod) {
            nullHashChunkCalls++;
          }
          return baseCompilation.chunkGraph.getModuleChunks(mod);
        },
      },
    };

    // Reset setup reads performed by the mock builder before measuring the diff.
    runtimeGetterCalls = 0;

    expect(run(trackedCompilation)).toEqual({
      rerunAll: false,
      affectedTestFiles: [],
    });

    // 25 runner chunks + 3 worker chunks = 28 tracked chunks, each read once.
    expect(runtimeGetterCalls).toBe(28);
    // Only 2 distinct runtimes ('runner', 'worker'), never 28 per-chunk calls.
    expect(sharedHashCalls).toBe(2);
    // Active module with non-null hashes never marshals its 28-chunk list.
    expect(sharedChunkCalls).toBe(0);
    // Active module whose hash is null falls back to getModuleChunks to stay active.
    expect(nullHashChunkCalls).toBe(1);
    // ConcatenatedModule.modules is read once (fused path + inner-owner pass).
    expect(concatModulesGetterCalls).toBe(1);
  });

  it('does not sweep ExternalModule into manifestBoundaryMods when runner and virtual-manifest concatenate', () => {
    const testA = '/project/tests/a.test.ts';
    const testB = '/project/tests/b.test.ts';
    const run = createTracker([testA, testB]);

    const buildCompilation = ({
      externalHash = 'h-ext-1',
      externalNoDepHash = 'h-ext-no-dep-1',
      testAHash = 'ha1',
    }: {
      externalHash?: string;
      externalNoDepHash?: string;
      testAHash?: string;
    }) => {
      const g = createModuleGraphBuilder();
      const innerManifest = g.addModule({
        id: MANIFEST_PATH,
        filePath: MANIFEST_PATH,
        chunks: [],
      });
      const innerRunner = g.addModule({
        id: RUNNER_PATH,
        filePath: RUNNER_PATH,
        chunks: [],
      });
      // Simulate runner + virtual-manifest concatenated into one wrapper that
      // references both the test ContextModule and ExternalModules (with and
      // without `dependency.type` metadata).
      const concatRunnerManifest = g.addModule({
        id: `${RUNNER_PATH}|abcdef0123456789`,
        filePath: RUNNER_PATH,
        hash: 'h-concat-runner',
        chunks: [g.runnerChunk],
        innerModules: [innerRunner, innerManifest],
      });
      const externalMod = g.addModule({
        id: 'external var "globalThis[\\"@rstest/core\\"]"',
        hash: externalHash,
        chunks: [g.runnerChunk],
      });
      const externalModNoDep = g.addModule({
        id: 'external var "globalThis[\\"other\\"]"',
        hash: externalNoDepHash,
        chunks: [g.runnerChunk],
      });
      const modA = g.addModule({ filePath: testA, hash: testAHash });
      const modB = g.addModule({ filePath: testB, hash: 'hb1' });

      g.connect(concatRunnerManifest, g.testContextMod, {
        type: 'import.meta context',
      });
      g.connect(concatRunnerManifest, externalMod, { type: 'esm import' });
      g.connect(concatRunnerManifest, externalModNoDep);
      g.connect(g.testContextMod, modA);
      g.connect(g.testContextMod, modB);
      g.connect(modA, externalMod, { type: 'esm import' });
      g.connect(modB, externalModNoDep);

      return g.build();
    };

    expect(run(buildCompilation({}))).toEqual({
      rerunAll: false,
      affectedTestFiles: [],
    });

    // Editing testA still stops at testContextMod (does not leak to testB).
    expect(run(buildCompilation({ testAHash: 'ha2' }))).toEqual({
      rerunAll: false,
      affectedTestFiles: [testA],
    });

    // ExternalModule with `esm import` dependency was NOT swept into
    // manifestBoundaryMods, so changing it still invalidates testA only.
    expect(
      run(buildCompilation({ testAHash: 'ha2', externalHash: 'h-ext-2' })),
    ).toEqual({
      rerunAll: false,
      affectedTestFiles: [testA],
    });

    // ExternalModule without dependency metadata was ALSO not swept into
    // manifestBoundaryMods, so changing it still invalidates testB only.
    expect(
      run(
        buildCompilation({
          testAHash: 'ha2',
          externalHash: 'h-ext-2',
          externalNoDepHash: 'h-ext-no-dep-2',
        }),
      ),
    ).toEqual({
      rerunAll: false,
      affectedTestFiles: [testB],
    });
  });
});
