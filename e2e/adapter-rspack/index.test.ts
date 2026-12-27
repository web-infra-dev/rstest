import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@rstest/core';
import { runRstestCli } from '../scripts';

const __dirname = dirname(fileURLToPath(import.meta.url));

describe('Rspack adapter', () => {
  it('should apply Rspack compiler options to test modules', async ({
    onTestFinished,
  }) => {
    const { cli, expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['run'],
      onTestFinished,
      options: {
        nodeOptions: {
          cwd: join(__dirname, 'fixtures'),
        },
      },
    });

    await expectExecSuccess();

    expect(cli.stdout).toContain('applies Rspack externals');
    expect(cli.stdout).toContain('applies Rspack-only resolve options');
    expect(cli.stdout).toContain('applies resolve.tsConfig references');
    expect(cli.stdout).toContain('Test Files 1 passed');
  });

  it('keeps a Node target from the imported config out of Browser Mode', async ({
    onTestFinished,
  }) => {
    const { cli, expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['run', '--config', 'rstest.browser.config.mts'],
      unsetEnv: ['RSTEST_OUTPUT_MODULE'],
      onTestFinished,
      options: {
        nodeOptions: {
          cwd: join(__dirname, 'fixtures'),
        },
      },
    });

    await expectExecSuccess();
    expect(cli.stdout).toContain('browser.case.ts');
  });

  it.each(['commonjs', 'commonjs2', 'umd'])(
    'should run test files with a %s application library',
    async (libraryType) => {
      const { cli, expectExecSuccess } = await runRstestCli({
        command: 'rstest',
        args: ['run'],
        unsetEnv: ['RSTEST_OUTPUT_MODULE'],
        options: {
          nodeOptions: {
            cwd: join(__dirname, 'fixtures'),
            env: { RSPACK_TEST_LIBRARY_TYPE: libraryType },
          },
        },
      });

      await expectExecSuccess();
      expect(cli.stdout).toContain('applies Rspack externals');
      expect(cli.stdout).toContain('Test Files 1 passed');
    },
  );

  it('should apply in-place modifyRspackConfig mutations returning void', async ({
    onTestFinished,
  }) => {
    const { cli, expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['run', '--config', 'rstest.modify-void.config.mts'],
      onTestFinished,
      options: {
        nodeOptions: {
          cwd: join(__dirname, 'fixtures'),
        },
      },
    });

    await expectExecSuccess();

    expect(cli.stdout).toContain(
      'applies in-place modifyRspackConfig mutations returning void',
    );
    expect(cli.stdout).toContain('Test Files 1 passed');
  });
});
