import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@rstest/core';
import { runRstestCli } from '../scripts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

describe('describe.only', () => {
  it('runs only focused suites when allowOnly is true', async () => {
    const { expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'fixtures/only.test.ts', '--allowOnly'],
      options: {
        nodeOptions: {
          cwd: __dirname,
        },
      },
    });

    await expectExecSuccess();
  });

  it('runs describe.only.each when allowOnly is true', async () => {
    const { expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'fixtures/only.each.test.ts', '--allowOnly'],
      options: {
        nodeOptions: {
          cwd: __dirname,
        },
      },
    });

    await expectExecSuccess();
  });

  it('fails describe.only without running hooks or child tests when allowOnly is false', async () => {
    const { cli, expectExecFailed } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'fixtures/only.test.ts', '--allowOnly=false'],
      options: {
        nodeOptions: {
          cwd: __dirname,
        },
      },
    });

    await expectExecFailed();

    const output = `${cli.stdout}\n${cli.stderr}`;
    expect(output).toContain('Unexpected .only modifier in suite');
    expect(output).toContain('level A > level B');
    expect(output).toContain('level E');
    expect(output).toContain('Tests 7 skipped');
    expect(output).toContain("describe.only('level B'");
    expect(output).not.toContain('AssertionError');
  });

  it('reports allowOnly error instead of empty suite error for empty describe.only', async () => {
    const { cli, expectExecFailed } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'fixtures/onlyEmpty.test.ts', '--allowOnly=false'],
      options: {
        nodeOptions: {
          cwd: __dirname,
        },
      },
    });

    await expectExecFailed();

    const output = `${cli.stdout}\n${cli.stderr}`;
    expect(output).toContain(
      'Unexpected .only modifier in suite "empty suite"',
    );
    expect(output).not.toContain('No test found in suite');
  });
});
