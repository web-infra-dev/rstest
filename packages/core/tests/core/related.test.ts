import type { RsbuildPlugin } from '@rsbuild/core';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'pathe';
import {
  resolveRelatedTestFiles,
  resolveStatsPathCandidate,
} from '../../src/core/execution/related';
import { Rstest } from '../../src/core/rstest';
import type { RstestExposeAPI } from '../../src/types';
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

      const matched = await resolveRelatedTestFiles(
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
      const allEmpty = await resolveRelatedTestFiles(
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

describe('resolveRelatedTestFiles moduleGraph sideEffects contract', () => {
  const createSingleProjectContext = (
    root: string,
    extraConfig: Record<string, unknown> = {},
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
              ...extraConfig,
            },
          },
        ],
      },
      { root },
    );

  const createMixedBarrelFixture = (
    tempRoot: string,
    { sideEffectsFalse }: { sideEffectsFalse: boolean },
  ) => {
    mkdirSync(join(tempRoot, 'src'), { recursive: true });
    writeFileSync(
      join(tempRoot, 'package.json'),
      JSON.stringify({
        name: 'mixed-barrel-fixture',
        ...(sideEffectsFalse ? { sideEffects: false } : {}),
      }),
    );
    writeFileSync(join(tempRoot, 'src/leafA.ts'), 'export const a = 1;\n');
    writeFileSync(join(tempRoot, 'src/leafB.ts'), 'export const b = 2;\n');
    writeFileSync(
      join(tempRoot, 'src/barrel.ts'),
      [
        "export * from './leafA';",
        "export * from './leafB';",
        'export const local = 3;',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(tempRoot, 'usesA.test.ts'),
      "import { a } from './src/barrel';\nexport const out = a;\n",
    );
    writeFileSync(
      join(tempRoot, 'usesB.test.ts'),
      "import { b } from './src/barrel';\nexport const out = b;\n",
    );
    writeFileSync(
      join(tempRoot, 'usesLocal.test.ts'),
      "import { local } from './src/barrel';\nexport const out = local;\n",
    );
  };

  it('skips inactive lazyBarrel connections when package.json declares sideEffects: false', async () => {
    const tempRoot = realpathSync(
      mkdtempSync(join(tmpdir(), 'rstest-related-side-effects-false-')),
    );
    try {
      createMixedBarrelFixture(tempRoot, { sideEffectsFalse: true });

      let matchedProjects: ReadonlySet<string> | undefined;
      const matched = await resolveRelatedTestFiles(
        createSingleProjectContext(tempRoot),
        {
          sourceFilters: ['src/leafA.ts'],
          onMatchedProjects: (projects) => {
            matchedProjects = projects;
          },
        },
      );

      expect(matched).toEqual(
        ['usesA.test.ts', 'usesLocal.test.ts']
          .map((file) => join(tempRoot, file))
          .sort(),
      );
      expect(matchedProjects).toEqual(new Set(['unit']));

      const matchedForBarrel = await resolveRelatedTestFiles(
        createSingleProjectContext(tempRoot),
        { sourceFilters: ['src/barrel.ts'] },
      );

      expect(matchedForBarrel).toEqual(
        ['usesA.test.ts', 'usesB.test.ts', 'usesLocal.test.ts']
          .map((file) => join(tempRoot, file))
          .sort(),
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('conservatively selects barrel siblings when package.json does not declare sideEffects: false', async () => {
    const tempRoot = realpathSync(
      mkdtempSync(join(tmpdir(), 'rstest-related-side-effects-default-')),
    );
    try {
      createMixedBarrelFixture(tempRoot, { sideEffectsFalse: false });

      const matched = await resolveRelatedTestFiles(
        createSingleProjectContext(tempRoot),
        { sourceFilters: ['src/leafA.ts'] },
      );

      expect(matched).toEqual(
        ['usesA.test.ts', 'usesB.test.ts', 'usesLocal.test.ts']
          .map((file) => join(tempRoot, file))
          .sort(),
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('externalizes non-workspace node_modules in jsdom analysis unless a source filter targets node_modules', async () => {
    const tempRoot = realpathSync(
      mkdtempSync(join(tmpdir(), 'rstest-related-jsdom-ext-')),
    );
    try {
      mkdirSync(join(tempRoot, 'node_modules/fake-lib'), { recursive: true });
      writeFileSync(
        join(tempRoot, 'node_modules/fake-lib/package.json'),
        JSON.stringify({ name: 'fake-lib', main: 'index.js' }),
      );
      writeFileSync(
        join(tempRoot, 'node_modules/fake-lib/index.js'),
        'module.exports = { libVal: 42 };\n',
      );
      writeFileSync(
        join(tempRoot, 'node_modules/fake-lib/helper.ts'),
        'export const tsVal = 9;\n',
      );
      writeFileSync(
        join(tempRoot, 'node_modules/fake-lib/mod.wasm'),
        Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
      );
      mkdirSync(join(tempRoot, 'node_modules/@swc/helpers'), {
        recursive: true,
      });
      writeFileSync(
        join(tempRoot, 'node_modules/@swc/helpers/package.json'),
        JSON.stringify({ name: '@swc/helpers' }),
      );
      writeFileSync(
        join(tempRoot, 'node_modules/@swc/helpers/_interop.js'),
        'export const interop = 1;\n',
      );
      mkdirSync(join(tempRoot, 'packages/ws-pkg'), { recursive: true });
      writeFileSync(
        join(tempRoot, 'packages/ws-pkg/package.json'),
        JSON.stringify({ name: 'ws-pkg', main: 'index.js' }),
      );
      writeFileSync(
        join(tempRoot, 'packages/ws-pkg/index.js'),
        'module.exports = { wsVal: 7 };\n',
      );
      symlinkSync(
        join(tempRoot, 'packages/ws-pkg'),
        join(tempRoot, 'node_modules/ws-pkg'),
        'junction',
      );
      writeFileSync(join(tempRoot, 'dep.ts'), 'export const depVal = 1;\n');
      writeFileSync(
        join(tempRoot, 'passthrough.cjs'),
        'module.exports = function (source) { return source; };\n',
      );
      writeFileSync(
        join(tempRoot, 'inlineDep.ts'),
        'export const inlineVal = 5;\n',
      );
      writeFileSync(
        join(tempRoot, 'index.test.ts'),
        [
          "import { libVal } from 'fake-lib';",
          "import { tsVal } from 'fake-lib/helper.ts';",
          "import wasmMod from 'fake-lib/mod.wasm';",
          "import { interop } from '@swc/helpers/_interop.js';",
          "import { wsVal } from 'ws-pkg';",
          "import { depVal } from './dep';",
          "import { inlineVal } from './passthrough.cjs!./inlineDep.ts';",
          'export const out = libVal + tsVal + interop + wsVal + depVal + inlineVal + Number(Boolean(wasmMod));',
          '',
        ].join('\n'),
      );

      let compiledModules: string[] = [];
      const recordCompiledModules: RsbuildPlugin = {
        name: 'record-compiled-modules',
        setup(api) {
          api.onAfterEnvironmentCompile(({ stats }) => {
            compiledModules = Array.from(stats?.compilation.modules ?? [])
              .map((mod) => mod.nameForCondition?.())
              .filter((name): name is string => Boolean(name));
          });
        },
      };

      const matchedWorkspace = await resolveRelatedTestFiles(
        createSingleProjectContext(tempRoot, {
          testEnvironment: 'jsdom',
          plugins: [recordCompiledModules],
        }),
        { sourceFilters: ['dep.ts'] },
      );
      expect(matchedWorkspace).toEqual([join(tempRoot, 'index.test.ts')]);
      expect(
        compiledModules.some((name) => name.includes('fake-lib/index.js')),
      ).toBe(false);
      expect(
        compiledModules.some((name) => name.includes('fake-lib/helper.ts')),
      ).toBe(false);
      expect(
        compiledModules.some((name) => name.includes('fake-lib/mod.wasm')),
      ).toBe(false);
      expect(
        compiledModules.some((name) => name.includes('@swc/helpers/_interop')),
      ).toBe(false);
      expect(
        compiledModules.some((name) => name.includes('ws-pkg/index.js')),
      ).toBe(true);
      expect(
        compiledModules.some((name) => name.includes('inlineDep.ts')),
      ).toBe(true);

      const matchedInlineLoader = await resolveRelatedTestFiles(
        createSingleProjectContext(tempRoot, { testEnvironment: 'jsdom' }),
        { sourceFilters: ['inlineDep.ts'] },
      );
      expect(matchedInlineLoader).toEqual([join(tempRoot, 'index.test.ts')]);

      const matchedSymlinkWorkspace = await resolveRelatedTestFiles(
        createSingleProjectContext(tempRoot, { testEnvironment: 'jsdom' }),
        { sourceFilters: ['packages/ws-pkg/index.js'] },
      );
      expect(matchedSymlinkWorkspace).toEqual([
        join(tempRoot, 'index.test.ts'),
      ]);

      const matchedNodeModules = await resolveRelatedTestFiles(
        createSingleProjectContext(tempRoot, {
          testEnvironment: 'jsdom',
          plugins: [recordCompiledModules],
        }),
        { sourceFilters: ['node_modules/fake-lib/index.js'] },
      );
      expect(matchedNodeModules).toEqual([join(tempRoot, 'index.test.ts')]);
      expect(
        compiledModules.some((name) => name.includes('fake-lib/index.js')),
      ).toBe(true);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
