import { describe, expect, it } from '@rstest/core';
import type {
  InternalProjectContext,
  WatchInvalidationState,
} from '@rstest/core/internal/browser';
import {
  createBrowserContextExcludeRegExp,
  getAffectedTestFiles,
  shouldEnableBrowserHmr,
  toContextKey,
  type WatchCompilation,
} from '../src/browserRsbuild';

const makeProject = (
  headless: boolean,
  instances: { browserName: 'chromium' | 'webkit'; headless?: boolean }[],
) =>
  ({
    name: 'p',
    normalizedConfig: {
      browser: {
        enabled: true,
        provider: 'playwright',
        headless,
        screenshotFailures: true,
        providerOptions: {},
        instances,
      },
    },
  }) as unknown as InternalProjectContext;

describe('shouldEnableBrowserHmr', () => {
  it('stays off when every instance is headless even if the project default is headed', () => {
    const project = makeProject(false, [
      { browserName: 'chromium', headless: true },
      { browserName: 'webkit', headless: true },
    ]);
    expect(shouldEnableBrowserHmr(true, project)).toBe(false);
  });

  it('turns on in watch when every instance is headed', () => {
    expect(
      shouldEnableBrowserHmr(
        true,
        makeProject(true, [{ browserName: 'chromium', headless: false }]),
      ),
    ).toBe(true);
    expect(
      shouldEnableBrowserHmr(
        true,
        makeProject(false, [{ browserName: 'chromium' }]),
      ),
    ).toBe(true);
  });

  it('stays off in watch when a project mixes headed and headless instances', () => {
    const project = makeProject(true, [
      { browserName: 'chromium', headless: false },
      { browserName: 'webkit', headless: true },
    ]);
    expect(shouldEnableBrowserHmr(true, project)).toBe(false);
  });

  it('stays off outside watch mode', () => {
    expect(
      shouldEnableBrowserHmr(
        false,
        makeProject(false, [{ browserName: 'chromium' }]),
      ),
    ).toBe(false);
  });
});

