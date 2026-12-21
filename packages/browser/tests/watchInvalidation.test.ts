import {
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from '@rstest/core';
import {
  type BrowserWatchInvalidationState,
  collectBrowserWatchReachability,
  resolveAffectedBrowserTestFiles,
  type WatchModuleCompilation,
} from '../src/watchInvalidation';

type MockChunk = {
  runtime: ReadonlySet<string>;
};

type MockModule = {
  identifier: () => string;
  nameForCondition: () => string | undefined;
  resource?: string;
};

type MockEntryDependency = {
  id: string;
};

type MockConnection = {
  module: MockModule;
  originModule: MockModule;
  dependency?: { type?: string };
};

const MANIFEST_PATH = '/project/.rstest/virtual-manifest.ts';
const RUNNER_PATH = '/rstest/dist/client/runner.js';

const createModuleGraphBuilder = ({
  manifestPath = MANIFEST_PATH,
  runnerPath = RUNNER_PATH,
}: {
  manifestPath?: string;
  runnerPath?: string;
} = {}) => {
  const modules = new Set<MockModule>();
  const allChunks = new Set<MockChunk>();
  const moduleChunks = new Map<unknown, MockChunk[]>();
  const moduleHashes = new Map<unknown, Map<string, string>>();
  const outgoing = new Map<unknown, MockConnection[]>();
  const incoming = new Map<unknown, MockConnection[]>();
  const runnerEntryDeps: MockEntryDependency[] = [];
  const moduleByEntryDep = new Map<MockEntryDependency, MockModule>();
  const runnerChunk: MockChunk = { runtime: new Set(['runner']) };
  allChunks.add(runnerChunk);

  const addModule = ({
    id,
    filePath,
    resource,
    hash,
    hashesByRuntime,
    runtime = 'runner',
    chunks,
  }: {
    id?: string;
    filePath?: string;
    resource?: string;
    hash?: string;
    hashesByRuntime?: Record<string, string>;
    runtime?: string;
    chunks?: MockChunk[];
  }): MockModule => {
    const resolvedId = id ?? resource ?? filePath ?? `anon-${modules.size}`;
    const mod: MockModule = {
      identifier: () => resolvedId,
      nameForCondition: () => filePath,
      resource: resource ?? filePath,
    };
    modules.add(mod);
    const assignedChunks =
      chunks ??
      (hashesByRuntime
        ? Object.keys(hashesByRuntime).map((rt) => ({
            runtime: new Set([rt]),
          }))
        : hash !== undefined
          ? [{ runtime: new Set([runtime]) }]
          : []);
    for (const chunk of assignedChunks) {
      allChunks.add(chunk);
    }
    moduleChunks.set(mod, assignedChunks);
    if (hashesByRuntime) {
      moduleHashes.set(mod, new Map(Object.entries(hashesByRuntime)));
    } else if (hash !== undefined) {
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
    const dep: MockEntryDependency = { id: `entry-${runnerEntryDeps.length}` };
    runnerEntryDeps.push(dep);
    moduleByEntryDep.set(dep, mod);
  };

  // Wire standard runner -> virtual-manifest -> test ContextModule skeleton.
  const runnerMod = addModule({
    filePath: runnerPath,
    hash: 'h-runner',
    chunks: [runnerChunk],
  });
  const manifestMod = addModule({
    filePath: manifestPath,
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

  const build = (): WatchModuleCompilation<MockEntryDependency> => ({
    modules,
    chunks: allChunks,
    entries: new Map([['runner', { dependencies: runnerEntryDeps }]]),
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
    },
    moduleGraph: {
      getModule: (dep) => moduleByEntryDep.get(dep) ?? null,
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

const createTracker = (
  entryTestFiles: string[],
  setupFiles: string[] = [],
  {
    manifestPath = MANIFEST_PATH,
    runnerEntryPath = RUNNER_PATH,
  }: { manifestPath?: string; runnerEntryPath?: string } = {},
) => {
  const entrySet = new Set(entryTestFiles);
  const setupSet = new Set(setupFiles);
  const state: BrowserWatchInvalidationState = {};
  return <TDependency>(compilation: WatchModuleCompilation<TDependency>) =>
    resolveAffectedBrowserTestFiles({
      reachability: collectBrowserWatchReachability({
        compilations: [compilation],
        setupFiles: setupSet,
        manifestPath,
        runnerEntryPath,
        state,
      }),
      entryTestFiles: entrySet,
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

  it('tracks file and data: source.preEntry via compilation.entries while ignoring unnamed internal injections', () => {
    const testA = '/project/tests/a.test.ts';
    const testB = '/project/tests/b.test.ts';
    const setupFile = '/project/setup.ts';
    const run = createTracker([testA, testB], [setupFile]);

    const buildCompilation = ({
      preHelperHash = 'ph1',
      dataPreHash = 'dp1',
      includePreEntry = true,
      includeSetup = true,
      internalInjectionHash = 'react-refresh-1',
    }: {
      preHelperHash?: string;
      dataPreHash?: string;
      includePreEntry?: boolean;
      includeSetup?: boolean;
      internalInjectionHash?: string;
    }) => {
      const g = createModuleGraphBuilder();
      // Unnamed EntryPlugin injections (HMR client, reactRefreshEntry.js, CSP
      // nonce) are active modules in runnerChunk but NOT on `entryData.dependencies`.
      g.addModule({
        id: 'javascript/esm|/node_modules/@rspack/plugin-react-refresh/client/reactRefreshEntry.js',
        filePath:
          '/node_modules/@rspack/plugin-react-refresh/client/reactRefreshEntry.js',
        hash: internalInjectionHash,
        chunks: [g.runnerChunk],
      });

      // User-configured `data:` URI in `source.preEntry` lives on `entryData.dependencies`.
      const userDataPreEntry = g.addModule({
        id: 'javascript/esm|data:text/javascript,globalThis.__pre=1',
        filePath: 'data:text/javascript,globalThis.__pre=1',
        hash: dataPreHash,
        chunks: [g.runnerChunk],
      });
      g.addRunnerEntry(userDataPreEntry);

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

    // Churn in unnamed internal injections (e.g. React Refresh / HMR client)
    // must not trigger a rerun.
    expect(
      run(buildCompilation({ internalInjectionHash: 'react-refresh-2' })),
    ).toEqual({
      rerunAll: false,
      affectedTestFiles: [],
    });

    // Editing a user `data:` URI in `source.preEntry` triggers a full rerun.
    const dataPreEdit = run(
      buildCompilation({
        internalInjectionHash: 'react-refresh-2',
        dataPreHash: 'dp2',
      }),
    );
    expect(dataPreEdit.rerunAll).toBe(true);
    expect(dataPreEdit.reason).toBe('pre-entry');
    expect(dataPreEdit.affectedTestFiles.sort()).toEqual([testA, testB]);

    // Transitive edit under file `source.preEntry` triggers a full rerun.
    const preEdit = run(
      buildCompilation({
        internalInjectionHash: 'react-refresh-2',
        dataPreHash: 'dp2',
        preHelperHash: 'ph2',
      }),
    );
    expect(preEdit.rerunAll).toBe(true);
    expect(preEdit.reason).toBe('pre-entry');
    expect(preEdit.affectedTestFiles.sort()).toEqual([testA, testB]);

    // Setup disappearance triggers a full project rerun.
    const setupGone = run(
      buildCompilation({
        internalInjectionHash: 'react-refresh-2',
        dataPreHash: 'dp2',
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

  it('handles Windows drive casing, user webpackContext additions, and newly resolved modules', () => {
    const testA = 'C:/repo/tests/a.test.ts';
    const testCtx = 'C:/repo/tests/ctx.test.ts';
    const run = createTracker([testA, testCtx]);

    const buildCompilation = ({
      includeNewFixture = false,
      includeResolvedMissing = false,
    }: {
      includeNewFixture?: boolean;
      includeResolvedMissing?: boolean;
    }) => {
      const g = createModuleGraphBuilder();
      const modA = g.addModule({
        id: 'c:/repo/tests/a.test.ts',
        filePath: 'c:\\repo\\tests\\a.test.ts',
        hash: 'ha1',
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
      g.connect(modCtxTest, userContext, { type: 'import.meta context' });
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

    expect(run(buildCompilation({}))).toEqual({
      rerunAll: false,
      affectedTestFiles: [],
    });

    // Adding a file matched by a user's own webpackContext invalidates testCtx
    // even if the ContextModule hash itself stayed unchanged.
    expect(run(buildCompilation({ includeNewFixture: true }))).toEqual({
      rerunAll: false,
      affectedTestFiles: [testCtx],
    });

    // Attaching a brand-new module to an existing non-proxy importer invalidates testA.
    expect(
      run(
        buildCompilation({
          includeNewFixture: true,
          includeResolvedMissing: true,
        }),
      ),
    ).toEqual({
      rerunAll: false,
      affectedTestFiles: [testA],
    });
  });

  it('does not tag ?raw or ?url query imports of setup/test files as setup or test entries', () => {
    const testA = '/project/tests/a.test.ts';
    const testB = '/project/tests/b.test.ts';
    const setupFile = '/project/setup.ts';
    const run = createTracker([testA, testB], [setupFile]);

    const buildCompilation = ({
      setupHash = 'hs1',
      setupRawHash = 'hs-raw-1',
      testAUrlHash = 'ha-url-1',
    }: {
      setupHash?: string;
      setupRawHash?: string;
      testAUrlHash?: string;
    }) => {
      const g = createModuleGraphBuilder();
      const modSetup = g.addModule({ filePath: setupFile, hash: setupHash });
      const modSetupRaw = g.addModule({
        id: `asset/source|${setupFile}?raw`,
        filePath: setupFile,
        resource: `${setupFile}?raw`,
        hash: setupRawHash,
      });
      const modTestAUrl = g.addModule({
        id: `asset/resource|${testA}?url`,
        filePath: testA,
        resource: `${testA}?url`,
        hash: testAUrlHash,
      });
      const modA = g.addModule({ filePath: testA, hash: 'ha1' });
      const modB = g.addModule({ filePath: testB, hash: 'hb1' });

      g.connect(g.manifestMod, modSetup);
      g.connect(g.testContextMod, modA);
      g.connect(g.testContextMod, modB);
      g.connect(modB, modSetupRaw);
      g.connect(modB, modTestAUrl);
      return g.build();
    };

    expect(run(buildCompilation({}))).toEqual({
      rerunAll: false,
      affectedTestFiles: [],
    });

    // Changing setup.ts?raw invalidates only its importer (testB), NOT rerunAll.
    expect(run(buildCompilation({ setupRawHash: 'hs-raw-2' }))).toEqual({
      rerunAll: false,
      affectedTestFiles: [testB],
    });

    // Changing a.test.ts?url invalidates only its importer (testB), NOT testA.
    expect(
      run(
        buildCompilation({
          setupRawHash: 'hs-raw-2',
          testAUrlHash: 'ha-url-2',
        }),
      ),
    ).toEqual({
      rerunAll: false,
      affectedTestFiles: [testB],
    });

    // Changing the real setup.ts module still triggers rerunAll.
    const setupEdit = run(
      buildCompilation({
        setupRawHash: 'hs-raw-2',
        testAUrlHash: 'ha-url-2',
        setupHash: 'hs2',
      }),
    );
    expect(setupEdit.rerunAll).toBe(true);
    expect(setupEdit.reason).toBe('setup');
  });

  it('detects multi-runtime hash swaps, 3-runtime migrations, and stays clean across 1-to-2 runtime transitions', () => {
    const testA = '/project/tests/a.test.ts';
    const testB = '/project/tests/b.test.ts';
    const run = createTracker([testA, testB]);

    const buildCompilation = ({
      sharedHashes,
      includeWorkerChunk,
    }: {
      sharedHashes: Record<string, string>;
      includeWorkerChunk?: boolean;
    }) => {
      const g = createModuleGraphBuilder();
      const modA = g.addModule({ filePath: testA, hash: 'ha1' });
      const modB = g.addModule({ filePath: testB, hash: 'hb1' });
      const modShared = g.addModule({
        filePath: '/project/src/shared.ts',
        hashesByRuntime: sharedHashes,
      });
      if (includeWorkerChunk) {
        g.addModule({
          filePath: '/project/src/workerOnly.ts',
          hash: 'hw1',
          runtime: 'worker',
        });
      }
      g.connect(g.testContextMod, modA);
      g.connect(g.testContextMod, modB);
      g.connect(modA, modShared);
      return g.build();
    };

    // Baseline: single runtime ('runner').
    expect(run(buildCompilation({ sharedHashes: { runner: 'h1' } }))).toEqual({
      rerunAll: false,
      affectedTestFiles: [],
    });

    // Adding a second runtime ('worker') to the compilation must not spuriously
    // invalidate modShared whose 'runner' hash stayed unchanged.
    expect(
      run(
        buildCompilation({
          sharedHashes: { runner: 'h1' },
          includeWorkerChunk: true,
        }),
      ),
    ).toEqual({
      rerunAll: false,
      affectedTestFiles: [],
    });

    // Now place modShared in two runtimes: runner=h1, worker=h2.
    expect(
      run(buildCompilation({ sharedHashes: { runner: 'h1', worker: 'h2' } })),
    ).toEqual({
      rerunAll: false,
      affectedTestFiles: [testA],
    });

    // Swapping hashes across runtimes (runner=h2, worker=h1) has the same hash
    // set {h1, h2} but different runtime assignments and must still invalidate.
    expect(
      run(buildCompilation({ sharedHashes: { runner: 'h2', worker: 'h1' } })),
    ).toEqual({
      rerunAll: false,
      affectedTestFiles: [testA],
    });

    // 3-runtime migration: (r1=h1, r2=h1, r3=h2) -> (r1=h1, r2=h2, r3=h2) keeps
    // the same unique hash set {h1, h2} and must still invalidate.
    expect(
      run(
        buildCompilation({
          sharedHashes: { r1: 'h1', r2: 'h1', r3: 'h2' },
        }),
      ),
    ).toEqual({
      rerunAll: false,
      affectedTestFiles: [testA],
    });
    expect(
      run(
        buildCompilation({
          sharedHashes: { r1: 'h1', r2: 'h2', r3: 'h2' },
        }),
      ),
    ).toEqual({
      rerunAll: false,
      affectedTestFiles: [testA],
    });
  });

  it('matches symlinked test, setup, manifest, and runner paths against realpath module paths', () => {
    const tempBase = mkdtempSync(join(tmpdir(), 'rstest-watch-symlink-'));
    try {
      const linkDir = join(tempBase, 'link');
      const realResolved = mkdtempSync(join(tempBase, 'real-root-'));
      const realTestA = join(realResolved, 'a.test.ts');
      const realTestB = join(realResolved, 'b.test.ts');
      const realSetup = join(realResolved, 'setup.ts');
      const realManifest = join(realResolved, 'virtual-manifest.ts');
      const realRunner = join(realResolved, 'runner.js');
      for (const file of [
        realTestA,
        realTestB,
        realSetup,
        realManifest,
        realRunner,
      ]) {
        writeFileSync(file, '');
      }
      symlinkSync(realResolved, linkDir, 'dir');

      const logicalTestA = join(linkDir, 'a.test.ts');
      const logicalTestB = join(linkDir, 'b.test.ts');
      const logicalSetup = join(linkDir, 'setup.ts');
      const logicalManifest = join(linkDir, 'virtual-manifest.ts');
      const logicalRunner = join(linkDir, 'runner.js');

      const canonicalTestA = realpathSync(realTestA);
      const canonicalTestB = realpathSync(realTestB);
      const canonicalSetup = realpathSync(realSetup);
      const canonicalManifest = realpathSync(realManifest);
      const canonicalRunner = realpathSync(realRunner);

      // Tracker receives logical symlink paths while Rspack reports canonical paths.
      const run = createTracker([logicalTestA, logicalTestB], [logicalSetup], {
        manifestPath: logicalManifest,
        runnerEntryPath: logicalRunner,
      });

      const buildCompilation = ({
        helperHash = 'hh1',
        setupHash = 'hs1',
      }: {
        helperHash?: string;
        setupHash?: string;
      }) => {
        const g = createModuleGraphBuilder({
          manifestPath: canonicalManifest,
          runnerPath: canonicalRunner,
        });
        const modSetup = g.addModule({
          filePath: canonicalSetup,
          hash: setupHash,
        });
        const modA = g.addModule({ filePath: canonicalTestA, hash: 'ha1' });
        const modB = g.addModule({ filePath: canonicalTestB, hash: 'hb1' });
        const modHelper = g.addModule({
          filePath: join(realResolved, 'helper.ts'),
          hash: helperHash,
        });

        g.connect(g.manifestMod, modSetup);
        g.connect(g.testContextMod, modA);
        g.connect(g.testContextMod, modB);
        g.connect(modA, modHelper);
        return g.build();
      };

      expect(run(buildCompilation({}))).toEqual({
        rerunAll: false,
        affectedTestFiles: [],
      });

      // Helper edit maps canonical module path back to the logical test path
      // without leaking through the canonical manifest boundary into testB.
      const helperEdit = run(buildCompilation({ helperHash: 'hh2' }));
      expect(helperEdit.rerunAll).toBe(false);
      expect(helperEdit.affectedTestFiles).toEqual([
        logicalTestA.replaceAll('\\', '/'),
      ]);

      // Setup edit matches canonical setup module against logical setup path.
      const setupEdit = run(
        buildCompilation({ helperHash: 'hh2', setupHash: 'hs2' }),
      );
      expect(setupEdit.rerunAll).toBe(true);
      expect(setupEdit.reason).toBe('setup');
    } finally {
      rmSync(tempBase, { recursive: true, force: true });
    }
  });

  it('deduplicates chunk runtimes and preserves null-hash active modules', () => {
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
    const modA = g.addModule({
      filePath: testA,
      hash: 'ha1',
      chunks: [runnerChunks[0]!],
    });
    g.connect(g.testContextMod, modA);
    g.connect(modA, sharedMod);
    g.connect(modA, nullHashActiveMod);

    const baseCompilation = g.build();
    let sharedHashCalls = 0;
    let sharedChunkCalls = 0;
    let nullHashChunkCalls = 0;
    const trackedCompilation: WatchModuleCompilation<MockEntryDependency> = {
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
  });

  it('decouples synchronous collectBrowserWatchReachability from pure-JS resolveAffectedBrowserTestFiles', () => {
    const testA = '/project/tests/a.test.ts';
    const testB = '/project/tests/b.test.ts';
    const state: BrowserWatchInvalidationState = {};

    const buildCompilation = (helperHash: string) => {
      const g = createModuleGraphBuilder();
      const modA = g.addModule({ filePath: testA, hash: 'ha1' });
      const modB = g.addModule({ filePath: testB, hash: 'hb1' });
      const modHelper = g.addModule({
        filePath: '/project/src/helper.ts',
        hash: helperHash,
      });
      g.connect(g.testContextMod, modA);
      g.connect(g.testContextMod, modB);
      g.connect(modA, modHelper);
      return g.build();
    };

    const baseline = collectBrowserWatchReachability({
      compilations: [buildCompilation('hh1')],
      setupFiles: new Set(),
      manifestPath: MANIFEST_PATH,
      runnerEntryPath: RUNNER_PATH,
      state,
    });
    expect(baseline.isInitialBaseline).toBe(true);
    expect(baseline.rerunAll).toBe(false);
    expect(baseline.reachedPathKeys.size).toBe(0);

    let destroyed = false;
    const rawComp = buildCompilation('hh2');
    const guardedComp: WatchModuleCompilation<MockEntryDependency> = {
      ...rawComp,
      get modules() {
        if (destroyed) throw new Error('CompilationId destroyed');
        return rawComp.modules;
      },
      chunkGraph: {
        getModuleChunks: (mod) => {
          if (destroyed) throw new Error('CompilationId destroyed');
          return rawComp.chunkGraph.getModuleChunks(mod);
        },
        getModuleHash: (mod, rt) => {
          if (destroyed) throw new Error('CompilationId destroyed');
          return rawComp.chunkGraph.getModuleHash(mod, rt);
        },
      },
      moduleGraph: {
        getModule: (dep) => {
          if (destroyed) throw new Error('CompilationId destroyed');
          return rawComp.moduleGraph.getModule(dep);
        },
        getOutgoingConnections: (mod) => {
          if (destroyed) throw new Error('CompilationId destroyed');
          return rawComp.moduleGraph.getOutgoingConnections(mod);
        },
        getIncomingConnections: (mod) => {
          if (destroyed) throw new Error('CompilationId destroyed');
          return rawComp.moduleGraph.getIncomingConnections(mod);
        },
      },
    };

    const reachability = collectBrowserWatchReachability({
      compilations: [guardedComp],
      setupFiles: new Set(),
      manifestPath: MANIFEST_PATH,
      runnerEntryPath: RUNNER_PATH,
      state,
    });
    // Simulate Rspack destroying the Rust CompilationId after sync capture.
    destroyed = true;

    expect(reachability.isInitialBaseline).toBe(false);
    expect(
      resolveAffectedBrowserTestFiles({
        reachability,
        entryTestFiles: new Set([testA, testB]),
      }),
    ).toEqual({
      rerunAll: false,
      affectedTestFiles: [testA],
    });
  });
});
