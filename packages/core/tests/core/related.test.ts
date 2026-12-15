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
import { dirname, join, normalize, relative } from 'pathe';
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

const writeFiles = (root: string, files: Record<string, string>) => {
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = join(root, relativePath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content);
  }
};

describe('resolveRelatedTestFiles moduleGraph traversal', () => {
  let tempRoot = '';

  beforeEach(() => {
    tempRoot = realpathSync(
      mkdtempSync(join(tmpdir(), 'rstest-related-module-graph-')),
    );
  });

  afterEach(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  const createSingleProjectContext = (
    root: string,
    projectConfig: Partial<ProjectConfig> = {},
  ) =>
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
              ...projectConfig,
            },
          },
        ],
      },
      { root },
    );

  const resolveFor = async (
    source: string,
    projectConfig?: Partial<ProjectConfig>,
  ) => {
    const { files, matchedProjects } = await resolveRelatedTestFiles(
      createSingleProjectContext(tempRoot, projectConfig),
      { sourceFilters: [source] },
    );
    return {
      files: files.map((file) => relative(tempRoot, file)),
      matchedProjects,
    };
  };

  it('preserves direct, transitive, mixed barrel, and missing-file selection semantics', async () => {
    writeFiles(tempRoot, {
      'package.json': JSON.stringify({
        name: 'module-graph-fixture',
        sideEffects: false,
      }),
      'src/leafA.ts': 'export const a = 1;\n',
      'src/leafB.ts': 'export const b = 2;\n',
      'src/mid.ts':
        "import { a } from './leafA';\nexport const midA = a + 1;\n",
      'src/barrel.ts':
        "export * from './leafA';\nexport * from './leafB';\nexport const local = 3;\n",
      'src/pureBarrel.ts':
        "export * from './leafA';\nexport * from './other';\n",
      'src/other.ts': 'export const other = 9;\n',
      'directA.test.ts':
        "import { a } from './src/leafA';\nexport const out = a;\n",
      'transitiveA.test.ts':
        "import { midA } from './src/mid';\nexport const out = midA;\n",
      'barrelA.test.ts':
        "import { a } from './src/barrel';\nexport const out = a;\n",
      'barrelB.test.ts':
        "import { b } from './src/barrel';\nexport const out = b;\n",
      'barrelLocal.test.ts':
        "import { local } from './src/barrel';\nexport const out = local;\n",
      'pureOther.test.ts':
        "import { other } from './src/pureBarrel';\nexport const out = other;\n",
      'missing.test.ts':
        "import { gone } from './src/deleted';\nexport const out = gone;\n",
      'unrelated.test.ts':
        "import { other } from './src/other';\nexport const out = other;\n",
    });

    const leafADev = await resolveFor('src/leafA.ts');
    expect(leafADev.files).toEqual([
      'barrelA.test.ts',
      'barrelLocal.test.ts',
      'directA.test.ts',
      'transitiveA.test.ts',
    ]);
    expect(leafADev.matchedProjects).toEqual(new Set(['unit']));

    expect((await resolveFor('src/barrel.ts')).files).toEqual([
      'barrelA.test.ts',
      'barrelB.test.ts',
      'barrelLocal.test.ts',
    ]);
    expect((await resolveFor('src/pureBarrel.ts')).files).toEqual([
      'pureOther.test.ts',
    ]);

    const leafAUsedExports = await resolveFor('src/leafA.ts', {
      tools: { rspack: { optimization: { usedExports: true } } },
    });
    expect(leafAUsedExports.files).toEqual([
      'barrelA.test.ts',
      'directA.test.ts',
      'transitiveA.test.ts',
    ]);

    expect((await resolveFor('src/deleted.ts')).files).toEqual([
      'missing.test.ts',
    ]);
  });

  it('tracks bypassed pure, nested, namespace, and import-reexport barrels under sideEffects: false', async () => {
    writeFiles(tempRoot, {
      'package.json': JSON.stringify({
        name: 'nested-barrel-fixture',
        sideEffects: false,
      }),
      'src/leafStar.ts': 'export const s = 1;\nexport const unusedS = 2;\n',
      'src/leafNamed.ts': 'export const x = 10;\n',
      'src/unusedLeaf.ts': 'export const neverUsed = 0;\n',
      'src/innerStar.ts': "export * from './leafStar';\n",
      'src/innerNamed.ts': "export { x } from './leafNamed';\n",
      'src/innerNs.ts': 'export const n = 1;\n',
      'src/outer.ts': [
        "export * from './innerStar';",
        "export { x as x2 } from './innerNamed';",
        "export * as ns from './innerNs';",
        "export * from './unusedLeaf';",
      ].join('\n'),
      'src/opaqueOuter.ts': "export * from './innerStar';\n",
      'src/reexport.ts':
        "import { s } from './leafStar';\nimport { x } from './leafNamed';\nexport { s, x };\n",
      'star.test.ts':
        "import { s } from './src/outer';\nexport const out = s;\n",
      'named.test.ts':
        "import { x2 } from './src/outer';\nexport const out = x2;\n",
      'ns.test.ts':
        "import { ns } from './src/outer';\nexport const out = ns.n;\n",
      'wholeNs.test.ts':
        "import * as all from './src/outer';\nexport const out = all.s;\n",
      'opaqueNs.test.ts':
        "import * as all from './src/opaqueOuter';\nexport const out = Object.keys(all);\n",
      'reexportStar.test.ts':
        "import { s } from './src/reexport';\nexport const out = s;\n",
      'reexportNamed.test.ts':
        "import { x } from './src/reexport';\nexport const out = x;\n",
    });

    expect((await resolveFor('src/outer.ts')).files).toEqual([
      'named.test.ts',
      'ns.test.ts',
      'star.test.ts',
      'wholeNs.test.ts',
    ]);
    expect((await resolveFor('src/innerStar.ts')).files).toEqual([
      'named.test.ts',
      'ns.test.ts',
      'opaqueNs.test.ts',
      'star.test.ts',
      'wholeNs.test.ts',
    ]);
    expect((await resolveFor('src/innerNamed.ts')).files).toEqual([
      'named.test.ts',
      'ns.test.ts',
      'star.test.ts',
      'wholeNs.test.ts',
    ]);
    expect((await resolveFor('src/leafStar.ts')).files).toEqual([
      'opaqueNs.test.ts',
      'reexportStar.test.ts',
      'star.test.ts',
      'wholeNs.test.ts',
    ]);
    expect((await resolveFor('src/leafNamed.ts')).files).toEqual([
      'named.test.ts',
      'reexportNamed.test.ts',
    ]);
    expect((await resolveFor('src/innerNs.ts')).files).toEqual(['ns.test.ts']);
    expect((await resolveFor('src/opaqueOuter.ts')).files).toEqual([
      'opaqueNs.test.ts',
    ]);
    expect((await resolveFor('src/reexport.ts')).files).toEqual([
      'reexportNamed.test.ts',
      'reexportStar.test.ts',
    ]);
    expect((await resolveFor('src/unusedLeaf.ts')).files).toEqual([]);
  });

  it('selects broken consumers of emptied nested barrels without leaking redirected siblings', async () => {
    writeFiles(tempRoot, {
      'package.json': JSON.stringify({
        name: 'emptied-barrel-fixture',
        sideEffects: false,
      }),
      'src/leafB.ts': 'export const b = 2;\n',
      'src/leafC.ts': 'export const c = 3;\n',
      'src/innerEmpty.ts': 'export {};\n',
      'src/mid.ts': "export * from './innerEmpty';\n",
      'src/outer.ts': "export * from './mid';\nexport * from './leafB';\n",
      'src/top.ts': "export * from './outer';\nexport * from './leafC';\n",
      'src/quietEmpty.ts': 'export {};\n',
      'src/quietOuter.ts':
        "export * from './quietEmpty';\nexport * from './leafB';\n",
      'src/quietTop.ts':
        "export * from './quietOuter';\nexport * from './leafC';\n",
      'src/innerBlank.ts': '',
      'src/outerBlank.ts':
        "export * from './innerBlank';\nexport * from './leafB';\n",
      'a.test.ts': "import { a } from './src/outer';\nexport const out = a;\n",
      'b.test.ts': "import { b } from './src/outer';\nexport const out = b;\n",
      'topA.test.ts': "import { a } from './src/top';\nexport const out = a;\n",
      'topB.test.ts': "import { b } from './src/top';\nexport const out = b;\n",
      'topC.test.ts': "import { c } from './src/top';\nexport const out = c;\n",
      'quietB.test.ts':
        "import { b } from './src/quietTop';\nexport const out = b;\n",
      'blankA.test.ts':
        "import { a } from './src/outerBlank';\nexport const out = a;\n",
      'blankB.test.ts':
        "import { b } from './src/outerBlank';\nexport const out = b;\n",
    });

    expect((await resolveFor('src/innerEmpty.ts')).files).toEqual([
      'a.test.ts',
      'topA.test.ts',
    ]);
    const usedExportsConfig: Partial<ProjectConfig> = {
      tools: {
        rspack: {
          optimization: {
            usedExports: true,
            innerGraph: true,
            sideEffects: true,
          },
        },
      },
    };
    expect(
      (await resolveFor('src/innerEmpty.ts', usedExportsConfig)).files,
    ).toEqual(['a.test.ts', 'topA.test.ts']);
    expect((await resolveFor('src/quietEmpty.ts')).files).toEqual([]);
    expect(
      (await resolveFor('src/quietEmpty.ts', usedExportsConfig)).files,
    ).toEqual([]);
    expect((await resolveFor('src/innerBlank.ts')).files).toEqual([
      'blankA.test.ts',
    ]);
  });

  it('does not leak bypassed barrel edits through a mixed consumer into its unrelated re-exports', async () => {
    writeFiles(tempRoot, {
      'package.json': JSON.stringify({
        name: 'mixed-consumer-fixture',
        sideEffects: false,
      }),
      'src/leaf.ts': 'export const x = 1;\n',
      'src/inner.ts': "export * from './leaf';\n",
      'src/outer.ts': "export * from './inner';\n",
      'src/otherLeaf.ts': 'export const other = 2;\n',
      'src/helper.ts': [
        "import { x } from './outer';",
        'export const run = () => x;',
        "export * from './otherLeaf';",
      ].join('\n'),
      'run.test.ts':
        "import { run } from './src/helper';\nexport const out = run();\n",
      'other.test.ts':
        "import { other } from './src/helper';\nexport const out = other;\n",
    });

    expect((await resolveFor('src/inner.ts')).files).toEqual(['run.test.ts']);
    expect((await resolveFor('src/otherLeaf.ts')).files).toEqual([
      'other.test.ts',
      'run.test.ts',
    ]);
  });

  it('distinguishes dead innerGraph nested barrels from active 3-layer nested barrels under usedExports', async () => {
    writeFiles(tempRoot, {
      'package.json': JSON.stringify({
        name: 'inner-graph-nested-fixture',
        sideEffects: false,
      }),
      'src/dep.ts': 'export const x = 1;\n',
      'src/deadInner.ts': "export * from './dep';\n",
      'src/deadOuter.ts': "export * from './deadInner';\n",
      'src/lib.ts':
        "import { x } from './deadOuter';\nexport const used = 1;\nexport const unused = () => x;\n",
      'used.test.ts':
        "import { used } from './src/lib';\nexport const out = used;\n",
      'src/leaf.ts': 'export const y = 2;\n',
      'src/activeInner.ts': "export * from './leaf';\n",
      'src/activeMid.ts': "export * from './activeInner';\n",
      'src/activeOuter.ts': "export * from './activeMid';\n",
      'active.test.ts':
        "import { y } from './src/activeOuter';\nexport const out = y;\n",
    });

    const optConfig: Partial<ProjectConfig> = {
      tools: {
        rspack: {
          optimization: {
            usedExports: true,
            innerGraph: true,
            sideEffects: true,
          },
        },
      },
    };

    expect((await resolveFor('src/dep.ts', optConfig)).files).toEqual([]);
    expect((await resolveFor('src/deadInner.ts', optConfig)).files).toEqual([]);
    expect((await resolveFor('src/deadOuter.ts', optConfig)).files).toEqual([]);
    expect((await resolveFor('src/lib.ts', optConfig)).files).toEqual([
      'used.test.ts',
    ]);
    expect((await resolveFor('src/activeInner.ts', optConfig)).files).toEqual([
      'active.test.ts',
    ]);
    expect((await resolveFor('src/activeMid.ts', optConfig)).files).toEqual([
      'active.test.ts',
    ]);
    expect((await resolveFor('src/activeOuter.ts', optConfig)).files).toEqual([
      'active.test.ts',
    ]);
  });

  it('isolates leaf edits across partial sideEffects array barrels while keeping barrel edits complete', async () => {
    writeFiles(tempRoot, {
      'package.json': JSON.stringify({
        name: 'partial-side-effects-fixture',
        sideEffects: ['./src/leafWithEffect.ts'],
      }),
      'src/leafWithEffect.ts':
        'globalThis.__hit = true;\nexport const eff = 1;\n',
      'src/leafPure.ts': 'export const pure = 2;\n',
      'src/barrel.ts':
        "export * from './leafWithEffect';\nexport * from './leafPure';\n",
      'eff.test.ts':
        "import { eff } from './src/barrel';\nexport const out = eff;\n",
      'pure.test.ts':
        "import { pure } from './src/barrel';\nexport const out = pure;\n",
    });

    expect((await resolveFor('src/leafWithEffect.ts')).files).toEqual([
      'eff.test.ts',
    ]);
    expect((await resolveFor('src/leafPure.ts')).files).toEqual([
      'pure.test.ts',
    ]);
    expect((await resolveFor('src/barrel.ts')).files).toEqual([
      'eff.test.ts',
      'pure.test.ts',
    ]);
  });

  it('keeps non-sideEffects-false barrels conservative', async () => {
    writeFiles(tempRoot, {
      'package.json': JSON.stringify({ name: 'normal-barrel-fixture' }),
      'src/leafA.ts': 'export const a = 1;\n',
      'src/leafB.ts': 'export const b = 2;\n',
      'src/barrel.ts': "export * from './leafA';\nexport * from './leafB';\n",
      'a.test.ts': "import { a } from './src/barrel';\nexport const out = a;\n",
      'b.test.ts': "import { b } from './src/barrel';\nexport const out = b;\n",
    });

    expect((await resolveFor('src/leafA.ts')).files).toEqual([
      'a.test.ts',
      'b.test.ts',
    ]);
    expect((await resolveFor('src/barrel.ts')).files).toEqual([
      'a.test.ts',
      'b.test.ts',
    ]);
  });

  it('tracks bypassed nested barrels when a late plugin re-enables concatenateModules', async () => {
    writeFiles(tempRoot, {
      'package.json': JSON.stringify({
        name: 'concat-barrel-fixture',
        sideEffects: false,
      }),
      'src/leaf.ts': 'export const s = 1;\n',
      'src/inner.ts': "export * from './leaf';\n",
      'src/outer.ts': "export * from './inner';\n",
      'src/helper.ts':
        "import { s } from './outer';\nexport const run = () => s + 1;\n",
      'concatA.test.ts':
        "import { run } from './src/helper';\nexport const out = run();\n",
      'concatB.test.ts':
        "import { run } from './src/helper';\nexport const out = run() + 1;\n",
    });

    let helperConcatenated = false;
    const forceConcatPlugin: RsbuildPlugin = {
      name: 'force-concat-modules',
      setup(api) {
        api.onBeforeCreateCompiler(({ bundlerConfigs }) => {
          for (const cfg of bundlerConfigs) {
            cfg.optimization = {
              ...cfg.optimization,
              concatenateModules: true,
            };
          }
        });
        api.onAfterCreateCompiler(({ compiler }) => {
          const child =
            'compilers' in compiler ? compiler.compilers[0]! : compiler;
          child.hooks.done.tap('check-concat-helper', (stats) => {
            const helperPath = join(tempRoot, 'src/helper.ts');
            helperConcatenated = [...stats.compilation.modules].some(
              (mod) =>
                'modules' in mod &&
                Array.isArray(mod.modules) &&
                mod.modules.some(
                  (inner: Rspack.Module) =>
                    normalize(inner.nameForCondition?.() ?? '') === helperPath,
                ),
            );
          });
        });
      },
    };

    const concatConfig: Partial<ProjectConfig> = {
      plugins: [forceConcatPlugin],
    };

    expect((await resolveFor('src/inner.ts', concatConfig)).files).toEqual([
      'concatA.test.ts',
      'concatB.test.ts',
    ]);
    expect(helperConcatenated).toBe(true);
    expect((await resolveFor('src/outer.ts', concatConfig)).files).toEqual([
      'concatA.test.ts',
      'concatB.test.ts',
    ]);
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