describe('browser config resolution', () => {
  it('should derive the non-watch import-map key like the runtime toContextKey', () => {
    // Keys must match the browser runtime's `toContextKey` so `loadTest(key)`
    // resolves against the manifest import map.
    expect(toContextKey('/project/tests/a.test.ts', '/project')).toBe(
      './tests/a.test.ts',
    );
    // Paths outside the project root keep their absolute form so the runtime
    // `toAbsolutePath` round-trips them instead of re-rooting under projectRoot.
    expect(toContextKey('/elsewhere/x.test.ts', '/project')).toBe(
      '/elsewhere/x.test.ts',
    );
    // A sibling that only shares a string prefix with the root is not stripped
    // at a non-boundary (would otherwise mangle to `./-extra/a.test.ts`); it is
    // outside the root, so it is also kept absolute.
    expect(toContextKey('/repo/pkg-extra/a.test.ts', '/repo/pkg')).toBe(
      '/repo/pkg-extra/a.test.ts',
    );
  });

  it('should keep leading dots in browser context exclude patterns', () => {
    const exclude = createBrowserContextExcludeRegExp(
      [
        '**/node_modules/**',
        '**/dist/**',
        '**/.{idea,git,cache,output,temp}/**',
      ],
      '/repo/git/project',
    );

    expect(exclude?.test('/repo/git/project/tests/example.test.ts')).toBe(
      false,
    );
    expect(exclude?.test('/repo/git/project-other/.git/config')).toBe(false);
    expect(exclude?.test('/repo/git/project/.git/config')).toBe(true);
    expect(exclude?.test('/repo/git/project/.cache/output.js')).toBe(true);
    expect(exclude?.test('/repo/git/project/cache/output.js')).toBe(false);
    expect(exclude?.test('/repo/git/project/node_modules/pkg/index.js')).toBe(
      true,
    );
    expect(exclude?.test('tests/example.test.ts')).toBe(false);
    expect(exclude?.test('.git/config')).toBe(true);
    expect(exclude?.test('./.git/config')).toBe(true);
    expect(exclude?.test('./node_modules/pkg/index.js')).toBe(true);
  });

  it('should apply absolute browser context exclude patterns from project root', () => {
    const exclude = createBrowserContextExcludeRegExp(
      ['**/.{idea,git,cache,output,temp}/**'],
      '/tmp/.cache/app',
    );

    expect(exclude?.test('/tmp/.cache/app/tests/example.test.ts')).toBe(false);
    expect(exclude?.test('/tmp/.cache/app/.cache/output.js')).toBe(true);
    expect(exclude?.test('tests/example.test.ts')).toBe(false);
    expect(exclude?.test('.cache/output.js')).toBe(true);
    expect(exclude?.test('./.cache/output.js')).toBe(true);
  });

  it('should match dot-prefixed browser context exclude patterns', () => {
    const exclude = createBrowserContextExcludeRegExp(
      ['./fixtures/**'],
      '/repo/project',
    );

    expect(exclude?.test('./fixtures/example.test.ts')).toBe(true);
    expect(exclude?.test('.\\fixtures\\example.test.ts')).toBe(true);
    expect(exclude?.test('/repo/project/fixtures/example.test.ts')).toBe(true);
    expect(exclude?.test('/repo/project/src/fixtures/example.test.ts')).toBe(
      false,
    );
    expect(exclude?.test('fixtures/example.test.ts')).toBe(false);
    expect(exclude?.test('./src/fixtures/example.test.ts')).toBe(false);
  });

  it('should match non-globstar relative browser context exclude patterns with ./ prefixes', () => {
    const exclude = createBrowserContextExcludeRegExp(
      ['dist/**'],
      '/repo/project',
    );

    expect(exclude?.test('dist/example.test.ts')).toBe(true);
    expect(exclude?.test('./dist/example.test.ts')).toBe(true);
    expect(exclude?.test('/repo/project/dist/example.test.ts')).toBe(true);
    expect(exclude?.test('/repo/project/src/dist/example.test.ts')).toBe(false);
  });

  it('should match dot-prefixed browser context exclude patterns on Windows absolute paths', () => {
    const exclude = createBrowserContextExcludeRegExp(
      ['./fixtures/**'],
      'C:\\repo\\project',
    );

    expect(exclude?.test('C:\\repo\\project\\fixtures\\example.test.ts')).toBe(
      true,
    );
    expect(
      exclude?.test('C:\\repo\\project\\src\\fixtures\\example.test.ts'),
    ).toBe(false);
    expect(exclude?.test('.\\fixtures\\example.test.ts')).toBe(true);
  });

  it('should not prefix POSIX absolute browser context exclude patterns twice', () => {
    const exclude = createBrowserContextExcludeRegExp(
      ['/repo/project/fixtures/**'],
      '/repo/project',
    );

    expect(exclude?.test('/repo/project/fixtures/example.test.ts')).toBe(true);
    expect(exclude?.test('/repo/project/src/fixtures/example.test.ts')).toBe(
      false,
    );
    expect(
      exclude?.test('/repo/project/repo/project/fixtures/example.test.ts'),
    ).toBe(false);
    expect(exclude?.test('./fixtures/example.test.ts')).toBe(false);
  });

  it('should not prefix Windows absolute browser context exclude patterns twice', () => {
    const exclude = createBrowserContextExcludeRegExp(
      ['C:\\repo\\project\\fixtures\\**'],
      'C:\\repo\\project',
    );

    expect(exclude?.test('C:\\repo\\project\\fixtures\\example.test.ts')).toBe(
      true,
    );
    expect(
      exclude?.test('C:\\repo\\project\\src\\fixtures\\example.test.ts'),
    ).toBe(false);
    expect(
      exclude?.test(
        'C:\\repo\\project\\C:\\repo\\project\\fixtures\\example.test.ts',
      ),
    ).toBe(false);
    expect(exclude?.test('.\\fixtures\\example.test.ts')).toBe(false);
  });

  it('should scope Windows absolute browser context exclude patterns to project root', () => {
    const exclude = createBrowserContextExcludeRegExp(
      ['**/dist/**'],
      'C:\\repo\\dist\\project',
    );

    expect(
      exclude?.test('C:\\repo\\dist\\project\\tests\\example.test.ts'),
    ).toBe(false);
    expect(exclude?.test('C:\\repo\\dist\\project\\dist\\output.js')).toBe(
      true,
    );
    expect(
      exclude?.test('C:\\repo\\dist\\project-other\\dist\\output.js'),
    ).toBe(false);
    expect(exclude?.test('dist\\output.js')).toBe(true);
  });

  it('should apply hidden-dir browser context exclude patterns on Windows paths', () => {
    const exclude = createBrowserContextExcludeRegExp(
      ['**/.{idea,git,cache,output,temp}/**'],
      'C:\\tmp\\.cache\\app',
    );

    expect(exclude?.test('C:\\tmp\\.cache\\app\\tests\\example.test.ts')).toBe(
      false,
    );
    expect(exclude?.test('C:\\tmp\\.cache\\app\\.cache\\output.js')).toBe(true);
  });

  it('should match hidden files under browser context exclude patterns', () => {
    const exclude = createBrowserContextExcludeRegExp(
      ['**/dist/**'],
      '/repo/project',
    );

    expect(exclude?.test('./dist/.fixtures/example.test.ts')).toBe(true);
    expect(exclude?.test('/repo/project/dist/.fixtures/example.test.ts')).toBe(
      true,
    );
    expect(exclude?.test('.dist/.fixtures/example.test.ts')).toBe(false);
    expect(exclude?.test('./src/.fixtures/example.test.ts')).toBe(false);
  });
});

