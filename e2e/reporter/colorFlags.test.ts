import { fileURLToPath } from 'node:url';
import { expect, it } from '@rstest/core';
import { runRstestCli } from '../scripts';

const cwd = fileURLToPath(new URL('./fixtures', import.meta.url));
const escapeChar = '\u001b';

it.for([
  { flag: '--color', env: { NO_COLOR: '1' }, enabled: true },
  { flag: '--no-color', env: { FORCE_COLOR: '1' }, enabled: false },
])(
  '$flag overrides the environment for the CLI and assertion diffs',
  async ({ flag, env, enabled }, { onTestFinished }) => {
    const { cli, expectExecFailed } = await runRstestCli({
      command: 'rstest',
      args: ['run', flag, 'agent-md/index.test.ts', '--reporter=default'],
      stripAnsi: false,
      onTestFinished,
      unsetEnv: [enabled ? 'FORCE_COLOR' : 'NO_COLOR'],
      options: {
        nodeOptions: {
          cwd,
          env: { ...env, CI: 'true', RSTEST_NO_AGENT: '1' },
        },
      },
    });

    await expectExecFailed();
    expect(cli.stdout).toContain('Rstest v');
    expect(cli.stderr).toContain('FAIL');
    expect(cli.stderr).toContain('- Expected');
    expect(cli.stderr).toContain('expect(1 + 1).toBe(3)');
    if (enabled) {
      expect(cli.stdout).toContain(escapeChar);
      expect(cli.stderr).toContain(`${escapeChar}[32m- Expected`);
      expect(cli.stderr).toContain(`${escapeChar}[90m5 |`);
    } else {
      expect(cli.stdout + cli.stderr).not.toContain(escapeChar);
    }
  },
);

it('uses the last color flag for list summaries', async ({
  onTestFinished,
}) => {
  const { cli, expectExecSuccess } = await runRstestCli({
    command: 'rstest',
    args: [
      'list',
      '--no-color',
      '--color',
      'agent-md/index.test.ts',
      '--summary',
    ],
    stripAnsi: false,
    onTestFinished,
    unsetEnv: ['FORCE_COLOR'],
    options: {
      nodeOptions: {
        cwd,
        env: { NO_COLOR: '1', RSTEST_NO_AGENT: '1' },
      },
    },
  });

  await expectExecSuccess();
  expect(cli.stdout).toContain(`${escapeChar}[90m Test Files`);
});
