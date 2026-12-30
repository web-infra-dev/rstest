import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import type {
  OnAfterCreateCompilerFn,
  RsbuildInstance,
  RsbuildPlugin,
  Rspack,
} from '@rsbuild/core';
import { join, normalize } from 'pathe';
import { withDefaultConfig } from '../../src/config';
import { listTests } from '../../src/core/listTests';
import { runBrowserGlobalSetupStage } from '../../src/core/browser/globalSetupStage';
import { Rstest } from '../../src/core/rstest';
import {
  createRsbuildServer,
  excludeVirtualSetupFromCoverage,
  prepareRsbuild,
} from '../../src/core/build/rsbuild';
import { createSetupFileState } from '../../src/core/config/setupFileState';
import type {
  InternalContext,
  ResolvedRstestConfig,
  RstestExposeAPI,
  TestEnvironmentModuleReference,
} from '../../src/types';
import { castArray, TEMP_RSTEST_OUTPUT_DIR } from '../../src/utils';
import { decompressSourceMap } from '../../src/utils/assetFiles';
import { withTempDir } from '../helpers/tempDir';

const rootPath = join(__dirname, '../..');

const createFakeRsbuild = ({
  compiler,
  environments,
  inspectConfigError,
}: {
  compiler?: Rspack.Compiler;
  environments?: Record<string, unknown>;
  inspectConfigError?: Error;
} = {}) => {
  const close = rs.fn(async () => undefined);
  let onAfterCreateCompiler: OnAfterCreateCompilerFn | undefined;
  const rsbuildInstance = {
    onBeforeDevCompile: rs.fn(),
    onAfterCreateCompiler(callback: OnAfterCreateCompilerFn) {
      onAfterCreateCompiler = callback;
    },
    async createDevServer() {
      if (compiler) {
        Object.assign(compiler, {
          hooks: { failed: { tap: rs.fn() } },
        });
        await onAfterCreateCompiler?.({ compiler, environments: {} });
      }
      return { close, environments };
    },
    async inspectConfig() {
      throw inspectConfigError;
    },
  } as unknown as RsbuildInstance;
  return { close, rsbuildInstance };
};

const createTestRsbuildServer = (
  rsbuildInstance: RsbuildInstance,
  inspectedConfig?: Parameters<
    typeof createRsbuildServer
  >[0]['inspectedConfig'],
) =>
  createRsbuildServer({
    globTestSourceEntries: async () => ({}),
    setupFiles: {},
    globalSetupFiles: {},
    rsbuildInstance,
    inspectedConfig,
    isWatchMode: false,
  });

let collectedEnvironmentModule: TestEnvironmentModuleReference | undefined;
let poolCreateCount = 0;
let poolCollectError: Error | undefined;
let poolCloseCount = 0;

const browserExecutorLoads: string[][] = [];
const browserDiscoveryBoots: string[][] = [];
let validateBrowserConfigCalls = 0;

rs.mock('../../src/core/browser/loader', () => {
  const createBrowserExecutor = async (
    _context: InternalContext,
    options: {
      projects: InternalContext['projects'];
      shardedEntries?: Map<string, { entries: Record<string, string> }>;
    },
  ) => ({
    name: 'browser',
    init: async () => undefined,
    runCycle: async () => {
      throw new Error('not used in this test');
    },
    // Mirrors the real executor: the sharded slice arrives at load time, so a
    // load with the wrong project subset produces the wrong listing.
    collect: async () => ({
      list: options.projects.flatMap((project) =>
        Object.values(
          options.shardedEntries?.get(project.environmentName)?.entries || {},
        ).map((testPath) => ({
          project: project.name,
          testPath,
          tests: [],
        })),
      ),
    }),
    close: async () => undefined,
  });
  return {
    runBrowserDiscovery: async (
      _context: InternalContext,
      browserProjects: InternalContext['projects'],
    ) => {
      browserDiscoveryBoots.push(browserProjects.map((p) => p.name));
      return undefined;
    },
    validateBrowserRunConfig: async () => {
      validateBrowserConfigCalls += 1;
    },
    loadBrowserExecutor: async (
      context: InternalContext,
      browserProjects: InternalContext['projects'],
      _coverageProvider: null,
      options?: {
        shardedEntries?: Map<string, { entries: Record<string, string> }>;
        configAlreadyValidated?: boolean;
      },
    ) => {
      browserExecutorLoads.push(browserProjects.map((p) => p.name));
      if (!options?.configAlreadyValidated) {
        validateBrowserConfigCalls += 1;
      }
      return createBrowserExecutor(context, {
        projects: browserProjects,
        shardedEntries: options?.shardedEntries,
      });
    },
  };
});

rs.mock('../../src/pool', () => ({
  createPool: async () => {
    poolCreateCount += 1;
    return {
      close: async () => {
        poolCloseCount += 1;
      },
      collectTests: async ({
        entries,
        project,
        testEnvironmentModule,
      }: Parameters<
        Awaited<
          ReturnType<typeof import('../../src/pool').createPool>
        >['collectTests']
      >[0]) => {
        collectedEnvironmentModule = testEnvironmentModule;
        if (poolCollectError) {
          throw poolCollectError;
        }
        return entries.map((entry) => ({
          project: project.name,
          testPath: entry.testPath,
          tests: [],
        }));
      },
    };
  },
}));

export function matchRules(
  config: Rspack.Configuration,
  testFile: string,
): Rspack.RuleSetRules {
  if (!config.module?.rules) {
    return [];
  }

  const isMatch = (test: Rspack.RuleSetCondition, testFile: string) => {
    if (test instanceof RegExp && test.test(testFile)) {
      return true;
    }
    return false;
  };

  return config.module.rules.filter((rule) => {
    if (rule && typeof rule === 'object' && rule.test) {
      if (isMatch(rule.test, testFile)) {
        return true;
      }

      if (
        Array.isArray(rule.test) &&
        rule.test.some((test) => isMatch(test, testFile))
      ) {
        return true;
      }
    }

    return false;
  });
}

