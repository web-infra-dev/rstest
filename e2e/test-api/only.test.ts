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
          env: { CI: 'true' },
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
    const output = `${ciRun.cli.stdout}\n${ciRun.cli.stderr}`;
    expect(output).toContain('Unexpected .only modifier');
    expect(ciRun.cli.stderr).toContain("it.only('it in level A'");
    expect(output).not.toContain('AssertionError');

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
});