type MockChunk = {
  id: string;
  hash?: string;
  contentHash?: Record<string, string>;
  hasRuntime: () => boolean;
};

type MockGroup = {
  chunks: MockChunk[];
  childrenIterable: MockGroup[];
  isInitial: () => boolean;
};

type MockBlock = {
  dependencies: unknown[];
  blocks?: MockBlock[];
};

type MockModule = {
  nameForCondition?: () => string | undefined;
  blocks?: MockBlock[];
  dependencies?: unknown[];
  modules?: MockModule[];
};

const createChunk = (
  id: string,
  hash?: string,
  options?: { hasRuntime?: boolean; contentHash?: Record<string, string> },
): MockChunk => ({
  id,
  hash,
  contentHash: options?.contentHash,
  hasRuntime: () => options?.hasRuntime ?? false,
});

const createGroup = (
  chunks: MockChunk[],
  options?: { initial?: boolean; children?: MockGroup[] },
): MockGroup => ({
  chunks,
  childrenIterable: options?.children ?? [],
  isInitial: () => options?.initial ?? false,
});

const createModule = (
  filePath?: string,
  options?: {
    blocks?: MockBlock[];
    dependencies?: unknown[];
    modules?: MockModule[];
  },
): MockModule => ({
  nameForCondition: () => filePath,
  blocks: options?.blocks,
  dependencies: options?.dependencies,
  modules: options?.modules,
});