describe('prepareRsbuild', () => {
  beforeEach(() => {
    browserExecutorLoads.length = 0;
    browserDiscoveryBoots.length = 0;
    validateBrowserConfigCalls = 0;
    collectedEnvironmentModule = undefined;
    poolCreateCount = 0;
    poolCloseCount = 0;
  });

  it('should add virtual setup files to coverage excludes without duplicates', () => {
    const coverage = {
      enabled: true,
      exclude: ['**/node_modules/**', '/project/.rstest-virtual/setup.mjs'],
      provider: 'istanbul',
      reporters: [],
      reportsDirectory: 'coverage',
      clean: true,
      reportOnFailure: false,
      allowExternal: false,
    } satisfies InternalContext['normalizedConfig']['coverage'];

    excludeVirtualSetupFromCoverage(coverage, {
      '/project/.rstest-virtual/setup.mjs': '',
      '/project/.rstest-virtual/globalSetup.mjs': '',
    });

    expect(coverage.exclude).toEqual([
      '**/node_modules/**',
      '/project/.rstest-virtual/setup.mjs',
      '/project/.rstest-virtual/globalSetup.mjs',
    ]);
  });

  it('should add materialized virtual setup files to coverage excludes', () => {
    const setupFileState = createSetupFileState();
    setupFileState.refresh({
      setupProjects: [
        {
          rootPath: '/project',
          environmentName: 'test',
          normalizedConfig: {
            setupFiles: [
              'data:text/javascript;base64,Y29uc29sZS5sb2coInNldHVwIik7',
            ],
            globalSetup: [],
          },
        } as unknown as InternalContext['projects'][number],
      ],
      globalSetupProjects: [],
    });
    const coverage = {
      enabled: true,
      exclude: [],
      provider: 'istanbul',
      reporters: [],
      reportsDirectory: 'coverage',
      clean: true,
      reportOnFailure: false,
      allowExternal: false,
    } satisfies InternalContext['normalizedConfig']['coverage'];

    excludeVirtualSetupFromCoverage(
      coverage,
      setupFileState.virtualModules.test!,
    );

    const [materializedPath] = setupFileState.getSetupPaths();
    if (!materializedPath) {
      throw new Error('Expected a materialized setup path');
    }
    expect(materializedPath).toMatch(
      /^\/project\/.rstest-virtual\/virtual~setup~.+\.mjs$/,
    );
    expect(coverage.exclude).toEqual([materializedPath]);
  });

  it('closes the dev server when its compiler is unavailable', async () => {
    const { close, rsbuildInstance } = createFakeRsbuild();

    await expect(createTestRsbuildServer(rsbuildInstance)).rejects.toThrow(
      'rspackCompiler was not initialized',
    );
    expect(close).toHaveBeenCalledOnce();
  });

  it('closes the dev server when its output file system is unavailable', async () => {
    const { close, rsbuildInstance } = createFakeRsbuild({
      compiler: { outputFileSystem: null } as Rspack.Compiler,
    });

    await expect(createTestRsbuildServer(rsbuildInstance)).rejects.toThrow(
      'Expect outputFileSystem to be defined, but got null',
    );
    expect(close).toHaveBeenCalledOnce();
  });

  it.each([
    { isWatchMode: false, reads: 1 },
    { isWatchMode: true, reads: 2 },
  ])(
    'reads a built file $reads time(s) when isWatchMode is $isWatchMode',
    async ({ isWatchMode, reads }) => {
      const assetPath = '/out/a.js';
      const readFile = rs.fn(
        (_name: string, cb: (err: Error | null, data?: Buffer) => void) =>
          cb(null, Buffer.from('code')),
      );
      const { rsbuildInstance } = createFakeRsbuild({
        compiler: {
          outputFileSystem: { readFile },
        } as unknown as Rspack.Compiler,
        environments: {
          node: {
            getStats: async () => ({
              compilation: { options: {}, namedChunks: new Map() },
              toJson: () => ({
                outputPath: '/out',
                chunks: [],
                entrypoints: {},
                assets: [{ name: 'a.js', size: 4, info: {} }],
              }),
            }),
            context: {
              config: { dev: { writeToDisk: false } },
              manifest: { entries: {} },
            },
          },
        },
      });

      const { getRsbuildStats } = await createRsbuildServer({
        globTestSourceEntries: async () => ({}),
        setupFiles: {},
        globalSetupFiles: {},
        rsbuildInstance,
        isWatchMode,
      });
      const { getAssetFiles } = await getRsbuildStats({
        environmentName: 'node',
      });
      await getAssetFiles([assetPath]);
      await getAssetFiles([assetPath]);

      expect(readFile).toHaveBeenCalledTimes(reads);
    },
  );

  it('keeps initial and async JS chunks in entry files while excluding static assets', async () => {
    const { rsbuildInstance } = createFakeRsbuild({
      compiler: {
        outputFileSystem: {},
      } as unknown as Rspack.Compiler,
      environments: {
        node: {
          getStats: async () => ({
            compilation: {
              options: {},
              namedChunks: new Map([
                [
                  'node-runtime',
                  { files: new Set(['rstest-runtime-node.mjs']) },
                ],
              ]),
            },
            toJson: (options: Rspack.StatsOptions) => {
              expect(options).toEqual({
                all: false,
                entrypoints: true,
                outputPath: true,
                assets: true,
                cachedAssets: true,
                chunks: false,
              });
              return {
                outputPath: '/out',
                assets: [],
                entrypoints: {
                  testEntry: { assets: [{ name: 'testEntry.mjs' }] },
                  setupEntry: { assets: [{ name: 'setupEntry.mjs' }] },
                  globalSetupEntry: {
                    assets: [{ name: 'globalSetupEntry.mjs' }],
                  },
                },
              };
            },
          }),
          context: {
            config: { dev: { writeToDisk: false } },
            manifest: {
              entries: {
                testEntry: {
                  initial: {
                    js: ['rstest-runtime-node.mjs', '/out/testEntry.mjs'],
                    css: ['testEntry.css'],
                  },
                  async: {
                    js: ['async-chunk.mjs'],
                    css: ['async-chunk.css'],
                  },
                  assets: [
                    'static/image/icon.png',
                    'static/font/app.woff2',
                    'static/asset/message.txt',
                    'static/asset/worker.js',
                    'testEntry.mjs.map',
                  ],
                },
                setupEntry: {
                  initial: {
                    js: ['rstest-runtime-node.mjs', 'setupEntry.mjs'],
                  },
                  assets: ['static/image/setup.png'],
                },
                globalSetupEntry: {
                  initial: {
                    js: ['globalSetupEntry.mjs'],
                  },
                  assets: ['static/asset/global.txt'],
                },
              },
            },
          },
        },
      },
    });

    const { getRsbuildStats } = await createRsbuildServer({
      globTestSourceEntries: async () => ({
        testEntry: '/project/src/example.test.ts',
      }),
      setupFiles: {
        node: { setupEntry: '/project/src/setup.ts' },
      },
      globalSetupFiles: {
        node: { globalSetupEntry: '/project/src/globalSetup.ts' },
      },
      rsbuildInstance,
      isWatchMode: false,
    });

    const { entries, setupEntries, globalSetupEntries } = await getRsbuildStats(
      {
        environmentName: 'node',
      },
    );

    expect(entries[0]?.runtimeDistPath).toBe('/out/rstest-runtime-node.mjs');
    expect(setupEntries[0]?.runtimeDistPath).toBe(
      '/out/rstest-runtime-node.mjs',
    );
    expect(globalSetupEntries[0]?.runtimeDistPath).toBeUndefined();
    expect(entries.map((entry) => entry.files)).toEqual([
      [
        '/out/rstest-runtime-node.mjs',
        '/out/testEntry.mjs',
        '/out/async-chunk.mjs',
      ],
    ]);
    expect(setupEntries.map((entry) => entry.files)).toEqual([
      ['/out/rstest-runtime-node.mjs', '/out/setupEntry.mjs'],
    ]);
    expect(globalSetupEntries.map((entry) => entry.files)).toEqual([
      ['/out/globalSetupEntry.mjs'],
    ]);
  });

  const createSourceMapStatsServer = async (
    devtool: string,
    assets: Array<{ name: string; info?: Record<string, unknown> }>,
    getFile: (name: string) => string,
    isWatchMode = false,
  ) => {
    const readFile = rs.fn(
      (name: string, cb: (err: Error | null, data?: Buffer) => void) => {
        try {
          cb(null, Buffer.from(getFile(name)));
        } catch (err) {
          cb(err as Error);
        }
      },
    );
    const { rsbuildInstance } = createFakeRsbuild({
      compiler: {
        outputFileSystem: { readFile },
      } as unknown as Rspack.Compiler,
      environments: {
        node: {
          getStats: async () => ({
            compilation: { options: { devtool }, namedChunks: new Map() },
            toJson: () => ({
              outputPath: '/out',
              chunks: [],
              entrypoints: {},
              assets: assets.map(({ name, info = {} }) => ({
                name,
                size: 1,
                info,
              })),
            }),
          }),
          context: {
            config: { dev: { writeToDisk: false } },
            manifest: { entries: {} },
          },
        },
      },
    });
    const { getRsbuildStats } = await createRsbuildServer({
      globTestSourceEntries: async () => ({}),
      setupFiles: {},
      globalSetupFiles: {},
      isWatchMode,
      rsbuildInstance,
    });
    return {
      readFile,
      getStats: () => getRsbuildStats({ environmentName: 'node' }),
    };
  };

  it('returns each asset once in input order when names repeat', async () => {
    const { getStats } = await createSourceMapStatsServer(
      'nosources-source-map',
      [],
      (name) => name,
    );
    const { getAssetFiles } = await getStats();
    const files = await getAssetFiles(['/out/b.js', '/out/a.js', '/out/b.js']);
    expect(Object.keys(files)).toEqual(['/out/b.js', '/out/a.js']);
    expect(files['/out/b.js']!.toString()).toBe('/out/b.js');
  });

  it('caches compressed external source maps per compile round and reuses them for getSourceMaps', async () => {
    let mapJson = `{"version":3,"sources":["a.ts"],"mappings":"${'AAAA;'.repeat(40)}"}`;
    let failOnce = true;
    const { readFile, getStats } = await createSourceMapStatsServer(
      'nosources-source-map',
      [
        { name: 'a.js', info: { related: { sourceMap: ['a.js.map'] } } },
        { name: 'plain.js' },
      ],
      (name) => {
        if (name === '/out/a.js.map' && failOnce) {
          failOnce = false;
          throw new Error('transient read error');
        }
        return name === '/out/a.js.map' ? mapJson : 'export const a = 1;';
      },
      true,
    );

    const round1 = await getStats();
    await expect(round1.getCompressedSourceMaps(['/out/a.js'])).rejects.toThrow(
      'transient read error',
    );
    const [first, second] = await Promise.all([
      round1.getCompressedSourceMaps(['/out/a.js', '/out/plain.js']),
      round1.getCompressedSourceMaps(['/out/a.js']),
    ]);
    expect(Object.keys(first)).toEqual(['/out/a.js']);
    expect(first['/out/a.js']).toBeInstanceOf(Uint8Array);
    expect(first['/out/a.js']).toBe(second['/out/a.js']);
    expect(decompressSourceMap(first['/out/a.js']!)).toBe(mapJson);
    expect(await round1.getSourceMaps(['/out/a.js', '/out/plain.js'])).toEqual({
      '/out/a.js': mapJson,
    });
    expect(readFile).toHaveBeenCalledTimes(2);

    mapJson = `{"version":3,"sources":["a.ts"],"mappings":"${'BBBB;'.repeat(40)}"}`;
    const rebuilt = await (
      await getStats()
    ).getCompressedSourceMaps(['/out/a.js']);
    expect(decompressSourceMap(rebuilt['/out/a.js']!)).toBe(mapJson);
    expect(readFile).toHaveBeenCalledTimes(3);
  });

  it('compresses inline source maps, omits assets without one, and shares bundle reads', async () => {
    const inlineMap = `{"version":3,"sources":["inline.ts"],"mappings":"${'AAAA;'.repeat(40)}"}`;
    const files: Record<string, string> = {
      '/out/inline.js': `export const x = 1;\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(inlineMap).toString('base64')}`,
      '/out/no-map.js': 'export const y = 2;',
    };
    const { readFile, getStats } = await createSourceMapStatsServer(
      'inline-source-map',
      [{ name: 'inline.js' }, { name: 'no-map.js' }],
      (name) => files[name]!,
    );
    const { getAssetFiles, getCompressedSourceMaps, getSourceMaps } =
      await getStats();
    const names = ['/out/inline.js', '/out/no-map.js'];

    await getAssetFiles(names);
    const compressed = await getCompressedSourceMaps(names);
    expect(Object.keys(compressed)).toEqual(['/out/inline.js']);
    expect(compressed['/out/inline.js']).toBeInstanceOf(Uint8Array);
    expect(decompressSourceMap(compressed['/out/inline.js']!)).toBe(inlineMap);
    expect(await getSourceMaps(names)).toEqual({ '/out/inline.js': inlineMap });
    expect(readFile).toHaveBeenCalledTimes(2);
  });

  it('closes the dev server when config inspection fails', async () => {
    const { close, rsbuildInstance } = createFakeRsbuild({
      inspectConfigError: new Error('config inspection failed'),
    });

    await expect(
      createTestRsbuildServer(rsbuildInstance, {
        ...withDefaultConfig({ root: rootPath }),
        projects: [],
      }),
    ).rejects.toThrow('config inspection failed');
    expect(close).toHaveBeenCalledOnce();
  });

  it('should list browser shard entries after node modifyRstestConfig hooks', async () => {
    await withTempDir('rstest-list-shard-', async (tempRoot) => {
      for (const file of [
        'aa-node.test.ts',
        'ab-node.test.ts',
        'b-browser.test.ts',
        'c-node.test.ts',
      ]) {
        writeFileSync(join(tempRoot, file), 'export {};\n');
      }

      const modifyIncludePlugin: RsbuildPlugin = {
        name: 'modify-rstest-list-shard-include',
        setup(api) {
          const rstestApi = api.useExposed<RstestExposeAPI>('rstest');

          rstestApi?.modifyRstestConfig((config) => {
            config.include = [
              'aa-node.test.ts',
              'ab-node.test.ts',
              'c-node.test.ts',
            ];
          });
        },
      };

      const shardedConfig: ResolvedRstestConfig = {
        root: tempRoot,
        shard: { index: 2, count: 2 },
      };
      const context = new Rstest(
        {
          cwd: tempRoot,
          command: 'list',
          embedded: true,
          projects: [
            {
              config: {
                name: 'node',
                root: tempRoot,
                include: ['c-node.test.ts'],
                plugins: [modifyIncludePlugin],
              },
            },
            {
              config: {
                name: 'browser',
                root: tempRoot,
                include: ['b-browser.test.ts'],
                browser: { enabled: true, provider: 'playwright' },
              },
            },
          ],
        },
        shardedConfig,
      );

      const result = await listTests(context, {});
      await result.close();
      const { list } = result;

      expect(list.map((item) => item.testPath)).not.toContain(
        join(tempRoot, 'b-browser.test.ts'),
      );
      expect(context.projects[0]!.normalizedConfig.include).toEqual([
        'aa-node.test.ts',
        'ab-node.test.ts',
        'c-node.test.ts',
      ]);
      // The post-hook shard slice holds only node files, so no browser
      // executor (and no dev server) exists for this list — but the browser
      // config is still validated exactly once.
      expect(browserExecutorLoads).toEqual([]);
      expect(validateBrowserConfigCalls).toBe(1);
    });
  });

  it('should shard-filter browser-only projects through the plan', async () => {
    await withTempDir('rstest-list-shard-browser-only-', async (tempRoot) => {
      for (const file of ['a-browser.test.ts', 'b-browser.test.ts']) {
        writeFileSync(join(tempRoot, file), 'export {};\n');
      }

      // An ordinary Rsbuild plugin without a modifyRstestConfig callback: the
      // discovery boot must still settle these projects, and the shard filter
      // must still drop the shard-empty sibling afterwards.
      const noopPlugin: RsbuildPlugin = {
        name: 'noop-plugin-without-config-hook',
        setup() {},
      };

      const shardedConfig: ResolvedRstestConfig = {
        root: tempRoot,
        shard: { index: 2, count: 2 },
      };
      const context = new Rstest(
        {
          cwd: tempRoot,
          command: 'list',
          embedded: true,
          projects: [
            {
              config: {
                name: 'browser-a',
                root: tempRoot,
                include: ['a-browser.test.ts'],
                plugins: [noopPlugin],
                browser: { enabled: true, provider: 'playwright' },
              },
            },
            {
              config: {
                name: 'browser-b',
                root: tempRoot,
                include: ['b-browser.test.ts'],
                plugins: [noopPlugin],
                browser: { enabled: true, provider: 'playwright' },
              },
            },
          ],
        },
        shardedConfig,
      );

      const result = await listTests(context, {});
      await result.close();
      const { list } = result;

      expect(list.map((item) => item.testPath)).toEqual([
        join(tempRoot, 'a-browser.test.ts'),
      ]);
      // The discovery boot covers the plugin-bearing projects once; the real
      // collect loads only the shard-active subset, so the shard-empty
      // sibling gets no executor and no dev server.
      expect(browserDiscoveryBoots).toEqual([['browser-a', 'browser-b']]);
      expect(browserExecutorLoads).toEqual([['browser-a']]);
      // configAlreadyValidated flows from the discovery barrier, so the
      // executor load performs no second validation.
      expect(validateBrowserConfigCalls).toBe(0);
    });
  });

  it('should validate the browser config in a filesOnly list without loading an executor', async () => {
    await withTempDir('rstest-list-files-only-', async (tempRoot) => {
      writeFileSync(join(tempRoot, 'a-browser.test.ts'), 'export {};\n');

      const context = new Rstest(
        {
          cwd: tempRoot,
          command: 'list',
          embedded: true,
          projects: [
            {
              config: {
                name: 'browser',
                root: tempRoot,
                include: ['a-browser.test.ts'],
                browser: { enabled: true, provider: 'playwright' },
              },
            },
          ],
        },
        { root: tempRoot },
      );

      const result = await listTests(context, { filesOnly: true });
      await result.close();
      const { list } = result;

      expect(list.map((item) => item.testPath)).toEqual([
        join(tempRoot, 'a-browser.test.ts'),
      ]);
      // The filesOnly listing is a pure plan read — no executor, no dev
      // server — so the direct check is the only browser config validation.
      expect(browserExecutorLoads).toEqual([]);
      expect(validateBrowserConfigCalls).toBe(1);
    });
  });

  it('should list node tests added by modifyRstestConfig hooks to an empty-glob project', async () => {
    await withTempDir('rstest-list-hook-added-', async (tempRoot) => {
      writeFileSync(join(tempRoot, 'added-node.test.ts'), 'export {};\n');

      // The project's own glob matches nothing, so the plan resolves it out —
      // but its environment must stay alive long enough for the hook to add
      // the file and put the project back in the plan.
      const addFilesPlugin: RsbuildPlugin = {
        name: 'modify-rstest-add-files',
        setup(api) {
          api
            .useExposed<RstestExposeAPI>('rstest')
            ?.modifyRstestConfig((config) => {
              config.include = ['added-node.test.ts'];
            });
        },
      };

      const context = new Rstest(
        {
          cwd: tempRoot,
          command: 'list',
          embedded: true,
          projects: [],
        },
        {
          root: tempRoot,
          include: ['missing/**/*.test.ts'],
          plugins: [addFilesPlugin],
        },
      );

      const result = await listTests(context, {});
      await result.close();
      const { list } = result;

      expect(list.map((item) => item.testPath)).toEqual([
        join(tempRoot, 'added-node.test.ts'),
      ]);
    });
  });

  it('should not create a compiler for an empty node sibling once config hooks apply', async () => {
    await withTempDir('rstest-list-empty-sibling-', async (tempRoot) => {
      writeFileSync(join(tempRoot, 'full-node.test.ts'), 'export {};\n');

      const hookPlugin: RsbuildPlugin = {
        name: 'modify-rstest-touch-config',
        setup(api) {
          api
            .useExposed<RstestExposeAPI>('rstest')
            ?.modifyRstestConfig((config) => {
              config.include = ['full-node.test.ts'];
            });
        },
      };
      // The zero-entry sibling must be spliced out of the Rsbuild environment
      // set after the hooks settle. onAfterCreateCompiler is a global hook (it
      // fires for the sibling's MultiCompiler too), so the guard checks the
      // created compiler names instead of merely firing.
      const compilerGuardPlugin: RsbuildPlugin = {
        name: 'empty-node-compiler-guard',
        setup(api) {
          api.onAfterCreateCompiler(({ compiler }) => {
            const names =
              'compilers' in compiler
                ? compiler.compilers.map((child) => child.name)
                : [compiler.name];
            if (names.includes('node-empty')) {
              throw new Error('EMPTY_NODE_SHOULD_NOT_CREATE_COMPILER');
            }
          });
        },
      };

      const context = new Rstest(
        {
          cwd: tempRoot,
          command: 'list',
          embedded: true,
          projects: [
            {
              config: {
                name: 'node-full',
                root: tempRoot,
                include: ['full-node.test.ts'],
                plugins: [hookPlugin],
              },
            },
            {
              config: {
                name: 'node-empty',
                root: tempRoot,
                include: ['missing/**/*.test.ts'],
                plugins: [compilerGuardPlugin],
              },
            },
          ],
        },
        { root: tempRoot },
      );

      const result = await listTests(context, {});
      await result.close();
      const { list } = result;

      expect(list.map((item) => item.testPath)).toEqual([
        join(tempRoot, 'full-node.test.ts'),
      ]);
    });
  });

  it('should not create compilers for empty node siblings when no modifyRstestConfig hook runs', async () => {
    await withTempDir('rstest-list-empty-no-hook-', async (tempRoot) => {
      writeFileSync(join(tempRoot, 'full-node.test.ts'), 'export {};\n');

      const createdCompilerNames: string[] = [];
      const recordCompilersPlugin = (): RsbuildPlugin => ({
        name: 'record-compilers',
        setup(api) {
          api.onAfterCreateCompiler(({ compiler }) => {
            const names =
              'compilers' in compiler
                ? compiler.compilers.map((child) => child.name)
                : [compiler.name];
            createdCompilerNames.push(
              ...names.filter((name): name is string => Boolean(name)),
            );
          });
        },
      });

      const context = new Rstest(
        {
          cwd: tempRoot,
          command: 'list',
          embedded: true,
          projects: [
            {
              config: {
                name: 'node-full',
                root: tempRoot,
                include: ['full-node.test.ts'],
                plugins: [recordCompilersPlugin()],
              },
            },
            {
              config: {
                name: 'node-empty-plain',
                root: tempRoot,
                include: ['missing-plain/**/*.test.ts'],
              },
            },
            {
              config: {
                name: 'node-empty-with-plugin',
                root: tempRoot,
                include: ['missing-plugin/**/*.test.ts'],
                plugins: [recordCompilersPlugin()],
              },
            },
          ],
        },
        { root: tempRoot },
      );

      const result = await listTests(context, {});
      await result.close();

      expect(result.list.map((item) => item.testPath)).toEqual([
        join(tempRoot, 'full-node.test.ts'),
      ]);
      expect(Array.from(new Set(createdCompilerNames))).toEqual(['node-full']);
    });
  });

  it('should resolve list environment dependencies after modifyRstestConfig', async () => {
    await withTempDir('rstest-list-environment-', async (tempRoot) => {
      const packageRoot = join(tempRoot, 'node_modules/jsdom');

      mkdirSync(packageRoot, { recursive: true });
      writeFileSync(
        join(packageRoot, 'package.json'),
        JSON.stringify({
          name: 'jsdom',
          type: 'module',
          main: './index.js',
        }),
      );
      writeFileSync(join(packageRoot, 'index.js'), 'export class JSDOM {}\n');
      writeFileSync(join(tempRoot, 'example.test.ts'), 'export {};\n');

      const modifyEnvironmentPlugin: RsbuildPlugin = {
        name: 'modify-rstest-list-environment',
        setup(api) {
          api
            .useExposed<RstestExposeAPI>('rstest')
            ?.modifyRstestConfig((config) => {
              config.testEnvironment = 'jsdom';
              config.output = {
                ...config.output,
                module: false,
              };
            });
        },
      };

      const context = new Rstest(
        {
          cwd: tempRoot,
          command: 'list',
          embedded: true,
          projects: [],
        },
        {
          root: tempRoot,
          include: ['example.test.ts'],
          plugins: [modifyEnvironmentPlugin],
        },
      );

      const result = await listTests(context, {});
      await result.close();

      expect(collectedEnvironmentModule).toMatchObject({
        name: 'jsdom',
        packageName: 'jsdom',
        resolvedPath: realpathSync(join(packageRoot, 'index.js')),
      });
      expect(collectedEnvironmentModule?.bundlePath).toBeUndefined();
    });
  });

  it('should skip list environment preparation for projects without test entries', async () => {
    await withTempDir('rstest-list-empty-env-', async (tempRoot) => {
      const context = new Rstest(
        {
          cwd: tempRoot,
          command: 'list',
          embedded: true,
          projects: [],
        },
        {
          root: tempRoot,
          include: ['missing/**/*.test.ts'],
          testEnvironment: {
            name: 'jsdom',
            prebundle: true,
          },
        },
      );

      const result = await listTests(context, {});
      await result.close();
      const { list } = result;
      expect(list).toEqual([]);

      expect(poolCreateCount).toBe(0);
    });
  });

  it('should close the list pool when collecting tests fails', async () => {
    await withTempDir('rstest-list-cleanup-', async (tempRoot) => {
      try {
        writeFileSync(join(tempRoot, 'example.test.ts'), 'export {};\n');
        const context = new Rstest(
          {
            cwd: tempRoot,
            command: 'list',
            embedded: true,
            projects: [],
          },
          {
            root: tempRoot,
            include: ['example.test.ts'],
          },
        );

        poolCollectError = new Error('collect failed');

        await expect(listTests(context, {})).rejects.toThrow('collect failed');
        expect(poolCloseCount).toBe(1);
      } finally {
        poolCollectError = undefined;
      }
    });
  });

  it('should expose merged global and project config snapshots', async () => {
    const sequencer = (paths: string[]) => paths.reverse();
    const getterIncludes = new Map<string, string[]>();
    const getterOutput = new Map<
      string,
      { distPath: string | undefined; module: boolean | undefined }
    >();
    const getterPoolTypes = new Map<string, string | undefined>();
    const getterGlobalConfig = new Map<
      string,
      {
        forceRerunTriggers: string[] | undefined;
        onlyFailures: boolean | undefined;
        passWithNoTests: boolean | undefined;
        performance: unknown;
        sequence: ResolvedRstestConfig['sequence'];
        shard: { count: number; index: number } | undefined;
        silent: boolean | 'passed-only' | undefined;
        teardownTimeout: number | undefined;
        update: boolean | undefined;
      }
    >();
    const callbackIncludes = new Map<string, string[] | undefined>();
    const createModifyRstestConfigPlugin = (
      include: string,
    ): RsbuildPlugin => ({
      name: `modify-rstest-config-${include}`,
      setup(api) {
        const rstestApi = api.useExposed<RstestExposeAPI>('rstest');

        const configSnapshot = rstestApi?.getRstestConfig();
        getterIncludes.set(include, [...(configSnapshot?.include || [])]);
        getterOutput.set(include, {
          distPath:
            typeof configSnapshot?.output?.distPath === 'string'
              ? configSnapshot.output.distPath
              : configSnapshot?.output?.distPath?.root,
          module: configSnapshot?.output?.module,
        });
        const pool = configSnapshot?.pool;
        getterPoolTypes.set(
          include,
          typeof pool === 'string' ? pool : pool?.type,
        );
        getterGlobalConfig.set(include, {
          forceRerunTriggers: configSnapshot?.forceRerunTriggers,
          onlyFailures: configSnapshot?.onlyFailures,
          passWithNoTests: configSnapshot?.passWithNoTests,
          performance: configSnapshot?.performance,
          sequence: configSnapshot?.sequence,
          shard: configSnapshot?.shard,
          silent: configSnapshot?.silent,
          teardownTimeout: configSnapshot?.teardownTimeout,
          update: configSnapshot?.update,
        });
        configSnapshot?.include?.push('mutated-snapshot');

        rstestApi?.modifyRstestConfig((config) => {
          callbackIncludes.set(include, config.include);
          config.include = [include];
        });
      },
    });

    const projectA = {
      name: 'project-a',
      rootPath,
      environmentName: 'project-a',
      normalizedConfig: {
        include: ['original-a'],
        sequence: { hooks: 'list', setupFiles: 'parallel' },
        forceRerunTriggers: ['project-a.config.ts'],
        onlyFailures: false,
        plugins: [createModifyRstestConfigPlugin('from-project-a')],
        passWithNoTests: false,
        resolve: {},
        source: {},
        output: { module: false },
        silent: false,
        teardownTimeout: 10_000,
        tools: {},
        update: false,
        testEnvironment: {
          name: 'node',
        },
        browser: { enabled: false },
      },
    };
    const projectB = {
      name: 'project-b',
      rootPath,
      environmentName: 'project-b',
      normalizedConfig: {
        include: ['original-b'],
        sequence: { hooks: 'stack', setupFiles: 'list' },
        forceRerunTriggers: ['project-b.config.ts'],
        onlyFailures: false,
        plugins: [createModifyRstestConfigPlugin('from-project-b')],
        passWithNoTests: false,
        resolve: {},
        source: {},
        output: { module: true },
        silent: true,
        teardownTimeout: 10_000,
        tools: {},
        update: false,
        testEnvironment: {
          name: 'node',
        },
        browser: { enabled: false },
      },
    };

    const context = {
      rootPath,
      command: 'run',
      originalConfig: {},
      normalizedConfig: {
        root: rootPath,
        name: 'test',
        forceRerunTriggers: ['root.config.ts'],
        include: ['global-original'],
        onlyFailures: true,
        sequence: { hooks: 'stack', setupFiles: 'list', sequencer },
        passWithNoTests: true,
        performance: { buildCache: false },
        shard: { count: 2, index: 1 },
        silent: 'passed-only',
        teardownTimeout: 500,
        update: true,
        output: {
          distPath: {
            root: TEMP_RSTEST_OUTPUT_DIR,
          },
        },
        pool: { type: 'threads' },
      },
      projects: [projectA, projectB],
    } as unknown as InternalContext;

    const rsbuildInstance = await prepareRsbuild({
      context,
      globTestSourceEntries: async () => ({}),
      setupFileState: createSetupFileState(),
    });

    await rsbuildInstance.initConfigs();

    expect(getterIncludes.get('from-project-a')).toEqual(['original-a']);
    expect(getterIncludes.get('from-project-b')).toEqual(['original-b']);
    expect(getterPoolTypes.get('from-project-a')).toBe('threads');
    expect(getterPoolTypes.get('from-project-b')).toBe('threads');
    expect(getterGlobalConfig.get('from-project-a')).toEqual({
      forceRerunTriggers: ['root.config.ts', 'project-a.config.ts'],
      onlyFailures: true,
      passWithNoTests: true,
      performance: undefined,
      sequence: { hooks: 'list', setupFiles: 'parallel', sequencer },
      shard: { count: 2, index: 1 },
      silent: false,
      teardownTimeout: 500,
      update: true,
    });
    expect(getterGlobalConfig.get('from-project-b')).toEqual({
      forceRerunTriggers: ['root.config.ts', 'project-b.config.ts'],
      onlyFailures: true,
      passWithNoTests: true,
      performance: undefined,
      sequence: { hooks: 'stack', setupFiles: 'list', sequencer },
      shard: { count: 2, index: 1 },
      silent: true,
      teardownTimeout: 500,
      update: true,
    });
    expect(getterOutput.get('from-project-a')).toEqual({
      distPath: TEMP_RSTEST_OUTPUT_DIR,
      module: false,
    });
    expect(getterOutput.get('from-project-b')).toEqual({
      distPath: TEMP_RSTEST_OUTPUT_DIR,
      module: true,
    });
    expect(callbackIncludes.get('from-project-a')).toEqual(['original-a']);
    expect(callbackIncludes.get('from-project-b')).toEqual(['original-b']);
    expect(context.normalizedConfig.include).toEqual(['global-original']);
    expect(projectA.normalizedConfig.include).toEqual(['from-project-a']);
    expect(projectB.normalizedConfig.include).toEqual(['from-project-b']);
  });

  it('should preserve opaque values in exposed config', async () => {
    class ProviderOption {
      #value = 'original';

      getValue() {
        return this.#value;
      }
    }

    const providerOption = new ProviderOption();
    const providerCallback = () => 'original';
    const providerPromise = Promise.resolve('original');
    const providerUrl = new URL('https://rstest.rs/guide');
    const providerBytes = new Uint8Array([1, 2, 3]);
    const testNamePattern = /original/g;
    type ProviderOptions = {
      bytes: Uint8Array;
      callback: typeof providerCallback;
      option: ProviderOption;
      promise: Promise<string>;
      url: URL;
    };
    let exposedProviderOptions: ProviderOptions | undefined;
    let exposedBundlePattern: RegExp | string | undefined;
    const readConfigPlugin: RsbuildPlugin = {
      name: 'read-opaque-rstest-config',
      setup(api) {
        const snapshot = api
          .useExposed<RstestExposeAPI>('rstest')
          ?.getRstestConfig();
        exposedProviderOptions = snapshot?.browser
          ?.providerOptions as ProviderOptions;
        exposedBundlePattern = Array.isArray(
          snapshot?.output?.bundleDependencies,
        )
          ? snapshot.output.bundleDependencies[0]
          : undefined;
      },
    };
    const project = {
      name: 'browser-project',
      rootPath,
      environmentName: 'browser-project',
      outputModule: false,
      _globalSetups: false,
      normalizedConfig: {
        forceRerunTriggers: [],
        include: ['original.test.ts'],
        plugins: [readConfigPlugin],
        resolve: {},
        source: {},
        output: { bundleDependencies: [testNamePattern] },
        tools: {},
        testEnvironment: { name: 'node' },
        browser: {
          enabled: false,
          providerOptions: {
            bytes: providerBytes,
            callback: providerCallback,
            option: providerOption,
            promise: providerPromise,
            url: providerUrl,
          },
        },
      },
    };
    const context = {
      rootPath,
      command: 'run',
      originalConfig: {},
      normalizedConfig: {
        forceRerunTriggers: [],
        sequence: { hooks: 'stack', setupFiles: 'list' },
        output: { distPath: { root: TEMP_RSTEST_OUTPUT_DIR } },
        pool: { execArgv: [], type: 'forks' },
      },
      projects: [project],
    } as unknown as InternalContext;
    const rsbuildInstance = await prepareRsbuild({
      context,
      globTestSourceEntries: async () => ({}),
      setupFileState: createSetupFileState(),
    });

    await rsbuildInstance.initConfigs();

    expect(exposedBundlePattern).toBe(testNamePattern);
    expect(exposedProviderOptions?.option).toBe(providerOption);
    expect(exposedProviderOptions?.option.getValue()).toBe('original');
    expect(exposedProviderOptions?.callback).toBe(providerCallback);
    expect(exposedProviderOptions?.callback()).toBe('original');
    expect(exposedProviderOptions?.promise).toBe(providerPromise);
    await expect(exposedProviderOptions?.promise).resolves.toBe('original');
    expect(exposedProviderOptions?.url).toBe(providerUrl);
    expect(exposedProviderOptions?.url.href).toBe('https://rstest.rs/guide');
    expect(exposedProviderOptions?.bytes).toBe(providerBytes);
    expect(exposedProviderOptions?.bytes.byteLength).toBe(3);
  });

  it('should apply modified rstest config before generating rsbuild config', async () => {
    const modifyRstestConfigPlugin: RsbuildPlugin = {
      name: 'modify-rstest-config-before-rsbuild-config',
      setup(api) {
        const rstestApi = api.useExposed<RstestExposeAPI>('rstest');

        rstestApi?.modifyRstestConfig((config) => {
          config.include = ['**/*.modified.test.ts'];
          config.testEnvironment = {
            name: 'jsdom',
          };
          config.resolve = {
            ...config.resolve,
            alias: {
              ...(config.resolve?.alias || {}),
              '@modified': '/virtual/modified',
            },
          };
          config.source = {
            ...config.source,
            define: {
              ...(config.source?.define || {}),
              __RSTEST_MODIFIED__: JSON.stringify('yes'),
            },
          };
        });
      },
    };

    const project = {
      name: 'test',
      rootPath,
      environmentName: 'test',
      outputModule: false,
      _globalSetups: false,
      normalizedConfig: {
        include: ['original.test.ts'],
        plugins: [modifyRstestConfigPlugin],
        resolve: {},
        source: {},
        output: {},
        tools: {},
        testEnvironment: {
          name: 'node',
        },
        browser: { enabled: false },
      },
    };

    const rsbuildInstance = await prepareRsbuild({
      context: {
        rootPath,
        command: 'run',
        normalizedConfig: {
          root: rootPath,
          name: 'test',
          output: {
            distPath: {
              root: TEMP_RSTEST_OUTPUT_DIR,
            },
          },
          pool: { type: 'forks' },
        },
        projects: [project],
      } as unknown as InternalContext,
      globTestSourceEntries: async () => ({}),
      setupFileState: createSetupFileState(),
    });

    const {
      origin: { bundlerConfigs },
    } = await rsbuildInstance.inspectConfig();

    expect(project.normalizedConfig.include).toEqual(['**/*.modified.test.ts']);
    expect(project.normalizedConfig.testEnvironment.name).toBe('jsdom');
    expect(bundlerConfigs[0]?.resolve?.alias).toMatchObject({
      '@modified': '/virtual/modified',
    });
    expect(bundlerConfigs[0]?.resolve?.conditionNames).toContain('browser');
    expect(JSON.stringify(bundlerConfigs[0]?.plugins)).toContain(
      '__RSTEST_MODIFIED__',
    );
  });

  it('should disable output modules when modifyRstestConfig enables federation', async () => {
    const enableFederationPlugin: RsbuildPlugin = {
      name: 'enable-rstest-federation',
      setup(api) {
        api
          .useExposed<RstestExposeAPI>('rstest')
          ?.modifyRstestConfig((config) => {
            config.federation = true;
          });
      },
    };

    const project = {
      name: 'test',
      rootPath,
      environmentName: 'test',
      outputModule: true,
      normalizedConfig: {
        federation: false,
        plugins: [enableFederationPlugin],
        resolve: {},
        source: {},
        output: {},
        tools: {},
        testEnvironment: {
          name: 'node',
        },
        browser: { enabled: false },
      },
    };

    const rsbuildInstance = await prepareRsbuild({
      context: {
        rootPath,
        command: 'run',
        normalizedConfig: {
          root: rootPath,
          name: 'test',
          output: {
            distPath: {
              root: TEMP_RSTEST_OUTPUT_DIR,
            },
          },
          pool: { type: 'forks' },
        },
        projects: [project],
      } as unknown as InternalContext,
      globTestSourceEntries: async () => ({}),
      setupFileState: createSetupFileState(),
    });

    await rsbuildInstance.initConfigs();

    expect(project.normalizedConfig.federation).toBe(true);
    expect(project.outputModule).toBe(false);
  });

  it('restores federation config in place after a failed globalSetup compile', async () => {
    await withTempDir('rstest-browser-global-setup-', async (root) => {
      const globalSetupPath = join(root, 'globalSetup.ts');
      writeFileSync(globalSetupPath, 'export default () => {};\n');
      const context = new Rstest(
        { cwd: root, command: 'run', embedded: true, projects: [] },
        {
          root,
          browser: { enabled: true, provider: 'playwright' },
          globalSetup: [globalSetupPath],
          federation: false,
          output: { module: true },
          plugins: [
            {
              name: 'reject-stage-config',
              setup(api) {
                api
                  .useExposed<RstestExposeAPI>('rstest')
                  ?.modifyRstestConfig((config) => {
                    config.federation = true;
                  });
                api.modifyEnvironmentConfig(() => {
                  expect(project.normalizedConfig.federation).toBe(true);
                  expect(project.outputModule).toBe(false);
                  throw new Error(
                    'Stage compile failed after applying callbacks',
                  );
                });
              },
            } satisfies RsbuildPlugin,
          ],
        },
      );
      const project = context.projects[0]!;

      await expect(
        runBrowserGlobalSetupStage(context, [project], {
          entriesCache: new Map([
            [
              project.environmentName,
              { entries: { test: join(root, 'test.ts') } },
            ],
          ]),
        }),
      ).rejects.toThrow('Stage compile failed after applying callbacks');

      expect(project.normalizedConfig.federation).toBe(false);
      expect(project.outputModule).toBe(true);
    });
  });

  it('should force require-based chunk loading for federation projects', async () => {
    // Stand-in for @module-federation/rstest >= 2.9.0's node preset: it
    // appends a `tools.rspack` patcher via a post-ordered
    // `modifyEnvironmentConfig` merge — running after rstest's own
    // `tools.rspack` — that sets `target: 'async-node'` AND explicitly
    // writes `output.chunkLoading = 'async-node'` (earlier versions only
    // set the target). rstest cannot win that battle at config level, so
    // it enforces `require` through a compiler-level plugin whose `apply`
    // runs after every config hook.
    const asyncNodeTargetPlugin: RsbuildPlugin = {
      name: 'federation-like-async-node-target',
      setup(api) {
        api.modifyEnvironmentConfig({
          order: 'post',
          handler: (config, { mergeEnvironmentConfig }) =>
            mergeEnvironmentConfig(config, {
              tools: {
                rspack: (rspackConfig) => {
                  rspackConfig.target = 'async-node';
                  rspackConfig.output ??= {};
                  rspackConfig.output.chunkLoading = 'async-node';
                },
              },
            }),
        });
      },
    };

    const project = {
      name: 'test',
      rootPath,
      environmentName: 'test',
      outputModule: false,
      normalizedConfig: {
        federation: true,
        plugins: [asyncNodeTargetPlugin],
        resolve: {},
        source: {},
        output: {},
        tools: {},
        testEnvironment: {
          name: 'node',
        },
        browser: { enabled: false },
      },
    };

    const rsbuildInstance = await prepareRsbuild({
      context: {
        rootPath,
        command: 'run',
        normalizedConfig: {
          root: rootPath,
          name: 'test',
          output: {
            distPath: {
              root: TEMP_RSTEST_OUTPUT_DIR,
            },
          },
          pool: { type: 'forks' },
        },
        projects: [project],
      } as unknown as InternalContext,
      globTestSourceEntries: async () => ({}),
      setupFileState: createSetupFileState(),
    });

    const configs = await rsbuildInstance.initConfigs();

    expect(configs[0]!.target).toBe('async-node');
    // The adversarial post hook won the config-level battle, as the real
    // federation plugin does...
    expect(configs[0]!.output?.chunkLoading).toBe('async-node');
    // ...so the enforcement lives in a compiler-level plugin: its `apply`
    // runs after every config hook and re-asserts `require`.
    const enforcementPlugin = configs[0]!.plugins?.find(
      (plugin) =>
        plugin &&
        typeof plugin === 'object' &&
        'name' in plugin &&
        plugin.name === 'RstestFederationRequireChunkLoading',
    );
    expect(enforcementPlugin).toBeDefined();
    const compiler = { options: { output: { chunkLoading: 'async-node' } } };
    (enforcementPlugin as { apply: (c: unknown) => void }).apply(compiler);
    expect(compiler.options.output.chunkLoading).toBe('require');
    // `chunkFormat` is deliberately left to rspack's target derivation
    // (`'commonjs'` for node targets); the federation e2e suite is the
    // behavioral pin for the emitted chunk format.
    expect(configs[0]!.output?.chunkFormat).toBeUndefined();
  });

  it('should preserve an explicit externalsType in vmThreads', async () => {
    const project = {
      name: 'test',
      rootPath,
      environmentName: 'test',
      outputModule: false,
      normalizedConfig: {
        resolve: {},
        source: {},
        output: {},
        tools: {
          rspack: {
            externalsType: 'commonjs',
          },
        },
        pool: { type: 'vmThreads' },
        testEnvironment: {
          name: 'node',
        },
        browser: { enabled: false },
      },
    };

    const rsbuildInstance = await prepareRsbuild({
      context: {
        rootPath,
        command: 'run',
        normalizedConfig: {
          root: rootPath,
          name: 'test',
          output: {
            distPath: {
              root: TEMP_RSTEST_OUTPUT_DIR,
            },
          },
          pool: { type: 'vmThreads' },
        },
        projects: [project],
      } as unknown as InternalContext,
      globTestSourceEntries: async () => ({}),
      setupFileState: createSetupFileState(),
    });

    const {
      origin: { bundlerConfigs },
    } = await rsbuildInstance.inspectConfig();

    expect(bundlerConfigs[0]?.externalsType).toBe('commonjs');
  });

  it('should not allow modifyRstestConfig to switch browser mode', async () => {
    const modifyBrowserModePlugin: RsbuildPlugin = {
      name: 'modify-rstest-browser-mode',
      setup(api) {
        const rstestApi = api.useExposed<RstestExposeAPI>('rstest');

        rstestApi?.modifyRstestConfig((config) => {
          config.browser = {
            ...config.browser,
            provider: 'playwright',
            enabled: true,
          };
        });
      },
    };

    const rsbuildInstance = await prepareRsbuild({
      context: {
        rootPath,
        command: 'run',
        normalizedConfig: {
          root: rootPath,
          name: 'test',
          output: {
            distPath: {
              root: TEMP_RSTEST_OUTPUT_DIR,
            },
          },
          pool: { type: 'forks' },
        },
        projects: [
          {
            name: 'test',
            rootPath,
            environmentName: 'test',
            normalizedConfig: {
              include: ['original.test.ts'],
              plugins: [modifyBrowserModePlugin],
              resolve: {},
              source: {},
              output: {},
              tools: {},
              testEnvironment: {
                name: 'node',
              },
              browser: { enabled: false },
            },
          },
        ],
      } as unknown as InternalContext,
      globTestSourceEntries: async () => ({}),
      setupFileState: createSetupFileState(),
    });

    await expect(rsbuildInstance.initConfigs()).rejects.toThrow(
      'Cannot modify `browser.enabled` in `modifyRstestConfig`',
    );
  });

  it('should keep normalized rstest config after modifyRstestConfig returns partial config', async () => {
    await withTempDir('rstest-partial-config-', async (tempRoot) => {
      writeFileSync(join(tempRoot, 'setup.ts'), 'export {};\n');
      writeFileSync(join(tempRoot, 'globalSetup.ts'), 'export {};\n');

      const modifyRstestConfigPlugin: RsbuildPlugin = {
        name: 'modify-rstest-config-partial-return',
        setup(api) {
          const rstestApi = api.useExposed<RstestExposeAPI>('rstest');

          rstestApi?.modifyRstestConfig(() => ({
            include: ['**/*.partial.test.ts'],
            exclude: ['**/ignored.test.ts'],
            setupFiles: ['./setup.ts'],
            globalSetup: ['./globalSetup.ts'],
            includeSource: ['./new-src.ts'],
            testEnvironment: 'jsdom',
            root: tempRoot,
            output: {
              module: false,
            },
          }));
        },
      };

      const project = {
        name: 'test',
        rootPath,
        environmentName: 'test',
        outputModule: false,
        _globalSetups: false,
        normalizedConfig: {
          include: ['original.test.ts'],
          exclude: {
            patterns: ['**/original-ignored.test.ts'],
            override: false,
          },
          includeSource: ['original-src.ts'],
          setupFiles: ['original-setup.ts'],
          globalSetup: ['original-globalSetup.ts'],
          plugins: [modifyRstestConfigPlugin],
          resolve: {},
          source: {},
          output: {},
          tools: {},
          testEnvironment: {
            name: 'node',
          },
          browser: { enabled: false },
        },
      };

      const rsbuildInstance = await prepareRsbuild({
        context: {
          rootPath,
          command: 'run',
          normalizedConfig: {
            root: rootPath,
            name: 'test',
            output: {
              distPath: {
                root: TEMP_RSTEST_OUTPUT_DIR,
              },
            },
            pool: { type: 'forks' },
          },
          projects: [project],
        } as unknown as InternalContext,
        globTestSourceEntries: async () => ({}),
        setupFileState: createSetupFileState(),
      });

      await rsbuildInstance.initConfigs();

      expect(project.normalizedConfig.include).toEqual([
        '**/*.partial.test.ts',
      ]);
      expect(project.rootPath).toBe(tempRoot);
      expect(project.outputModule).toBe(false);
      expect(project.normalizedConfig.browser.enabled).toBe(false);
      expect(project.normalizedConfig.exclude).toEqual({
        patterns: [
          '**/original-ignored.test.ts',
          '**/ignored.test.ts',
          expect.stringContaining(TEMP_RSTEST_OUTPUT_DIR),
        ],
        override: false,
      });
      expect(project.normalizedConfig.setupFiles).toEqual(['./setup.ts']);
      expect(project.normalizedConfig.globalSetup).toEqual([
        './globalSetup.ts',
      ]);
      expect(project.normalizedConfig.includeSource).toEqual(['./new-src.ts']);
      expect(project.normalizedConfig.testEnvironment).toEqual({
        name: 'jsdom',
      });
    });
  });

  it('should derive setup file maps after modifyRstestConfig is applied', async () => {
    await withTempDir('rstest-setup-maps-', async (tempRoot) => {
      writeFileSync(join(tempRoot, 'setup.ts'), 'export {};\n');
      writeFileSync(join(tempRoot, 'globalSetup.ts'), 'export {};\n');

      const modifySetupPlugin: RsbuildPlugin = {
        name: 'modify-rstest-setup-files',
        setup(api) {
          const rstestApi = api.useExposed<RstestExposeAPI>('rstest');

          rstestApi?.modifyRstestConfig((config) => {
            config.root = tempRoot;
            config.setupFiles = ['./setup.ts'];
            config.globalSetup = ['./globalSetup.ts'];
          });
        },
      };

      const setupFileState = createSetupFileState();

      const rsbuildInstance = await prepareRsbuild({
        context: {
          rootPath,
          command: 'run',
          normalizedConfig: {
            root: rootPath,
            name: 'test',
            output: {
              distPath: {
                root: TEMP_RSTEST_OUTPUT_DIR,
              },
            },
            pool: { type: 'forks' },
          },
          projects: [
            {
              name: 'test',
              rootPath,
              environmentName: 'test',
              normalizedConfig: {
                root: rootPath,
                setupFiles: [],
                globalSetup: [],
                plugins: [modifySetupPlugin],
                resolve: {},
                source: {},
                output: {},
                tools: {},
                testEnvironment: {
                  name: 'node',
                },
                browser: { enabled: false },
              },
            },
          ],
        } as unknown as InternalContext,
        globTestSourceEntries: async () => ({}),
        setupFileState,
      });

      expect(setupFileState.setupFiles).toEqual({});
      expect(setupFileState.globalSetupFiles).toEqual({});

      await rsbuildInstance.initConfigs();

      expect(setupFileState.setupFiles.test).toEqual({
        'setup~ts': join(tempRoot, 'setup.ts'),
      });
      expect(setupFileState.globalSetupFiles.test).toEqual({
        'globalSetup~ts': join(tempRoot, 'globalSetup.ts'),
      });
    });
  });

  it('should preserve normalized defaults after modifyRstestConfig mutates public config shape', async () => {
    const modifyRstestConfigPlugin: RsbuildPlugin = {
      name: 'modify-rstest-config-public-mutation',
      setup(api) {
        const rstestApi = api.useExposed<RstestExposeAPI>('rstest');

        rstestApi?.modifyRstestConfig((config) => {
          config.exclude = ['**/ignored.test.ts'];
          config.output = { module: false };
          config.root = './fixtures';
        });
      },
    };

    const project = {
      name: 'test',
      rootPath,
      environmentName: 'test',
      outputModule: false,
      _globalSetups: false,
      normalizedConfig: {
        root: rootPath,
        include: ['original.test.ts'],
        exclude: {
          patterns: ['**/node_modules/**', '**/dist/**'],
          override: false,
        },
        setupFiles: [],
        globalSetup: [],
        plugins: [modifyRstestConfigPlugin],
        resolve: {},
        source: {},
        output: {
          distPath: {
            root: TEMP_RSTEST_OUTPUT_DIR,
          },
        },
        tools: {},
        coverage: {
          enabled: false,
          exclude: ['**/node_modules/**'],
          provider: 'istanbul',
          reporters: ['text'],
          reportsDirectory: join(rootPath, 'coverage'),
          clean: true,
          reportOnFailure: false,
          allowExternal: false,
        },
        pool: { type: 'forks' },
        testEnvironment: {
          name: 'node',
        },
        browser: { enabled: false },
      },
    };

    const rsbuildInstance = await prepareRsbuild({
      context: {
        rootPath,
        command: 'run',
        normalizedConfig: {
          root: rootPath,
          name: 'test',
          output: {
            distPath: {
              root: TEMP_RSTEST_OUTPUT_DIR,
            },
          },
          coverage: project.normalizedConfig.coverage,
          isolate: true,
          pool: { type: 'forks' },
        },
        projects: [project],
      } as unknown as InternalContext,
      globTestSourceEntries: async () => ({}),
      setupFileState: createSetupFileState(),
    });

    await rsbuildInstance.initConfigs();

    expect(project.normalizedConfig.exclude).toEqual({
      patterns: [
        '**/node_modules/**',
        '**/dist/**',
        '**/ignored.test.ts',
        expect.stringContaining(TEMP_RSTEST_OUTPUT_DIR),
      ],
      override: false,
    });
    expect(project.rootPath).toBe(join(rootPath, 'fixtures'));
    expect(project.outputModule).toBe(false);
    expect(project.normalizedConfig.output?.distPath).toEqual({
      root: TEMP_RSTEST_OUTPUT_DIR,
    });
  });

  it('should replace arrays when modifyRstestConfig mutates public config arrays', async () => {
    await withTempDir('rstest-array-mutation-', async (tempRoot) => {
      for (const file of [
        'base-setup.ts',
        'extra-setup.ts',
        'base-global.ts',
        'extra-global.ts',
      ]) {
        writeFileSync(join(tempRoot, file), 'export {};\n');
      }

      const modifyRstestConfigPlugin: RsbuildPlugin = {
        name: 'modify-rstest-config-array-mutation',
        setup(api) {
          const rstestApi = api.useExposed<RstestExposeAPI>('rstest');

          rstestApi?.modifyRstestConfig((config) => {
            config.setupFiles = [
              ...castArray(config.setupFiles),
              'extra-setup.ts',
            ];
            config.globalSetup = [
              ...castArray(config.globalSetup),
              'extra-global.ts',
            ];
            config.include = [...castArray(config.include), 'extra.test.ts'];
          });
        },
      };

      const project = {
        name: 'test',
        rootPath: tempRoot,
        environmentName: 'test',
        outputModule: false,
        _globalSetups: false,
        normalizedConfig: {
          root: tempRoot,
          include: ['base.test.ts'],
          exclude: {
            patterns: ['**/node_modules/**'],
            override: false,
          },
          setupFiles: ['base-setup.ts'],
          globalSetup: ['base-global.ts'],
          plugins: [modifyRstestConfigPlugin],
          resolve: {},
          source: {},
          output: {
            distPath: {
              root: TEMP_RSTEST_OUTPUT_DIR,
            },
          },
          tools: {},
          testEnvironment: {
            name: 'node',
          },
          browser: { enabled: false },
        },
      };

      const rsbuildInstance = await prepareRsbuild({
        context: {
          rootPath: tempRoot,
          command: 'run',
          normalizedConfig: {
            root: tempRoot,
            name: 'test',
            output: {
              distPath: {
                root: TEMP_RSTEST_OUTPUT_DIR,
              },
            },
            pool: { type: 'forks' },
          },
          projects: [project],
        } as unknown as InternalContext,
        globTestSourceEntries: async () => ({}),
        setupFileState: createSetupFileState(),
      });

      await rsbuildInstance.initConfigs();

      expect(project.normalizedConfig.setupFiles).toEqual([
        'base-setup.ts',
        'extra-setup.ts',
      ]);
      expect(project.normalizedConfig.globalSetup).toEqual([
        'base-global.ts',
        'extra-global.ts',
      ]);
      expect(project.normalizedConfig.include).toEqual([
        'base.test.ts',
        'extra.test.ts',
      ]);
    });
  });

  it('should expand root placeholders after modifyRstestConfig changes path fields', async () => {
    await withTempDir('rstest-root-placeholder-', async (tempRoot) => {
      for (const file of ['setup.ts', 'globalSetup.ts']) {
        writeFileSync(join(tempRoot, file), 'export {}\n');
      }

      const modifyRstestConfigPlugin: RsbuildPlugin = {
        name: 'modify-rstest-config-root-placeholders',
        setup(api) {
          const rstestApi = api.useExposed<RstestExposeAPI>('rstest');

          rstestApi?.modifyRstestConfig(() => ({
            include: ['<rootDir>/src/**/*.test.ts'],
            exclude: ['<rootDir>/src/ignored.test.ts'],
            setupFiles: ['<rootDir>/setup.ts'],
            globalSetup: ['<rootDir>/globalSetup.ts'],
            includeSource: ['<rootDir>/src/**/*.ts'],
          }));
        },
      };

      const project = {
        name: 'test',
        rootPath: tempRoot,
        environmentName: 'test',
        outputModule: false,
        _globalSetups: false,
        normalizedConfig: {
          root: tempRoot,
          include: ['base.test.ts'],
          exclude: {
            patterns: ['**/node_modules/**'],
            override: false,
          },
          setupFiles: [],
          globalSetup: [],
          includeSource: [],
          plugins: [modifyRstestConfigPlugin],
          resolve: {},
          source: {},
          output: {
            distPath: {
              root: TEMP_RSTEST_OUTPUT_DIR,
            },
          },
          tools: {},
          testEnvironment: {
            name: 'node',
          },
          browser: { enabled: false },
        },
      };

      const setupFileState = createSetupFileState();
      const rsbuildInstance = await prepareRsbuild({
        context: {
          rootPath: tempRoot,
          command: 'run',
          normalizedConfig: {
            root: tempRoot,
            name: 'test',
            output: {
              distPath: {
                root: TEMP_RSTEST_OUTPUT_DIR,
              },
            },
            pool: { type: 'forks' },
          },
          projects: [project],
        } as unknown as InternalContext,
        globTestSourceEntries: async () => ({}),
        setupFileState,
      });

      await rsbuildInstance.initConfigs();

      expect(project.normalizedConfig.include).toEqual([
        join(tempRoot, 'src/**/*.test.ts'),
      ]);
      expect(project.normalizedConfig.exclude.patterns).toEqual([
        '**/node_modules/**',
        join(tempRoot, 'src/ignored.test.ts'),
        expect.stringContaining(TEMP_RSTEST_OUTPUT_DIR),
      ]);
      expect(project.normalizedConfig.setupFiles).toEqual([
        join(tempRoot, 'setup.ts'),
      ]);
      expect(project.normalizedConfig.globalSetup).toEqual([
        join(tempRoot, 'globalSetup.ts'),
      ]);
      expect(project.normalizedConfig.includeSource).toEqual([
        join(tempRoot, 'src/**/*.ts'),
      ]);
      expect(setupFileState.setupFiles.test).toEqual({
        'setup~ts': join(tempRoot, 'setup.ts'),
      });
      expect(setupFileState.globalSetupFiles.test).toEqual({
        'globalSetup~ts': join(tempRoot, 'globalSetup.ts'),
      });
    });
  });

  it('should refresh root-derived fields after modifyRstestConfig changes root', async () => {
    await withTempDir('rstest-root-derived-', async (tempRoot) => {
      const newRoot = join(tempRoot, 'fixture');
      mkdirSync(newRoot, { recursive: true });
      writeFileSync(join(tempRoot, 'tsconfig.json'), '{}\n');
      writeFileSync(join(newRoot, 'tsconfig.json'), '{}\n');

      const modifyRstestConfigPlugin: RsbuildPlugin = {
        name: 'modify-rstest-config-root-derived',
        setup(api) {
          const rstestApi = api.useExposed<RstestExposeAPI>('rstest');

          rstestApi?.modifyRstestConfig((config) => {
            config.root = './fixture';
          });
        },
      };

      const project = {
        name: 'test',
        rootPath: tempRoot,
        environmentName: 'test',
        outputModule: false,
        _globalSetups: false,
        normalizedConfig: {
          root: tempRoot,
          include: ['base.test.ts'],
          exclude: {
            patterns: ['**/node_modules/**', '**/dist/.rstest-temp'],
            override: false,
          },
          setupFiles: [],
          globalSetup: [],
          plugins: [modifyRstestConfigPlugin],
          resolve: {},
          source: {
            tsconfigPath: join(tempRoot, 'tsconfig.json'),
          },
          output: {
            distPath: {
              root: TEMP_RSTEST_OUTPUT_DIR,
            },
          },
          tools: {},
          testEnvironment: {
            name: 'node',
          },
          performance: {
            buildCache: true,
          },
          coverage: {
            enabled: false,
            exclude: [],
            provider: 'v8',
            reporters: ['text'],
            reportsDirectory: join(tempRoot, 'coverage'),
            clean: true,
            reportOnFailure: false,
            allowExternal: false,
          },
          browser: { enabled: false },
        },
      };

      const rsbuildInstance = await prepareRsbuild({
        context: {
          rootPath: tempRoot,
          command: 'run',
          normalizedConfig: {
            root: tempRoot,
            name: 'test',
            output: {
              distPath: {
                root: TEMP_RSTEST_OUTPUT_DIR,
              },
            },
            pool: { type: 'forks' },
          },
          projects: [project],
        } as unknown as InternalContext,
        globTestSourceEntries: async () => ({}),
        setupFileState: createSetupFileState(),
      });

      await rsbuildInstance.initConfigs();

      expect(project.rootPath).toBe(newRoot);
      expect(project.normalizedConfig.source.tsconfigPath).toBe(
        join(newRoot, 'tsconfig.json'),
      );
      expect(project.normalizedConfig.performance?.buildCache).toMatchObject({
        cacheDirectory: join(newRoot, 'node_modules/.cache/rstest-test'),
        buildDependencies: [join(newRoot, 'tsconfig.json')],
      });
      expect(project.normalizedConfig.exclude.patterns).toEqual([
        '**/node_modules/**',
        expect.stringContaining(TEMP_RSTEST_OUTPUT_DIR),
      ]);
    });
  });

  it('should preserve explicit tsconfigPath after modifyRstestConfig changes root', async () => {
    await withTempDir('rstest-root-tsconfig-', async (tempRoot) => {
      const newRoot = join(tempRoot, 'fixture');
      const customTsconfigPath = join(newRoot, 'tsconfig.custom.json');
      mkdirSync(newRoot, { recursive: true });
      writeFileSync(join(tempRoot, 'tsconfig.json'), '{}\n');
      writeFileSync(join(newRoot, 'tsconfig.json'), '{}\n');
      writeFileSync(customTsconfigPath, '{}\n');

      const modifyRstestConfigPlugin: RsbuildPlugin = {
        name: 'modify-rstest-config-root-custom-tsconfig',
        setup(api) {
          const rstestApi = api.useExposed<RstestExposeAPI>('rstest');

          rstestApi?.modifyRstestConfig((config) => {
            config.root = './fixture';
            config.source = {
              tsconfigPath: customTsconfigPath,
            };
          });
        },
      };

      const project = {
        name: 'test',
        rootPath: tempRoot,
        environmentName: 'test',
        outputModule: false,
        _globalSetups: false,
        normalizedConfig: {
          root: tempRoot,
          include: ['base.test.ts'],
          exclude: {
            patterns: ['**/node_modules/**'],
            override: false,
          },
          setupFiles: [],
          globalSetup: [],
          plugins: [modifyRstestConfigPlugin],
          resolve: {},
          source: {
            tsconfigPath: join(tempRoot, 'tsconfig.json'),
          },
          output: {
            distPath: {
              root: TEMP_RSTEST_OUTPUT_DIR,
            },
          },
          tools: {},
          testEnvironment: {
            name: 'node',
          },
          performance: {
            buildCache: true,
          },
          coverage: {
            enabled: false,
            exclude: [],
            provider: 'v8',
            reporters: ['text'],
            reportsDirectory: join(tempRoot, 'coverage'),
            clean: true,
            reportOnFailure: false,
            allowExternal: false,
          },
          browser: { enabled: false },
        },
      };

      const rsbuildInstance = await prepareRsbuild({
        context: {
          rootPath: tempRoot,
          command: 'run',
          normalizedConfig: {
            root: tempRoot,
            name: 'test',
            output: {
              distPath: {
                root: TEMP_RSTEST_OUTPUT_DIR,
              },
            },
            pool: { type: 'forks' },
          },
          projects: [project],
        } as unknown as InternalContext,
        globTestSourceEntries: async () => ({}),
        setupFileState: createSetupFileState(),
      });

      await rsbuildInstance.initConfigs();

      expect(project.rootPath).toBe(newRoot);
      expect(project.normalizedConfig.source.tsconfigPath).toBe(
        customTsconfigPath,
      );
      expect(project.normalizedConfig.performance?.buildCache).toMatchObject({
        cacheDirectory: join(newRoot, 'node_modules/.cache/rstest-test'),
        buildDependencies: [customTsconfigPath],
      });
    });
  });

  it('should normalize relative tsconfigPath after modifyRstestConfig changes source', async () => {
    await withTempDir('rstest-relative-tsconfig-', async (tempRoot) => {
      const customTsconfigPath = join(tempRoot, 'tsconfig.custom.json');
      writeFileSync(join(tempRoot, 'tsconfig.json'), '{}\n');
      writeFileSync(customTsconfigPath, '{}\n');

      const modifyRstestConfigPlugin: RsbuildPlugin = {
        name: 'modify-rstest-config-relative-tsconfig',
        setup(api) {
          const rstestApi = api.useExposed<RstestExposeAPI>('rstest');

          rstestApi?.modifyRstestConfig((config) => {
            config.source = {
              tsconfigPath: './tsconfig.custom.json',
            };
          });
        },
      };

      const project = {
        name: 'test',
        rootPath: tempRoot,
        environmentName: 'test',
        outputModule: false,
        _globalSetups: false,
        normalizedConfig: {
          root: tempRoot,
          include: ['base.test.ts'],
          exclude: {
            patterns: ['**/node_modules/**'],
            override: false,
          },
          setupFiles: [],
          globalSetup: [],
          plugins: [modifyRstestConfigPlugin],
          resolve: {},
          source: {
            tsconfigPath: join(tempRoot, 'tsconfig.json'),
          },
          output: {
            distPath: {
              root: TEMP_RSTEST_OUTPUT_DIR,
            },
          },
          tools: {},
          testEnvironment: {
            name: 'node',
          },
          performance: {
            buildCache: true,
          },
          coverage: {
            enabled: false,
            exclude: [],
            provider: 'v8',
            reporters: ['text'],
            reportsDirectory: join(tempRoot, 'coverage'),
            clean: true,
            reportOnFailure: false,
            allowExternal: false,
          },
          browser: { enabled: false },
        },
      };

      const rsbuildInstance = await prepareRsbuild({
        context: {
          rootPath: tempRoot,
          command: 'run',
          normalizedConfig: {
            root: tempRoot,
            name: 'test',
            output: {
              distPath: {
                root: TEMP_RSTEST_OUTPUT_DIR,
              },
            },
            pool: { type: 'forks' },
          },
          projects: [project],
        } as unknown as InternalContext,
        globTestSourceEntries: async () => ({}),
        setupFileState: createSetupFileState(),
      });

      await rsbuildInstance.initConfigs();

      expect(project.normalizedConfig.source.tsconfigPath).toBe(
        customTsconfigPath,
      );
      expect(project.normalizedConfig.performance?.buildCache).toMatchObject({
        buildDependencies: [customTsconfigPath],
      });
    });
  });

  it.for(['jsdom', 'happy-dom'] as const)(
    'should generate rspack config correctly (%s)',
    async (environment) => {
      const rsbuildInstance = await prepareRsbuild({
        context: {
          rootPath,
          normalizedConfig: {
            root: rootPath,
            name: 'test',
            plugins: [],
            resolve: {},
            source: {},
            output: {
              distPath: {
                root: TEMP_RSTEST_OUTPUT_DIR,
              },
            },
            tools: {},
            testEnvironment: {
              name: environment,
            },
            pool: { type: 'forks' },
          },
          projects: [
            {
              name: 'test',
              rootPath,
              environmentName: 'test',
              normalizedConfig: {
                plugins: [],
                resolve: {},
                source: {},
                output: {},
                tools: {},
                testEnvironment: {
                  name: environment,
                },
                browser: { enabled: false },
              },
            },
          ],
        } as unknown as InternalContext,
        globTestSourceEntries: async () => ({}),
        setupFileState: createSetupFileState(),
      });
      expect(rsbuildInstance).toBeDefined();
      const {
        origin: { bundlerConfigs },
      } = await rsbuildInstance.inspectConfig();

      if (environment === 'jsdom') expect(bundlerConfigs[0]).toMatchSnapshot();
    },
  );

  it('should generate rspack config correctly (node)', async () => {
    const rsbuildInstance = await prepareRsbuild({
      context: {
        rootPath,
        normalizedConfig: {
          root: rootPath,
          name: 'test',
          plugins: [],
          resolve: {},
          source: {},
          output: {
            distPath: {
              root: TEMP_RSTEST_OUTPUT_DIR,
            },
          },
          tools: {},
          testEnvironment: {
            name: 'node',
          },
          isolate: true,
          pool: { type: 'forks' },
        },
        projects: [
          {
            name: 'test',
            rootPath,
            environmentName: 'test',
            normalizedConfig: {
              plugins: [],
              resolve: {},
              source: {},
              output: {},
              tools: {},
              testEnvironment: {
                name: 'node',
              },
              isolate: true,
              browser: { enabled: false },
            },
          },
        ],
      } as unknown as InternalContext,
      globTestSourceEntries: async () => ({}),
      setupFileState: createSetupFileState(),
    });
    expect(rsbuildInstance).toBeDefined();
    const {
      origin: { bundlerConfigs },
    } = await rsbuildInstance.inspectConfig();

    expect(bundlerConfigs[0]?.experiments?.runtimeMode).toBe('rspack');
    expect(bundlerConfigs[0]).toMatchSnapshot();
  });

  it('should generate rspack config correctly with projects', async () => {
    const rsbuildInstance = await prepareRsbuild({
      context: {
        rootPath,
        normalizedConfig: {
          root: rootPath,
          name: 'test',
          pool: { type: 'forks' },
          output: {
            distPath: {
              root: TEMP_RSTEST_OUTPUT_DIR,
            },
          },
        },
        projects: [
          {
            name: 'test',
            rootPath,
            environmentName: 'test',
            normalizedConfig: {
              plugins: [],
              resolve: {},
              source: {},
              output: {},
              tools: {},
              testEnvironment: {
                name: 'jsdom',
              },
              browser: { enabled: false },
            },
          },
          {
            name: 'test-node',
            rootPath,
            environmentName: 'test-node',
            normalizedConfig: {
              plugins: [],
              resolve: {},
              source: {},
              output: {},
              tools: {},
              testEnvironment: {
                name: 'node',
              },
              browser: { enabled: false },
            },
          },
        ],
      } as unknown as InternalContext,
      globTestSourceEntries: async () => ({}),
      setupFileState: createSetupFileState(),
    });
    expect(rsbuildInstance).toBeDefined();
    const {
      origin: { bundlerConfigs },
    } = await rsbuildInstance.inspectConfig();

    expect(bundlerConfigs[0]).toMatchSnapshot();
    expect(bundlerConfigs[1]).toMatchSnapshot();
  });

  it('should respect output.distPath.root in rspack config', async () => {
    const rsbuildInstance = await prepareRsbuild({
      context: {
        rootPath,
        normalizedConfig: {
          root: rootPath,
          name: 'test',
          plugins: [],
          resolve: {},
          source: {},
          output: {
            distPath: {
              root: 'custom/.rstest-temp',
            },
          },
          tools: {},
          testEnvironment: {
            name: 'node',
          },
          isolate: true,
          pool: { type: 'forks' },
        },
        projects: [
          {
            name: 'test',
            rootPath,
            environmentName: 'test',
            normalizedConfig: {
              plugins: [],
              resolve: {},
              source: {},
              tools: {},
              testEnvironment: {
                name: 'node',
              },
              isolate: true,
              browser: { enabled: false },
            },
          },
        ],
      } as unknown as InternalContext,
      globTestSourceEntries: async () => ({}),
      setupFileState: createSetupFileState(),
    });

    const {
      origin: { bundlerConfigs },
    } = await rsbuildInstance.inspectConfig();

    expect(normalize(bundlerConfigs[0]!.output!.path!)).toBe(
      join(rootPath, 'custom/.rstest-temp'),
    );
  });

  it('should use global output.distPath.root for project rspack config', async () => {
    const rsbuildInstance = await prepareRsbuild({
      context: {
        rootPath,
        normalizedConfig: {
          root: rootPath,
          name: 'test',
          plugins: [],
          resolve: {},
          source: {},
          output: {
            distPath: {
              root: 'global/.rstest-temp',
            },
          },
          tools: {},
          testEnvironment: {
            name: 'node',
          },
          isolate: true,
          pool: { type: 'forks' },
        },
        projects: [
          {
            name: 'test',
            rootPath,
            environmentName: 'test',
            normalizedConfig: {
              plugins: [],
              resolve: {},
              source: {},
              output: {
                distPath: {
                  root: 'project/.rstest-temp',
                },
              },
              tools: {},
              testEnvironment: {
                name: 'node',
              },
              isolate: true,
              browser: { enabled: false },
            },
          },
        ],
      } as unknown as InternalContext,
      globTestSourceEntries: async () => ({}),
      setupFileState: createSetupFileState(),
    });

    const {
      origin: { bundlerConfigs },
    } = await rsbuildInstance.inspectConfig();

    expect(normalize(bundlerConfigs[0]!.output!.path!)).toBe(
      join(rootPath, 'global/.rstest-temp'),
    );
  });

  it('should generate swc config correctly with user customize', async () => {
    const rsbuildInstance = await prepareRsbuild({
      context: {
        rootPath,
        normalizedConfig: {
          root: rootPath,
          name: 'test',
          plugins: [],
          resolve: {},
          testEnvironment: {
            name: 'node',
          },
          source: {
            decorators: {
              version: 'legacy',
            },
            include: [/node_modules[\\/]query-string[\\/]/],
          },
          output: {
            distPath: {
              root: TEMP_RSTEST_OUTPUT_DIR,
            },
          },
          tools: {},
          pool: { type: 'forks' },
        },
        projects: [
          {
            name: 'test',
            rootPath,
            environmentName: 'test',
            normalizedConfig: {
              plugins: [],
              resolve: {},
              source: {
                decorators: {
                  version: 'legacy',
                },
                include: [/node_modules[\\/]query-string[\\/]/],
              },
              output: {},
              tools: {},
              testEnvironment: {
                name: 'node',
              },
              browser: { enabled: false },
            },
          },
        ],
      } as unknown as InternalContext,
      globTestSourceEntries: async () => ({}),
      setupFileState: createSetupFileState(),
    });
    expect(rsbuildInstance).toBeDefined();
    const {
      origin: { bundlerConfigs },
    } = await rsbuildInstance.inspectConfig();

    expect(
      bundlerConfigs[0]?.module?.rules?.filter(
        (rule) =>
          rule &&
          typeof rule === 'object' &&
          rule.test &&
          rule.test instanceof RegExp &&
          rule.test.test('a.js'),
      ),
    ).toMatchSnapshot();
  });

  it('should respect user resolve.conditionNames and resolve.mainFields', async () => {
    const rsbuildInstance = await prepareRsbuild({
      context: {
        rootPath,
        normalizedConfig: {
          root: rootPath,
          name: 'test',
          plugins: [],
          resolve: {},
          source: {},
          output: {
            distPath: {
              root: TEMP_RSTEST_OUTPUT_DIR,
            },
          },
          tools: {},
          testEnvironment: {
            name: 'node',
          },
          isolate: true,
          pool: { type: 'forks' },
        },
        projects: [
          {
            name: 'test',
            rootPath,
            environmentName: 'test',
            normalizedConfig: {
              plugins: [],
              resolve: {
                conditionNames: ['custom', 'node', 'import'],
                mainFields: ['source', 'main'],
              },
              source: {},
              output: {},
              tools: {},
              testEnvironment: {
                name: 'node',
              },
              isolate: true,
              browser: { enabled: false },
            },
          },
        ],
      } as unknown as InternalContext,
      globTestSourceEntries: async () => ({}),
      setupFileState: createSetupFileState(),
    });

    const {
      origin: { bundlerConfigs },
    } = await rsbuildInstance.inspectConfig();

    expect(bundlerConfigs[0]?.resolve?.conditionNames).toEqual([
      'custom',
      'node',
      'import',
    ]);
    expect(bundlerConfigs[0]?.resolve?.mainFields).toEqual(['source', 'main']);
  });

  it('should use web conditionNames by default for jsdom environment', async () => {
    const rsbuildInstance = await prepareRsbuild({
      context: {
        rootPath,
        normalizedConfig: {
          root: rootPath,
          name: 'test',
          plugins: [],
          resolve: {},
          source: {},
          output: {
            distPath: {
              root: TEMP_RSTEST_OUTPUT_DIR,
            },
          },
          tools: {},
          testEnvironment: {
            name: 'jsdom',
          },
          isolate: true,
          pool: { type: 'forks' },
        },
        projects: [
          {
            name: 'test',
            rootPath,
            environmentName: 'test',
            normalizedConfig: {
              plugins: [],
              resolve: {},
              source: {},
              output: {},
              tools: {},
              testEnvironment: {
                name: 'jsdom',
              },
              isolate: true,
              browser: { enabled: false },
            },
          },
        ],
      } as unknown as InternalContext,
      globTestSourceEntries: async () => ({}),
      setupFileState: createSetupFileState(),
    });

    const {
      origin: { bundlerConfigs },
    } = await rsbuildInstance.inspectConfig();

    expect(bundlerConfigs[0]?.resolve?.conditionNames).toEqual([
      'browser',
      '...',
    ]);
  });

  it.each(['jsdom', 'happy-dom', 'node'] as const)(
    'should omit development for ESM and CommonJS without changing other resolve options (%s)',
    async (testEnvironment) => {
      const browserConditions = testEnvironment === 'node' ? [] : ['browser'];
      const normalizedConfig = withDefaultConfig({
        root: rootPath,
        testEnvironment,
      });
      const rsbuildInstance = await prepareRsbuild({
        context: {
          rootPath,
          normalizedConfig,
          projects: [
            {
              name: 'default',
              rootPath,
              environmentName: 'default',
              normalizedConfig,
            },
            {
              name: 'without-development',
              rootPath,
              environmentName: 'without-development',
              normalizedConfig: {
                ...normalizedConfig,
                tools: {
                  rspack: {
                    resolve: {
                      byDependency: {
                        esm: {
                          conditionNames: [
                            ...browserConditions,
                            'import',
                            'module',
                            'webpack',
                            'node',
                          ],
                        },
                        commonjs: {
                          conditionNames: [
                            ...browserConditions,
                            'require',
                            'module',
                            'webpack',
                            'node',
                          ],
                        },
                      },
                    },
                  },
                },
              },
            },
          ],
        } as unknown as InternalContext,
        globTestSourceEntries: async () => ({}),
        setupFileState: createSetupFileState(),
      });

      // inspectConfig() does not include Rspack's defaults or byDependency merging.
      const compiler = await rsbuildInstance.createCompiler();
      try {
        const compilers =
          'compilers' in compiler ? compiler.compilers : [compiler];
        expect(compilers).toHaveLength(2);
        const defaultResolve = compilers[0]!.options.resolve;
        const configuredResolve = compilers[1]!.options.resolve;

        expect(defaultResolve.conditionNames).toContain('development');
        expect(defaultResolve.byDependency?.esm?.conditionNames).toEqual([
          ...browserConditions,
          'import',
          'module',
          '...',
        ]);
        expect(defaultResolve.byDependency?.commonjs?.conditionNames).toEqual([
          ...browserConditions,
          'require',
          'module',
          '...',
        ]);
        expect(configuredResolve).toEqual({
          ...defaultResolve,
          byDependency: {
            ...defaultResolve.byDependency,
            esm: {
              ...defaultResolve.byDependency?.esm,
              conditionNames: [
                ...browserConditions,
                'import',
                'module',
                'webpack',
                'node',
              ],
            },
            commonjs: {
              ...defaultResolve.byDependency?.commonjs,
              conditionNames: [
                ...browserConditions,
                'require',
                'module',
                'webpack',
                'node',
              ],
            },
          },
        });
      } finally {
        await new Promise<void>((resolve, reject) => {
          compiler.close((error) => (error ? reject(error) : resolve()));
        });
      }
    },
  );

  it('should append user resolve.conditionNames in jsdom environment', async () => {
    const rsbuildInstance = await prepareRsbuild({
      context: {
        rootPath,
        normalizedConfig: {
          root: rootPath,
          name: 'test',
          plugins: [],
          resolve: {},
          source: {},
          output: {
            distPath: {
              root: TEMP_RSTEST_OUTPUT_DIR,
            },
          },
          tools: {},
          testEnvironment: {
            name: 'jsdom',
          },
          isolate: true,
          pool: { type: 'forks' },
        },
        projects: [
          {
            name: 'test',
            rootPath,
            environmentName: 'test',
            normalizedConfig: {
              plugins: [],
              resolve: {
                conditionNames: ['modern:source', 'require', 'node', 'default'],
              },
              source: {},
              output: {},
              tools: {},
              testEnvironment: {
                name: 'jsdom',
              },
              isolate: true,
              browser: { enabled: false },
            },
          },
        ],
      } as unknown as InternalContext,
      globTestSourceEntries: async () => ({}),
      setupFileState: createSetupFileState(),
    });

    const {
      origin: { bundlerConfigs },
    } = await rsbuildInstance.inspectConfig();

    expect(bundlerConfigs[0]?.resolve?.conditionNames).toEqual([
      'modern:source',
      'require',
      'node',
      'default',
    ]);
  });

  it('should generate rspack config correctly in watch mode', async () => {
    const rsbuildInstance = await prepareRsbuild({
      context: {
        rootPath,
        command: 'watch',
        normalizedConfig: {
          root: rootPath,
          name: 'test',
          plugins: [],
          resolve: {},
          source: {},
          output: {
            distPath: {
              root: TEMP_RSTEST_OUTPUT_DIR,
            },
          },
          tools: {},
          testEnvironment: {
            name: 'node',
          },
          isolate: true,
          coverage: {
            reportsDirectory: join(rootPath, './coverage'),
          },
          pool: { type: 'forks' },
        },
        projects: [
          {
            name: 'test',
            rootPath,
            environmentName: 'test',
            normalizedConfig: {
              plugins: [],
              resolve: {},
              source: {},
              output: {},
              tools: {},
              testEnvironment: {
                name: 'node',
              },
              isolate: true,
              browser: { enabled: false },
            },
          },
        ],
      } as unknown as InternalContext,
      globTestSourceEntries: async () => ({}),
      setupFileState: createSetupFileState(),
    });
    expect(rsbuildInstance).toBeDefined();
    const {
      origin: { bundlerConfigs },
    } = await rsbuildInstance.inspectConfig();

    expect(bundlerConfigs[0]).toMatchSnapshot();
  });

  it.each([
    ['run', false, undefined, false],
    ['list', false, undefined, false],
    ['watch', false, undefined, undefined],
    ['run', true, undefined, undefined],
    ['run', false, true, true],
  ] as const)(
    'resolves compareBeforeEmit for %s (writeToDisk=%s, override=%s)',
    async (command, writeToDisk, override, expected) => {
      const normalizedConfig = withDefaultConfig({
        root: rootPath,
        dev: { writeToDisk },
        tools: { rspack: { output: { compareBeforeEmit: override } } },
      });
      const rsbuildInstance = await prepareRsbuild({
        context: {
          rootPath,
          command,
          normalizedConfig,
          projects: [
            {
              name: 'test',
              environmentName: 'test',
              rootPath,
              normalizedConfig,
            },
          ],
        } as unknown as InternalContext,
        globTestSourceEntries: async () => ({}),
      });

      const { origin } = await rsbuildInstance.inspectConfig();
      expect(origin.bundlerConfigs[0]?.output?.compareBeforeEmit).toBe(
        expected,
      );
    },
  );

  it.each([
    { command: 'run', nativeWatcher: undefined },
    { command: 'run', nativeWatcher: false },
    { command: 'run', nativeWatcher: true },
    { command: 'watch', nativeWatcher: undefined },
    { command: 'watch', nativeWatcher: false },
    { command: 'watch', nativeWatcher: true },
  ] as const)(
    'applies watch ignores after user config ($command, nativeWatcher: $nativeWatcher)',
    async ({ command, nativeWatcher }) => {
      const ignored = /test-temp-.*/;
      const watchOptions = { ignored, aggregateTimeout: 17 };
      const normalizedConfig = withDefaultConfig({ root: rootPath });
      const rsbuildInstance = await prepareRsbuild({
        context: {
          rootPath,
          command,
          normalizedConfig,
          projects: ['object', 'function'].map((name) => ({
            name,
            rootPath,
            environmentName: name,
            normalizedConfig: withDefaultConfig({
              root: rootPath,
              tools: {
                rspack:
                  name === 'object'
                    ? { watchOptions, experiments: { nativeWatcher } }
                    : (config) => {
                        config.watchOptions = { ...watchOptions };
                        if (nativeWatcher !== undefined) {
                          config.experiments ??= {};
                          config.experiments.nativeWatcher = nativeWatcher;
                        }
                      },
              },
            }),
          })),
        } as unknown as InternalContext,
        globTestSourceEntries: async () => ({}),
      });

      const compiler = await rsbuildInstance.createCompiler();
      try {
        const compilers =
          'compilers' in compiler ? compiler.compilers : [compiler];
        expect(compilers).toHaveLength(2);
        for (const child of compilers) {
          expect(child.options.watchOptions).toMatchObject({
            ignored: command === 'watch' ? ignored : '**/**',
            aggregateTimeout: 17,
          });
          expect(child.options.experiments.nativeWatcher).toBe(
            nativeWatcher ?? true,
          );
        }
      } finally {
        await new Promise<void>((resolve, reject) => {
          compiler.close((error) => (error ? reject(error) : resolve()));
        });
      }
    },
  );

  it('should pass normalized performance.buildCache to rsbuild config', async () => {
    const rsbuildInstance = await prepareRsbuild({
      context: {
        rootPath,
        command: 'run',
        configFilePath: join(rootPath, 'rstest.config.ts'),
        configFileDependencies: [join(rootPath, 'root-dependency.ts')],
        normalizedConfig: {
          root: rootPath,
          name: 'test',
          plugins: [],
          performance: {
            buildCache: {
              cacheDirectory: join(rootPath, 'node_modules/.cache/rstest-test'),
              cacheDigest: ['root-digest'],
              buildDependencies: [join(rootPath, 'rstest.config.ts')],
            },
          },
          resolve: {},
          source: {},
          output: {
            distPath: {
              root: TEMP_RSTEST_OUTPUT_DIR,
            },
          },
          tools: {},
          testEnvironment: {
            name: 'node',
          },
          isolate: true,
          pool: { type: 'forks' },
        },
        projects: [
          {
            name: 'test',
            rootPath,
            environmentName: 'test',
            configFilePath: join(rootPath, 'projects/test/rstest.config.ts'),
            configFileDependencies: [join(rootPath, 'project-dependency.ts')],
            normalizedConfig: {
              plugins: [],
              performance: {
                buildCache: {
                  cacheDirectory: join(
                    rootPath,
                    'node_modules/.cache/rstest-test',
                  ),
                  cacheDigest: ['root-digest'],
                  buildDependencies: [join(rootPath, 'rstest.config.ts')],
                },
              },
              resolve: {},
              source: {
                tsconfigPath: join(rootPath, 'tsconfig.json'),
              },
              output: {},
              tools: {},
              testEnvironment: {
                name: 'node',
              },
              isolate: true,
              browser: { enabled: false },
            },
          },
        ],
      } as unknown as InternalContext,
      globTestSourceEntries: async () => ({}),
      setupFileState: createSetupFileState(),
    });

    const { origin } = await rsbuildInstance.inspectConfig();

    expect(origin).toBeDefined();
    expect(
      (origin as any).environmentConfigs?.test?.performance?.buildCache,
    ).toEqual({
      cacheDirectory: join(rootPath, 'node_modules/.cache/rstest-test'),
      cacheDigest: [
        'rstest',
        'run',
        'test',
        'node',
        'no-coverage',
        TEMP_RSTEST_OUTPUT_DIR,
        'root-digest',
      ],
      buildDependencies: [
        join(rootPath, 'projects/test/rstest.config.ts'),
        join(rootPath, 'rstest.config.ts'),
        join(rootPath, 'root-dependency.ts'),
        join(rootPath, 'project-dependency.ts'),
        join(rootPath, 'tsconfig.json'),
      ],
    });

    const compiler = await rsbuildInstance.createCompiler();
    const rspackCompiler =
      'compilers' in compiler ? compiler.compilers[0]! : compiler;
    expect(rspackCompiler.options.cache).toMatchObject({
      type: 'persistent',
      storage: {
        directory: join(rootPath, 'node_modules/.cache/rstest-test'),
        location: join(
          rootPath,
          'node_modules/.cache/rstest-test/test-development',
        ),
      },
    });
    await new Promise<void>((resolve, reject) => {
      compiler.close((error) => (error ? reject(error) : resolve()));
    });
  });

  it('should apply modifyRstestConfig performance.buildCache per project', async () => {
    const modifyCachePlugin = (cacheDigest: string): RsbuildPlugin => ({
      name: `modify-cache-${cacheDigest}`,
      setup(api) {
        const rstestApi = api.useExposed<RstestExposeAPI>('rstest');

        rstestApi?.modifyRstestConfig((config) => {
          config.performance = {
            buildCache: {
              cacheDirectory: `node_modules/.cache/${cacheDigest}`,
              cacheDigest: [cacheDigest],
              buildDependencies: [`${cacheDigest}.config.ts`],
            },
          };
        });
      },
    });

    const rsbuildInstance = await prepareRsbuild({
      context: {
        rootPath,
        command: 'run',
        configFilePath: join(rootPath, 'rstest.config.ts'),
        normalizedConfig: {
          root: rootPath,
          name: 'root',
          output: {
            distPath: {
              root: TEMP_RSTEST_OUTPUT_DIR,
            },
          },
          plugins: [],
          resolve: {},
          source: {},
          tools: {},
          testEnvironment: {
            name: 'node',
          },
          isolate: true,
          pool: { type: 'forks' },
        },
        projects: [
          {
            name: 'project-a',
            rootPath,
            environmentName: 'project-a',
            normalizedConfig: {
              root: rootPath,
              name: 'project-a',
              plugins: [modifyCachePlugin('project-a')],
              resolve: {},
              source: {},
              output: {},
              tools: {},
              testEnvironment: {
                name: 'node',
              },
              isolate: true,
              browser: { enabled: false },
            },
          },
          {
            name: 'project-b',
            rootPath,
            environmentName: 'project-b',
            normalizedConfig: {
              root: rootPath,
              name: 'project-b',
              plugins: [modifyCachePlugin('project-b')],
              resolve: {},
              source: {},
              output: {},
              tools: {},
              testEnvironment: {
                name: 'node',
              },
              isolate: true,
              browser: { enabled: false },
            },
          },
        ],
      } as unknown as InternalContext,
      globTestSourceEntries: async () => ({}),
      setupFileState: createSetupFileState(),
    });

    const { origin } = await rsbuildInstance.inspectConfig();
    const environmentConfigs = (origin as any).environmentConfigs;

    expect(environmentConfigs?.['project-a']?.performance?.buildCache).toEqual({
      cacheDirectory: join(rootPath, 'node_modules/.cache/project-a'),
      cacheDigest: [
        'rstest',
        'run',
        'project-a',
        'node',
        'no-coverage',
        TEMP_RSTEST_OUTPUT_DIR,
        'project-a',
      ],
      buildDependencies: [
        join(rootPath, 'rstest.config.ts'),
        join(rootPath, 'project-a.config.ts'),
      ],
    });
    expect(environmentConfigs?.['project-b']?.performance?.buildCache).toEqual({
      cacheDirectory: join(rootPath, 'node_modules/.cache/project-b'),
      cacheDigest: [
        'rstest',
        'run',
        'project-b',
        'node',
        'no-coverage',
        TEMP_RSTEST_OUTPUT_DIR,
        'project-b',
      ],
      buildDependencies: [
        join(rootPath, 'rstest.config.ts'),
        join(rootPath, 'project-b.config.ts'),
      ],
    });
  });

  it('should generate rspack config correctly (esm output)', async () => {
    const rsbuildInstance = await prepareRsbuild({
      context: {
        rootPath,
        normalizedConfig: {
          root: rootPath,
          name: 'test',
          plugins: [],
          resolve: {},
          source: {},
          output: {
            distPath: {
              root: TEMP_RSTEST_OUTPUT_DIR,
            },
          },
          tools: {},
          testEnvironment: {
            name: 'node',
          },
          pool: { type: 'forks' },
        },
        projects: [
          {
            name: 'test',
            rootPath,
            environmentName: 'test',
            outputModule: true,
            normalizedConfig: {
              plugins: [],
              resolve: {},
              source: {},
              output: {
                module: true,
              },
              tools: {},
              testEnvironment: {
                name: 'node',
              },
              browser: { enabled: false },
            },
          },
        ],
      } as unknown as InternalContext,
      globTestSourceEntries: async () => ({}),
      setupFileState: createSetupFileState(),
    });
    expect(rsbuildInstance).toBeDefined();
    const {
      origin: { bundlerConfigs },
    } = await rsbuildInstance.inspectConfig();

    expect(bundlerConfigs[0]).toMatchSnapshot();
  });

  it('should generate rspack config correctly with less / sass plugin', async () => {
    const { pluginLess } = await import('@rsbuild/plugin-less');
    const { pluginSass } = await import('@rsbuild/plugin-sass');
    const rsbuildInstance = await prepareRsbuild({
      context: {
        rootPath,
        normalizedConfig: {
          root: rootPath,
          name: 'test',
          plugins: [],
          resolve: {},
          source: {},
          output: {
            distPath: {
              root: TEMP_RSTEST_OUTPUT_DIR,
            },
          },
          tools: {},
          testEnvironment: {
            name: 'node',
          },
          isolate: true,
          pool: { type: 'forks' },
        },
        projects: [
          {
            name: 'test',
            rootPath,
            environmentName: 'test',
            normalizedConfig: {
              plugins: [pluginLess(), pluginSass()],
              resolve: {},
              source: {},
              output: {},
              tools: {},
              testEnvironment: {
                name: 'node',
              },
              isolate: true,
              browser: { enabled: false },
            },
          },
        ],
      } as unknown as InternalContext,
      globTestSourceEntries: async () => ({}),
      setupFileState: createSetupFileState(),
    });
    expect(rsbuildInstance).toBeDefined();
    const {
      origin: { bundlerConfigs },
    } = await rsbuildInstance.inspectConfig();

    expect(matchRules(bundlerConfigs[0]!, 'a.less')).toMatchSnapshot(
      'less rules',
    );
    expect(matchRules(bundlerConfigs[0]!, 'a.sass')).toMatchSnapshot(
      'sass rules',
    );
  });

  it('should not allow modifyRstestConfig to modify high-risk config fields', async () => {
    const cases = [
      {
        name: 'name',
        modify: (config: Record<string, unknown>) => {
          config.name = 'modified';
        },
      },
      {
        name: 'coverage',
        modify: (config: Record<string, unknown>) => {
          config.coverage = { enabled: true };
        },
      },
      {
        name: 'isolate',
        modify: (config: Record<string, unknown>) => {
          config.isolate = false;
        },
      },
      {
        name: 'pool',
        modify: (config: Record<string, unknown>) => {
          config.pool = 'threads';
        },
      },
      {
        name: 'reporters',
        modify: (config: Record<string, unknown>) => {
          config.reporters = ['verbose'];
        },
      },
      {
        name: 'teardownTimeout',
        modify: (config: Record<string, unknown>) => {
          config.teardownTimeout = 500;
        },
      },
      {
        name: 'update',
        modify: (config: Record<string, unknown>) => {
          config.update = true;
        },
      },
      {
        name: 'forceRerunTriggers',
        modify: (config: Record<string, unknown>) => {
          config.forceRerunTriggers = ['custom.config.ts'];
        },
      },
      {
        name: 'shard',
        modify: (config: Record<string, unknown>) => {
          config.shard = { index: 1, count: 2 };
        },
      },
      {
        name: 'output.distPath',
        modify: (config: Record<string, unknown>) => {
          config.output = { distPath: { root: 'modified' } };
        },
      },
      {
        name: 'plugins',
        modify: (config: Record<string, unknown>) => {
          config.plugins = [];
        },
      },
      {
        name: 'extends',
        modify: (config: Record<string, unknown>) => {
          config.extends = ['base'];
        },
      },
      {
        name: 'projects',
        modify: (config: Record<string, unknown>) => {
          config.projects = [];
        },
      },
      {
        name: 'browser.commands',
        modify: (config: Record<string, unknown>) => {
          (config.browser as Record<string, unknown>).commands = {
            addedByPlugin: () => 'nope',
          };
        },
      },
    ];

    for (const { name, modify } of cases) {
      const modifyRstestConfigPlugin: RsbuildPlugin = {
        name: `modify-rstest-config-${name}`,
        setup(api) {
          const rstestApi = api.useExposed<RstestExposeAPI>('rstest');

          rstestApi?.modifyRstestConfig((config) => {
            modify(config as Record<string, unknown>);
          });
        },
      };
      const normalizedConfig = {
        root: rootPath,
        name: 'test',
        output: {
          distPath: {
            root: TEMP_RSTEST_OUTPUT_DIR,
          },
        },
        plugins: [modifyRstestConfigPlugin],
        resolve: {},
        source: {},
        tools: {},
        setupFiles: [],
        testEnvironment: {
          name: 'node',
        },
        coverage: {
          enabled: false,
          exclude: [],
          provider: 'v8',
          reporters: ['text'],
          reportsDirectory: join(rootPath, 'coverage'),
          clean: true,
          reportOnFailure: false,
          allowExternal: false,
        },
        bail: 0,
        isolate: true,
        pool: { type: 'forks' },
        reporters: ['default'],
        silent: false,
        browser: { enabled: false },
      };

      const rsbuildInstance = await prepareRsbuild({
        context: {
          rootPath,
          command: 'run',
          normalizedConfig,
          projects: [
            {
              name: 'test',
              rootPath,
              environmentName: 'test',
              normalizedConfig,
            },
          ],
        } as unknown as InternalContext,
        globTestSourceEntries: async () => ({}),
        setupFileState: createSetupFileState(),
      });

      await expect(rsbuildInstance.initConfigs()).rejects.toThrow(
        `Cannot modify \`${name}\` in \`modifyRstestConfig\``,
      );
    }
  });
});
