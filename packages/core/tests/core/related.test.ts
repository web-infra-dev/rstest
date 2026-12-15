import {
  type EnvironmentConfig,
  type NormalizedEnvironmentConfig,
  type RsbuildPlugin,
  type Rspack,
  rspack,
} from '@rsbuild/core';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, normalize } from 'pathe';
import {
  resolveRelatedTestFiles,
  resolveStatsPathCandidate,
} from '../../src/core/execution/related';
import { Rstest } from '../../src/core/rstest';
import type {
  ProjectConfig,
  RstestCommand,
  RstestConfig,
  RstestExposeAPI,
} from '../../src/types';
import { filterFiles } from '../../src/utils/testFiles';

// Run `fn` with a stubbed `process.platform` so both platform branches of
// `filterFiles` execute deterministically on any host — CI runs unit tests on
// Linux only (enforced by the `rstest/os-agnostic-tests` rule in
// rstack.config.mts). The original value is captured via its property
// descriptor rather than a direct read, which is the stub/restore idiom that
// rule sanctions.
const withPlatform = (platform: NodeJS.Platform, fn: () => void) => {
  // `process.platform` always exists, so the descriptor lookup cannot miss.
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  // Spread the original descriptor so the stub keeps its configurable/writable
  // flags — the restore in `finally` then always succeeds regardless of how the
  // host defined `process.platform`.
  Object.defineProperty(process, 'platform', { ...original, value: platform });
  try {
    fn();
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
};

describe('resolveStatsPathCandidate', () => {
  it('preserves POSIX absolute paths after stripping file protocol', () => {
    expect(
      resolveStatsPathCandidate({
        candidate: 'file:///home/app/src/index.ts',
        projectRoot: '/repo',
      }),
    ).toBe('/home/app/src/index.ts');
  });

  it('preserves Windows absolute paths after stripping file protocol', () => {
    expect(
      resolveStatsPathCandidate({
        candidate: 'file:///C:/repo/src/index.ts',
        projectRoot: '/repo',
      }),
    ).toBe('C:/repo/src/index.ts');
  });

  it('resolves relative stats paths against the project root', () => {
    expect(
      resolveStatsPathCandidate({
        candidate: './src/index.ts?query',
        projectRoot: '/repo',
      }),
    ).toBe('/repo/src/index.ts');
  });
});

describe('filterFiles', () => {
  it('matches exact related test paths without prefix expansion', () => {
    expect(
      filterFiles(
        ['/repo/tests/index.test.ts', '/repo/tests/index.test.tsx'],
        ['"/repo/tests/index.test.ts"'],
        '/repo',
      ),
    ).toEqual(['/repo/tests/index.test.ts']);
  });

  it('keeps exact matching case-sensitive outside Windows', () => {
    withPlatform('linux', () => {
      expect(
        filterFiles(
          ['/repo/tests/Foo.test.ts', '/repo/tests/foo.test.ts'],
          ['"/repo/tests/Foo.test.ts"'],
          '/repo',
        ),
      ).toEqual(['/repo/tests/Foo.test.ts']);
    });
  });

  it('matches exact paths case-insensitively on Windows', () => {
    withPlatform('win32', () => {
      expect(
        filterFiles(
          ['/repo/tests/Foo.test.ts', '/repo/tests/foo.test.ts'],
          ['"/repo/tests/Foo.test.ts"'],
          '/repo',
        ),
      ).toEqual(['/repo/tests/Foo.test.ts', '/repo/tests/foo.test.ts']);
    });
  });
});

describe('resolveRelatedTestFiles empty project pruning', () => {
  const createContext = (
    root: string,
    projects: Array<{
      name: string;
      include: string[];
      plugins?: RsbuildPlugin[];
    }>,
  ) =>
    new Rstest(
      {
        cwd: root,
        command: 'run',
        embedded: true,
        projects: projects.map((config) => ({ config: { root, ...config } })),
      },
      { root },
    );

  it('compiles only non-empty and hook-revealed projects, and none when all stay empty', async () => {
    const tempRoot = realpathSync(
      mkdtempSync(join(tmpdir(), 'rstest-related-prune-')),
    );
    try {
      writeFileSync(join(tempRoot, 'dep.ts'), 'export const value = 1;\n');
      writeFileSync(
        join(tempRoot, 'active.test.ts'),
        "import { value } from './dep';\nexport const res = value;\n",
      );
      writeFileSync(
        join(tempRoot, 'revealed.test.ts'),
        "import { value } from './dep';\nexport const res = value;\n",
      );

      let compilerNames: string[] = [];
      const recordCompilers: RsbuildPlugin = {
        name: 'record-compilers',
        setup(api) {
          api.onBeforeCreateCompiler(({ bundlerConfigs }) => {
            compilerNames = bundlerConfigs
              .map((c) => c.name)
              .filter((n): n is string => Boolean(n))
              .sort();
          });
        },
      };
      const revealPlugin: RsbuildPlugin = {
        name: 'reveal-tests',
        setup(api) {
          api
            .useExposed<RstestExposeAPI>('rstest')
            ?.modifyRstestConfig((cfg) => {
              cfg.include = ['revealed.test.ts'];
            });
        },
      };

      const { files: matched } = await resolveRelatedTestFiles(
        createContext(tempRoot, [
          {
            name: 'active',
            include: ['active.test.ts'],
            plugins: [recordCompilers],
          },
          { name: 'empty-plain', include: ['missing-a/**/*.test.ts'] },
          {
            name: 'empty-plugin',
            include: ['missing-b/**/*.test.ts'],
            plugins: [{ name: 'noop', setup() {} }],
          },
          {
            name: 'revealed',
            include: ['missing-c/**/*.test.ts'],
            plugins: [revealPlugin],
          },
        ]),
        { sourceFilters: ['dep.ts'] },
      );

      expect(matched).toEqual([
        join(tempRoot, 'active.test.ts'),
        join(tempRoot, 'revealed.test.ts'),
      ]);
      expect(compilerNames).toEqual(['active', 'revealed']);

      let allEmptyCompilers = 0;
      const { files: allEmpty } = await resolveRelatedTestFiles(
        createContext(tempRoot, [
          { name: 'empty-plain', include: ['missing-a/**/*.test.ts'] },
          {
            name: 'empty-plugin',
            include: ['missing-b/**/*.test.ts'],
            plugins: [
              {
                name: 'count',
                setup(api) {
                  api.onBeforeCreateCompiler(() => {
                    allEmptyCompilers += 1;
                  });
                },
              },
            ],
          },
        ]),
        { sourceFilters: ['dep.ts'] },
      );

      expect(allEmpty).toEqual([]);
      expect(allEmptyCompilers).toBe(0);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

describe('resolveRelatedTestFiles moduleGraph traversal', () => {
  const createSingleProjectContext = (root: string) =>
    new Rstest(
      {
        cwd: root,
        command: 'list',
        embedded: true,
        projects: [
          {
            config: {
              name: 'unit',
              root,
              include: ['**/*.test.ts'],
            },
          },
        ],
      },
      { root },
    );

  it('preserves direct, transitive, barrel re-export, and missing-file selection semantics', async () => {
    const tempRoot = realpathSync(
      mkdtempSync(join(tmpdir(), 'rstest-related-module-graph-')),
    );
    try {
      mkdirSync(join(tempRoot, 'src'), { recursive: true });
      writeFileSync(
        join(tempRoot, 'package.json'),
        JSON.stringify({ name: 'module-graph-fixture', sideEffects: false }),
      );
      writeFileSync(join(tempRoot, 'src/leafA.ts'), 'export const a = 1;\n');
      writeFileSync(join(tempRoot, 'src/leafB.ts'), 'export const b = 2;\n');
      writeFileSync(
        join(tempRoot, 'src/mid.ts'),
        "import { a } from './leafA';\nexport const midA = a + 1;\n",
      );
      writeFileSync(
        join(tempRoot, 'src/barrel.ts'),
        "export * from './leafA';\nexport * from './leafB';\nexport const local = 3;\n",
      );
      writeFileSync(
        join(tempRoot, 'src/pureBarrel.ts'),
        "export * from './leafA';\nexport * from './other';\n",
      );
      writeFileSync(
        join(tempRoot, 'src/other.ts'),
        'export const other = 9;\n',
      );

      writeFileSync(
        join(tempRoot, 'directA.test.ts'),
        "import { a } from './src/leafA';\nexport const out = a;\n",
      );
      writeFileSync(
        join(tempRoot, 'transitiveA.test.ts'),
        "import { midA } from './src/mid';\nexport const out = midA;\n",
      );
      writeFileSync(
        join(tempRoot, 'barrelA.test.ts'),
        "import { a } from './src/barrel';\nexport const out = a;\n",
      );
      writeFileSync(
        join(tempRoot, 'barrelB.test.ts'),
        "import { b } from './src/barrel';\nexport const out = b;\n",
      );
      writeFileSync(
        join(tempRoot, 'barrelLocal.test.ts'),
        "import { local } from './src/barrel';\nexport const out = local;\n",
      );
      writeFileSync(
        join(tempRoot, 'pureOther.test.ts'),
        "import { other } from './src/pureBarrel';\nexport const out = other;\n",
      );
      writeFileSync(
        join(tempRoot, 'missing.test.ts'),
        "import { gone } from './src/deleted';\nexport const out = gone;\n",
      );
      writeFileSync(
        join(tempRoot, 'unrelated.test.ts'),
        "import { other } from './src/other';\nexport const out = other;\n",
      );

      const { files: matchedForLeafA, matchedProjects } =
        await resolveRelatedTestFiles(createSingleProjectContext(tempRoot), {
          sourceFilters: ['src/leafA.ts'],
        });

      expect(matchedForLeafA).toEqual(
        [
          'barrelA.test.ts',
          'barrelB.test.ts',
          'barrelLocal.test.ts',
          'directA.test.ts',
          'transitiveA.test.ts',
        ]
          .map((file) => join(tempRoot, file))
          .sort(),
      );
      expect(matchedProjects).toEqual(new Set(['unit']));

      const { files: matchedForDeleted } = await resolveRelatedTestFiles(
        createSingleProjectContext(tempRoot),
        { sourceFilters: ['src/deleted.ts'] },
      );
      expect(matchedForDeleted).toEqual([join(tempRoot, 'missing.test.ts')]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

describe('resolveRelatedTestFiles analysis build slimming', () => {
  let tempRoot = '';

  beforeEach(() => {
    tempRoot = realpathSync(
      mkdtempSync(join(tmpdir(), 'rstest-related-slimming-')),
    );
  });

  afterEach(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  const writeFiles = (root: string, files: Record<string, string>) => {
    for (const [relativePath, content] of Object.entries(files)) {
      const fullPath = join(root, relativePath);
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, content);
    }
  };

  const setupProject = ({
    command = 'list',
    rootConfig,
    envConfig,
    plugins = [],
    ...projectConfig
  }: Omit<ProjectConfig, 'plugins'> & {
    command?: RstestCommand;
    rootConfig?: RstestConfig;
    envConfig?: EnvironmentConfig;
    plugins?: RsbuildPlugin[];
  } = {}) => {
    const captured: {
      envConfig?: NormalizedEnvironmentConfig;
      bundlerConfig?: Rspack.Configuration;
      hasCacheControl?: boolean;
      hasInspect?: boolean;
      emitCalled: boolean;
      shouldEmitResult?: boolean;
      stats?: Rspack.Stats;
    } = { emitCalled: false };

    const capturePlugin: RsbuildPlugin = {
      name: 'capture-analysis-build',
      setup(api) {
        if (envConfig) {
          api.modifyEnvironmentConfig((cfg, { mergeEnvironmentConfig }) =>
            mergeEnvironmentConfig(cfg, envConfig),
          );
        }
        api.onBeforeCreateCompiler(({ bundlerConfigs }) => {
          captured.envConfig = api.getNormalizedConfig({ environment: 'unit' });
          captured.bundlerConfig = bundlerConfigs[0];
          captured.hasCacheControl = api.isPluginExists('rstest:cache-control');
          captured.hasInspect = api.isPluginExists('rstest:inspect');
        });
        api.onAfterCreateCompiler(({ compiler }) => {
          const child =
            'compilers' in compiler ? compiler.compilers[0]! : compiler;
          child.hooks.emit.tap('inspect-emit', () => {
            captured.emitCalled = true;
          });
          child.hooks.done.tap('inspect-done', (stats) => {
            captured.stats = stats;
            captured.shouldEmitResult =
              child.hooks.shouldEmit.call(stats.compilation) ?? undefined;
          });
        });
      },
    };

    const config: ProjectConfig = {
      name: 'unit',
      root: tempRoot,
      include: ['**/*.test.ts'],
      ...projectConfig,
      plugins: [...plugins, capturePlugin],
    };
    const context = new Rstest(
      { cwd: tempRoot, command, embedded: true, projects: [{ config }] },
      { root: tempRoot, ...rootConfig },
    );
    return { context, captured };
  };

  it('slims analysis build config, skips emit/disk writes, omits runtime plugins, and closes devServer before restoring config', async () => {
    const distDir = join(tempRoot, 'custom-dist');
    const customSetup = join(tempRoot, 'custom.setup.ts');
    writeFiles(tempRoot, {
      'custom.setup.ts': 'export {};\n',
      'dep.ts': 'export const dep = 1;\n',
      'index.test.ts':
        "import { dep } from './dep';\nexport const out = dep;\n",
    });

    let setupFilesOnClose: string | string[] | undefined;
    const { context, captured } = setupProject({
      command: 'watch',
      rootConfig: {
        isolate: false,
        pool: { execArgv: ['--inspect'] },
        dev: { writeToDisk: true },
        output: { distPath: { root: distDir } },
      },
      envConfig: {
        output: { manifest: true, sourceMap: true, minify: true },
        dev: { lazyCompilation: true, writeToDisk: true },
      },
      output: { module: true, emitAssets: true },
      performance: { buildCache: true },
      tools: {
        rspack: {
          name: 'custom-bundle',
          optimization: { concatenateModules: true },
          plugins: [
            {
              name: 'ForceEmitPlugin',
              apply(compiler: Rspack.Compiler) {
                compiler.hooks.shouldEmit.tap('ForceEmitPlugin', () => true);
              },
            },
          ],
        },
      },
      plugins: [
        {
          name: 'modify-and-inspect-close',
          setup(api) {
            const rstestApi = api.useExposed<RstestExposeAPI>('rstest');
            rstestApi?.modifyRstestConfig((cfg) => {
              cfg.setupFiles = [customSetup];
            });
            api.onCloseDevServer(() => {
              setupFilesOnClose = rstestApi?.getRstestConfig().setupFiles;
            });
          },
        },
      ],
    });

    expect(context.normalizedConfig).toMatchObject({
      isolate: false,
      pool: { execArgv: ['--inspect'] },
      dev: { writeToDisk: true },
    });
    expect(context.projects[0]!.normalizedConfig.setupFiles).toEqual([]);

    const { files, matchedProjects } = await resolveRelatedTestFiles(context, {
      sourceFilters: ['dep.ts'],
    });

    expect(files).toEqual([join(tempRoot, 'index.test.ts')]);
    expect(matchedProjects).toEqual(new Set(['unit']));
    expect(captured).toMatchObject({
      hasCacheControl: false,
      hasInspect: false,
      shouldEmitResult: false,
      emitCalled: false,
      envConfig: {
        output: {
          manifest: false,
          sourceMap: false,
          emitAssets: false,
          minify: false,
        },
        performance: { buildCache: false },
        dev: { lazyCompilation: false, writeToDisk: false },
      },
      bundlerConfig: {
        name: 'custom-bundle',
        mode: 'development',
        watch: false,
        lazyCompilation: false,
        cache: false,
        incremental: false,
        devtool: false,
        optimization: { concatenateModules: false, minimize: false },
      },
    });
    expect(captured.bundlerConfig?.optimization?.splitChunks).toBeTruthy();
    expect(
      captured.bundlerConfig?.plugins?.some(
        (p) => p instanceof rspack.BannerPlugin,
      ),
    ).toBe(false);
    expect(existsSync(distDir)).toBe(false);
    expect(setupFilesOnClose).toEqual([customSetup]);
    expect(context.projects[0]!.normalizedConfig.setupFiles).toEqual([]);
  });

  it('preserves output.sourceMap.extract build inputs while disabling devtool', async () => {
    writeFiles(tempRoot, {
      'src/result.js':
        'export const value = 1;\n//# sourceMappingURL=result.js.map\n',
      'src/result.js.map':
        '{"version":3,"sources":["result.ts"],"sourcesContent":["export const value: number = 1;\\n"],"names":[],"mappings":"AAAA"}',
      'index.test.ts':
        "import { value } from './src/result.js';\nexport const out = value;\n",
    });

    const { context, captured } = setupProject({
      envConfig: {
        output: { sourceMap: { js: 'source-map', css: true, extract: true } },
      },
    });
    const { files } = await resolveRelatedTestFiles(context, {
      sourceFilters: ['src/result.js.map'],
    });

    expect(captured.envConfig?.output.sourceMap).toEqual({
      js: false,
      css: false,
      extract: true,
    });
    expect(captured.bundlerConfig?.devtool).toBe(false);
    expect(files).toEqual([join(tempRoot, 'index.test.ts')]);
  });

  it('does not overwrite user VirtualModulesPlugin definitions with empty missing-source stubs', async () => {
    writeFiles(tempRoot, {
      'package.json': '{"name":"virtual-fixture","sideEffects":false}',
      'dep.ts': 'export const dep = 1;\n',
      'index.test.ts':
        "import { value } from './gen';\nexport const out = value;\n",
    });

    const { context, captured } = setupProject({
      tools: {
        rspack: {
          optimization: { sideEffects: true },
          plugins: [
            new rspack.experiments.VirtualModulesPlugin({
              [join(tempRoot, 'gen.ts')]:
                "import { dep } from './dep';\nexport const value = dep + 1;\n",
            }),
          ],
        },
      },
    });
    const { files } = await resolveRelatedTestFiles(context, {
      sourceFilters: ['gen.ts'],
    });

    expect(captured.stats?.hasErrors()).toBe(false);
    expect(
      [...(captured.stats?.compilation.modules ?? [])].some(
        (m) =>
          normalize(m.nameForCondition?.() ?? '') === join(tempRoot, 'dep.ts'),
      ),
    ).toBe(true);
    expect(files).toEqual([join(tempRoot, 'index.test.ts')]);
  });

  it('preserves explicit usedExports with innerGraph and sideEffects: false', async () => {
    writeFiles(tempRoot, {
      'package.json': '{"name":"used-exports-fixture","sideEffects":false}',
      'src/dep.ts': 'export const dep = 1;\n',
      'src/lib.ts':
        "import { dep } from './dep';\nexport const used = 42;\nexport const unusedUsingDep = () => dep;\n",
      'used.test.ts':
        "import { used } from './src/lib';\nexport const out = used;\n",
    });

    const { context, captured } = setupProject({
      tools: {
        rspack: {
          optimization: {
            usedExports: true,
            innerGraph: true,
            sideEffects: true,
          },
        },
      },
    });
    const { files } = await resolveRelatedTestFiles(context, {
      sourceFilters: ['src/dep.ts'],
    });

    expect(captured.bundlerConfig?.optimization?.usedExports).toBe(true);
    expect(files).toEqual([]);
  });

  it('skips coverage plugin loading during analysis builds when coverage is enabled', async () => {
    writeFiles(tempRoot, {
      'dep.ts': 'export const dep = 1;\n',
      'index.test.ts':
        "import { dep } from './dep';\nexport const out = dep;\n",
    });

    const { context } = setupProject({
      command: 'run',
      rootConfig: { coverage: { enabled: true, provider: 'istanbul' } },
      setupFiles: [
        `data:text/javascript;base64,${Buffer.from('export {};').toString('base64')}`,
      ],
    });
    expect(context.normalizedConfig.coverage.enabled).toBe(true);
    const initialExclude = [...context.normalizedConfig.coverage.exclude];

    // `tempRoot` has no installed `@rstest/coverage-istanbul`, so loading the
    // coverage plugin during analysis would throw.
    const { files } = await resolveRelatedTestFiles(context, {
      sourceFilters: ['dep.ts'],
    });

    expect(files).toEqual([join(tempRoot, 'index.test.ts')]);
    expect(context.normalizedConfig.coverage.exclude).toEqual(initialExclude);
  });
});
