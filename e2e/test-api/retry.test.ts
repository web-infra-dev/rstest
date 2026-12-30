import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@rstest/core';
import { runRstestCli } from '../scripts';

describe('Test Retry', () => {
  it('should run success with retry', async () => {
    const __filename = fileURLToPath(import.meta.url);
    const __dirname = dirname(__filename);

    const { expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'fixtures/retry.test.ts', '--retry=4'],
      options: {
        nodeOptions: {
          cwd: __dirname,
        },
      },
    });
    await expectExecSuccess();
  });

  it('should error when retry times exhausted', async () => {
    const __filename = fileURLToPath(import.meta.url);
    const __dirname = dirname(__filename);

    const { cli } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'fixtures/retry.test.ts', '--retry=3'],
      options: {
        nodeOptions: {
          cwd: __dirname,
        },
      },
    });
    await cli.exec;
    expect(cli.exec.process?.exitCode).toBe(1);

    const logs = cli.stdout.split('\n').filter(Boolean);

    expect(
      logs.find((log) => log.includes('Test Files 1 failed')),
    ).toBeTruthy();
    expect(logs.find((log) => log.includes('Tests 1 failed'))).toBeTruthy();
  });

  it.each([
    {
      label: 'config file',
      args: ['run', '-c', 'rstest.retryObject.config.mts'],
    },
    {
      label: 'CLI dot-notation flags',
      args: [
        'run',
        'fixtures/retryObject.test.ts',
        '--retry.count',
        '2',
        '--retry.delay',
        '10',
        '--retry.condition',
        'transient',
      ],
    },
  ])(
    'supports retry object condition and delay via $label',
    async ({ args }) => {
      const __filename = fileURLToPath(import.meta.url);
      const __dirname = dirname(__filename);

      const { cli } = await runRstestCli({
        command: 'rstest',
        args,
        options: {
          nodeOptions: {
            cwd: __dirname,
          },
        },
      });
      await cli.exec;
      expect(cli.exec.process?.exitCode).toBe(1);

      expect(cli.stdout).toMatch(/Tests\s+1 failed \| 1 passed/);
      expect(cli.stdout).toContain('(retry x1)');
      expect(cli.stderr).toContain('fatal failure attempt 1');
      expect(cli.stderr).not.toContain('fatal failure attempt 2');
    },
  );
});
