import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@rstest/core';
import { runRstestCli } from '../scripts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

describe('test.only and allowOnly', () => {
  it('runs it.only, it.only.each, and it.only.fails when allowOnly is true', async () => {
    const { expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        'fixtures/only.test.ts',
        'fixtures/only.each.test.ts',
        'fixtures/only.fails.test.ts',
        '--allowOnly',
      ],
      options: {
        nodeOptions: {
          cwd: __dirname,
        },
      },
    });

    await expectExecSuccess();
  });

  it('defaults allowOnly to false in CI and true outside CI', async () => {
    const ciRun = await runRstestCli({
      command: 'rstest',
      args: ['run', 'fixtures/only.test.ts'],
      options: {
        nodeOptions: {
          cwd: __dirname,
          env: { CI: 'true' },
        },
      },
    });
    await ciRun.expectExecFailed();
    expect(`${ciRun.cli.stdout}\n${ciRun.cli.stderr}`).toContain(
      'Unexpected .only modifier',
    );

    const ciOverrideRun = await runRstestCli({
      command: 'rstest',
      args: ['run', 'fixtures/only.test.ts', '--allowOnly'],
      options: {
        nodeOptions: {
          cwd: __dirname,
          env: { CI: 'true' },
        },
      },
    });
    await ciOverrideRun.expectExecSuccess();

    const localRun = await runRstestCli({
      command: 'rstest',
      args: ['run', 'fixtures/only.test.ts'],
      unsetEnv: ['CI'],
      options: {
        nodeOptions: {
          cwd: __dirname,
        },
      },
    });
    await localRun.expectExecSuccess();
  });

  it('short-circuits hooks, test body, retry/repeats, and .fails when allowOnly is false', async () => {
    const { cli, expectExecFailed } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'fixtures/allowOnlyHooks.test.ts', '--allowOnly=false'],
      options: {
        nodeOptions: {
          cwd: __dirname,
        },
      },
    });

    await expectExecFailed();

    const output = `${cli.stdout}\n${cli.stderr}`;
    expect(output).toContain('Unexpected .only modifier');
    expect(output).toContain('Tests 2 failed | 1 skipped');
    expect(cli.stderr).toContain("it.only('focused with retry and repeats'");
    expect(cli.stdout).not.toContain('[hook]');
    expect(cli.stdout).not.toContain('[body]');
    expect(output).not.toContain('retry x');
  });

  it('supports per-project allowOnly config and CLI override', async () => {
    const { cli, expectExecFailed } = await runRstestCli({
      command: 'rstest',
      args: ['run', '-c', 'fixtures/allowOnlyProjects.config.mts'],
      options: {
        nodeOptions: {
          cwd: __dirname,
        },
      },
    });

    await expectExecFailed();
    const output = `${cli.stdout}\n${cli.stderr}`;
    expect(output).toContain('Test Files 1 failed | 1 passed');
    expect(output).toContain('Unexpected .only modifier');

    const cliOverride = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        '-c',
        'fixtures/allowOnlyProjects.config.mts',
        '--allowOnly',
      ],
      options: {
        nodeOptions: {
          cwd: __dirname,
        },
      },
    });
    await cliOverride.expectExecSuccess();
  });
});