const createMockCompilation = (runnerHash = 'r') => {
  const chunkGroups = new Set<MockGroup>();
  const chunkModules = new Map<unknown, MockModule[]>();
  const blockGroups = new Map<unknown, MockGroup>();
  const depModules = new Map<unknown, MockModule>();
  const runnerChildren: MockGroup[] = [];
  const runnerModules: MockModule[] = [];
  const contextBlocks: MockBlock[] = [];

  const registerGroup = (group: MockGroup): void => {
    if (chunkGroups.has(group)) {
      return;
    }
    chunkGroups.add(group);
    for (const child of group.childrenIterable) {
      registerGroup(child);
    }
  };

  const addChunkModules = (chunk: MockChunk, modules: MockModule[]): void => {
    const existing = chunkModules.get(chunk);
    if (existing) {
      existing.push(...modules);
    } else {
      chunkModules.set(chunk, [...modules]);
    }
  };

  const addBlock = (target: MockModule, group: MockGroup): MockBlock => {
    const dep = {};
    const block: MockBlock = { dependencies: [dep] };
    depModules.set(dep, target);
    blockGroups.set(block, group);
    registerGroup(group);
    return block;
  };

  const addEntry = (
    target: string | MockModule,
    chunks: MockChunk[],
    options?: { children?: MockGroup[]; launcherPath?: string },
  ): MockGroup => {
    const mod = typeof target === 'string' ? createModule(target) : target;
    const group = createGroup(chunks, { children: options?.children });
    const block = addBlock(mod, group);

    if (options?.launcherPath) {
      runnerModules.push(
        createModule(options.launcherPath, { blocks: [block] }),
      );
    } else {
      contextBlocks.push(block);
    }

    runnerChildren.push(group);
    const entryChunk = chunks.at(-1);
    if (entryChunk) {
      addChunkModules(entryChunk, [mod]);
    }
    return group;
  };

  const addGroup = (group: MockGroup): MockGroup => {
    runnerChildren.push(group);
    registerGroup(group);
    return group;
  };

  const build = (): WatchCompilation => {
    const runnerChunk = createChunk('runner', runnerHash, { hasRuntime: true });
    const runnerGroup = createGroup([runnerChunk], {
      initial: true,
      children: runnerChildren,
    });
    const entryModules = [...runnerModules];
    if (contextBlocks.length > 0) {
      entryModules.push(createModule(undefined, { blocks: contextBlocks }));
    }
    addChunkModules(runnerChunk, entryModules);

    return {
      entrypoints: new Map([['runner', runnerGroup]]),
      chunkGroups: [runnerGroup, ...chunkGroups],
      chunkGraph: {
        getChunkModules: (chunk) => chunkModules.get(chunk) ?? [],
        getBlockChunkGroup: (block) => blockGroups.get(block) ?? null,
      },
      moduleGraph: {
        getModule: (dep) => depModules.get(dep) ?? null,
      },
    };
  };

  return { addBlock, addChunkModules, addEntry, addGroup, build };
};

const createAffectedRunner = (
  entryTestFiles: string[],
  setupFiles: string[] = [],
) => {
  const entrySet = new Set(entryTestFiles);
  const setupSet = new Set(setupFiles);
  const state: WatchInvalidationState = {};
  return (compilation: WatchCompilation): string[] =>
    getAffectedTestFiles({
      compilations: [compilation],
      entryTestFiles: entrySet,
      setupFiles: setupSet,
      state,
    });
};

