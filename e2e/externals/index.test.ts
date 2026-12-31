import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@rstest/core';
import { runRstestCli } from '../scripts/';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

describe('test externals', () => {
  it('should external node_modules by default', async () => {
    const { expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['run', './fixtures/index.test.ts'],
      options: {
        nodeOptions: {
          cwd: __dirname,
        },
      },
    });

    await expectExecSuccess();
  });

  it('uses an explicit CommonJS external for a statically imported Node builtin', async () => {
    const { expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['run', '-c', './fixtures/rstest.builtin.config.mts'],
      options: { nodeOptions: { cwd: __dirname } },
    });
    await expectExecSuccess();
  });

  it('honors externalsType for Node builtins and automatically externalized packages', async () => {
    const { expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['run', '-c', './fixtures/rstest.externalsType.config.mts'],
      options: { nodeOptions: { cwd: __dirname } },
    });
    await expectExecSuccess();
  });
});

describe.for(['mutable', 'frozen'])('shared %s externals arrays', (mode) => {
  it.for(['forks', 'threads', 'vmForks', 'vmThreads'])(
    'runs mixed environments under %s',
    async (pool, { onTestFinished }) => {
      const { cli, expectExecSuccess } = await runRstestCli({
        command: 'rstest',
        args: [
          'run',
          '--config',
          './fixtures/rstest.sharedExternals.config.mts',
          '--pool',
          pool,
        ],
        options: {
          nodeOptions: {
            cwd: __dirname,
            env: { FREEZE_EXTERNALS: String(mode === 'frozen') },
          },
        },
        onTestFinished,
      });
      await expectExecSuccess();
      expect(cli.stdout).toContain('Test Files 3 passed');
      expect(cli.stdout).toContain('Tests 3 passed');
    },
  );
});

it('loads Node builtins in CommonJS output', async () => {
  const { expectExecSuccess } = await runRstestCli({
    command: 'rstest',
    args: ['run', './fixtures/builtinImports.test.cjs'],
    options: {
      nodeOptions: {
        cwd: __dirname,
        env: { RSTEST_OUTPUT_MODULE: 'false' },
      },
    },
  });

  await expectExecSuccess();
});

describe.skipIf(process.env.RSTEST_OUTPUT_MODULE === 'false')(
  'shared ESM externals with CJS require(esm)',
  () => {
    it.for(['forks', 'threads'] as const)(
      'links ESM-first and CJS-first orders under %s',
      async (pool, { onTestFinished }) => {
        const tempDir = mkdtempSync(
          join(tmpdir(), `rstest-shared-esm-${pool}-`),
        );
        onTestFinished(() => rmSync(tempDir, { recursive: true, force: true }));

        const writePackage = (
          name: string,
          pkgJson: Record<string, unknown>,
          entryFile: string,
          code: string,
        ) => {
          const pkgDir = join(tempDir, 'node_modules', name);
          mkdirSync(pkgDir, { recursive: true });
          writeFileSync(
            join(pkgDir, 'package.json'),
            JSON.stringify({ name, ...pkgJson }),
          );
          writeFileSync(join(pkgDir, entryFile), code);
        };

        writePackage(
          'shared-esm-first',
          { type: 'module', exports: './index.mjs' },
          'index.mjs',
          "export const marker = { order: 'esm-first' };\n",
        );
        writePackage(
          'pkg-a-esm',
          { type: 'module', exports: './index.mjs' },
          'index.mjs',
          "import { marker } from 'shared-esm-first';\nexport const fromEsm = marker;\n",
        );
        writePackage(
          'pkg-b-cjs',
          { main: './index.cjs' },
          'index.cjs',
          "const { marker } = require('shared-esm-first');\nmodule.exports = { fromCjs: marker };\n",
        );

        writePackage(
          'shared-cjs-first',
          { type: 'module', exports: './index.mjs' },
          'index.mjs',
          "export const marker = { order: 'cjs-first' };\n",
        );
        writePackage(
          'pkg-a-cjs',
          { main: './index.cjs' },
          'index.cjs',
          "const { marker } = require('shared-cjs-first');\nmodule.exports = { fromCjs: marker };\n",
        );
        writePackage(
          'pkg-b-esm',
          { type: 'module', exports: './index.mjs' },
          'index.mjs',
          "import { marker } from 'shared-cjs-first';\nexport const fromEsm = marker;\n",
        );

        writeFileSync(
          join(tempDir, 'esm-first.test.mjs'),
          [
            "import { expect, it } from '@rstest/core';",
            "import { fromEsm } from 'pkg-a-esm';",
            "import pkgBCjs from 'pkg-b-cjs';",
            "it('shares ESM across ESM-first externals', () => {",
            '  expect(fromEsm).toBe(pkgBCjs.fromCjs);',
            "  expect(fromEsm.order).toBe('esm-first');",
            '});',
          ].join('\n'),
        );
        writeFileSync(
          join(tempDir, 'cjs-first.test.mjs'),
          [
            "import { expect, it } from '@rstest/core';",
            "import pkgACjs from 'pkg-a-cjs';",
            "import { fromEsm } from 'pkg-b-esm';",
            "it('shares ESM across CJS-first externals', () => {",
            '  expect(fromEsm).toBe(pkgACjs.fromCjs);',
            "  expect(fromEsm.order).toBe('cjs-first');",
            '});',
          ].join('\n'),
        );

        const { cli, expectExecSuccess } = await runRstestCli({
          command: 'rstest',
          args: ['run', '--pool', pool],
          options: { nodeOptions: { cwd: tempDir } },
          onTestFinished,
        });

        await expectExecSuccess();
        expect(cli.stdout).toContain('Test Files 2 passed');
        expect(cli.stdout).toContain('Tests 2 passed');
      },
    );
  },
);