describe('getAffectedTestFiles', () => {
  it('invalidates every test referencing a split shared chunk without affecting unrelated tests', () => {
    const testA = '/project/tests/a.test.ts';
    const testB = '/project/tests/b.test.ts';
    const testUnrelated = '/project/tests/unrelated.test.ts';
    const run = createAffectedRunner([testA, testB, testUnrelated]);

    const buildCompilation = ({
      runnerHash,
      sharedHash,
    }: {
      runnerHash: string;
      sharedHash: string;
    }): WatchCompilation => {
      const sharedChunk = createChunk('src_shared_ts', sharedHash);
      const comp = createMockCompilation(runnerHash);
      comp.addChunkModules(sharedChunk, [
        createModule('/project/src/shared.ts'),
      ]);
      comp.addEntry(testA, [sharedChunk, createChunk('tests_a_test_ts', 'ha')]);
      comp.addEntry(testB, [sharedChunk, createChunk('tests_b_test_ts', 'hb')]);
      comp.addEntry(testUnrelated, [
        createChunk('tests_unrelated_test_ts', 'hu'),
      ]);
      return comp.build();
    };

    expect(
      run(buildCompilation({ runnerHash: 'r1', sharedHash: 's1' })),
    ).toEqual([]);

    // Changing only the split shared chunk (and the runtime chunk) must
    // invalidate both a.test.ts and b.test.ts without touching unrelated.test.ts.
    expect(
      run(buildCompilation({ runnerHash: 'r2', sharedHash: 's2' })).sort(),
    ).toEqual([testA, testB]);
  });

  it('reruns all project tests when a split shared chunk used by a setup file changes', () => {
    const testA = '/project/tests/a.test.ts';
    const testUnrelated = '/project/tests/unrelated.test.ts';
    const setupFile = '/project/setup.ts';
    const run = createAffectedRunner([testA, testUnrelated], [setupFile]);

    const buildCompilation = (sharedSetupHash: string): WatchCompilation => {
      const sharedSetupChunk = createChunk(
        'src_sharedSetup_ts',
        sharedSetupHash,
      );
      const comp = createMockCompilation(`r-${sharedSetupHash}`);
      comp.addChunkModules(sharedSetupChunk, [
        createModule('/project/src/sharedSetup.ts'),
      ]);
      comp.addEntry(
        setupFile,
        [sharedSetupChunk, createChunk('setup_ts', 'h-setup')],
        { launcherPath: '/project/virtual-manifest.ts' },
      );
      comp.addEntry(testA, [
        sharedSetupChunk,
        createChunk('tests_a_test_ts', 'ha'),
      ]);
      comp.addEntry(testUnrelated, [
        createChunk('tests_unrelated_test_ts', 'hu'),
      ]);
      return comp.build();
    };

    expect(run(buildCompilation('ss1'))).toEqual([]);
    expect(run(buildCompilation('ss2')).sort()).toEqual([testA, testUnrelated]);
  });

  it('tracks descendant dynamic-import chunk groups without leaking sibling children across tests', () => {
    const testA = '/project/tests/a.test.ts';
    const testB = '/project/tests/b.test.ts';
    const testDyn = '/project/tests/dyn.test.ts';
    const run = createAffectedRunner([testA, testB, testDyn]);

    const buildCompilation = ({
      sharedHash,
      dynOnlyAHash,
    }: {
      sharedHash: string;
      dynOnlyAHash: string;
    }): WatchCompilation => {
      const sharedChunk = createChunk('src_shared_ts', sharedHash);
      const groupDynOnlyA = createGroup([
        createChunk('src_dynOnlyA_ts', dynOnlyAHash),
      ]);
      const groupDynTarget = createGroup([
        sharedChunk,
        createChunk('src_dynTarget_ts', 'h-dyn-target'),
      ]);

      const comp = createMockCompilation();
      comp.addEntry(
        testA,
        [sharedChunk, createChunk('tests_a_test_ts', 'ha')],
        {
          children: [groupDynOnlyA],
        },
      );
      comp.addEntry(testB, [sharedChunk, createChunk('tests_b_test_ts', 'hb')]);
      comp.addEntry(testDyn, [createChunk('tests_dyn_test_ts', 'hd')], {
        children: [groupDynTarget],
      });
      return comp.build();
    };

    run(buildCompilation({ sharedHash: 's1', dynOnlyAHash: 'da1' }));

    // Editing a dynamic child of a.test.ts must not bleed into b.test.ts even
    // though both share src_shared_ts.
    expect(
      run(buildCompilation({ sharedHash: 's1', dynOnlyAHash: 'da2' })),
    ).toEqual([testA]);

    // Editing the shared chunk invalidates static importers (a, b) and tests
    // reaching it through a dynamic-import descendant (dyn).
    expect(
      run(buildCompilation({ sharedHash: 's2', dynOnlyAHash: 'da2' })).sort(),
    ).toEqual([testA, testB, testDyn]);
  });

  it('detects CSS contentHash changes even when chunk.hash stays unchanged', () => {
    const testA = '/project/tests/a.test.ts';
    const testB = '/project/tests/b.test.ts';
    const run = createAffectedRunner([testA, testB]);

    const buildCompilation = (cssContentHash: string): WatchCompilation => {
      const sharedCssChunk = createChunk(
        'src_shared_css',
        'stable-chunk-hash',
        {
          contentHash: {
            javascript: 'stable-js',
            'css/mini-extract': cssContentHash,
          },
        },
      );
      const comp = createMockCompilation();
      comp.addEntry(testA, [
        sharedCssChunk,
        createChunk('tests_a_test_ts', 'ha'),
      ]);
      comp.addEntry(testB, [
        sharedCssChunk,
        createChunk('tests_b_test_ts', 'hb'),
      ]);
      return comp.build();
    };

    run(buildCompilation('css-1'));
    expect(run(buildCompilation('css-2')).sort()).toEqual([testA, testB]);
  });

  it('handles test-importing-test, lazy proxies, concatenated modules, and Windows drive casing', () => {
    const testA = 'C:/repo/tests/a.test.ts';
    const testB = 'C:/repo/tests/b.test.ts';
    const testLazy = 'C:/repo/tests/lazy.test.ts';
    const run = createAffectedRunner([testA, testB, testLazy]);

    const buildCompilation = ({
      aHash,
      bHash,
      lazyActivated,
      lazySharedHash = 'ls1',
    }: {
      aHash: string;
      bHash: string;
      lazyActivated: boolean;
      lazySharedHash?: string;
    }): WatchCompilation => {
      const aChunk = createChunk('tests_a_test_ts', aHash);
      const bChunk = createChunk('tests_b_test_ts', bHash);
      const lazyChunk = createChunk('tests_lazy_test_ts', 'hl');
      const lazySharedChunk = createChunk('src_lazyShared_ts', lazySharedHash);

      // Lowercase drive letter + concatenated wrapper for testA.
      const modA = createModule('c:/repo/src/helper.ts', {
        modules: [createModule('c:\\repo\\tests\\a.test.ts')],
      });
      const modB = createModule('c:/repo/tests/b.test.ts');
      const modLazyReal = createModule('c:/repo/tests/lazy.test.ts');

      const comp = createMockCompilation();
      // b.test.ts imports a.test.ts so groupB includes aChunk, while groupA only has aChunk.
      comp.addEntry(modA, [aChunk]);
      comp.addEntry(modB, [aChunk, bChunk]);

      const groupLazyReal = createGroup([lazySharedChunk, lazyChunk]);
      const lazyBlocks = lazyActivated
        ? [comp.addBlock(modLazyReal, groupLazyReal)]
        : [];
      const modLazyProxy = createModule(undefined, { blocks: lazyBlocks });

      comp.addEntry(modLazyProxy, [createChunk('tests_lazy_proxy', 'lp')], {
        children: lazyActivated ? [groupLazyReal] : [],
      });
      if (lazyActivated) {
        comp.addChunkModules(lazyChunk, [modLazyReal]);
      }

      return comp.build();
    };

    // Initial compile before lazy test activates.
    expect(
      run(buildCompilation({ aHash: 'a1', bHash: 'b1', lazyActivated: false })),
    ).toEqual([]);

    // Editing b.test.ts only affects b.test.ts (not a.test.ts).
    expect(
      run(buildCompilation({ aHash: 'a1', bHash: 'b2', lazyActivated: false })),
    ).toEqual([testB]);

    // Editing a.test.ts affects both a.test.ts and b.test.ts.
    expect(
      run(
        buildCompilation({ aHash: 'a2', bHash: 'b2', lazyActivated: false }),
      ).sort(),
    ).toEqual([testA, testB]);

    // First appearance of lazy.test.ts seeds its baseline without falsely
    // flagging it as changed.
    expect(
      run(
        buildCompilation({
          aHash: 'a2',
          bHash: 'b2',
          lazyActivated: true,
          lazySharedHash: 'ls1',
        }),
      ),
    ).toEqual([]);

    // Subsequent edits to the lazy test's split chunk invalidate lazy.test.ts.
    expect(
      run(
        buildCompilation({
          aHash: 'a2',
          bHash: 'b2',
          lazyActivated: true,
          lazySharedHash: 'ls2',
        }),
      ),
    ).toEqual([testLazy]);
  });

  it('falls back to non-initial chunkGroups when an entry is not launched from an entrypoint block', () => {
    const testA = '/project/tests/a.test.ts';
    const run = createAffectedRunner([testA]);

    const buildCompilation = (sharedHash: string): WatchCompilation => {
      const sharedChunk = createChunk('src_shared_ts', sharedHash);
      const aChunk = createChunk('tests_a_test_ts', 'ha');
      const comp = createMockCompilation();
      comp.addGroup(createGroup([sharedChunk, aChunk]));
      comp.addChunkModules(aChunk, [createModule(testA)]);
      return comp.build();
    };

    run(buildCompilation('s1'));
    expect(run(buildCompilation('s2'))).toEqual([testA]);
  });
});
