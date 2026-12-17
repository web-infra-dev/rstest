import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it } from '@rstest/core';
import { runRstestCli } from '../scripts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const escapeChar = '\u001b';
const controlSequenceIntro = String.fromCodePoint(0x9b);
const vtControlSequenceRegex = new RegExp(
  `(?:${escapeChar}\\[[0-?]*[ -/]*[@-~]|${controlSequenceIntro}[0-?]*[ -/]*[@-~])`,
);

describe('ansi', () => {
  it('only highlights FAIL and the code frame in CI', async ({
    onTestFinished,
  }) => {
    const { cli, expectExecFailed } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'agent-md/index.test.ts'],
      stripAnsi: false,
      onTestFinished,
      unsetEnv: ['FORCE_COLOR', 'NO_COLOR'],
      options: {
        nodeOptions: {
          cwd: join(__dirname, 'fixtures'),
          env: { CI: 'true', GITHUB_ACTIONS: 'true', RSTEST_NO_AGENT: '1' },
        },
      },
    });

    await expectExecFailed();
    expect(cli.stdout).toContain('Test Files 1 failed');
    expect(cli.stdout).toContain('::error');
    expect(cli.stdout).not.toContain(escapeChar);
    expect(cli.stderr).toContain('- 3\n+ 2');
    const lines = cli.stderr.split('\n');
    const isFrame = (line: string) =>
      /^\s*>?\s*\d*\s*\|/.test(stripVTControlCharacters(line));
    expect(
      lines.find((line) => isFrame(line) && line.includes('expect')),
    ).toContain(escapeChar);
    const otherLines = lines.filter((line) => !isFrame(line)).join('\n');
    const fail = `${escapeChar}[31mFAIL${escapeChar}[39m`;
    expect(otherLines).toContain(`${fail}  agent-md/index.test.ts`);
    expect(otherLines.replace(fail, 'FAIL')).not.toContain(escapeChar);
  });

  it.for([true, false])(
    'uses static TTY output only for agents (agent = %s)',
    async (agent, { onTestFinished }) => {
      const { cli, expectExecFailed } = await runRstestCli({
        command: 'rstest',
        args: [
          'run',
          'agent-md/index.test.ts',
          '-c',
          'rstest.tty.config.mts',
          '--reporter=default',
        ],
        stripAnsi: false,
        onTestFinished,
        unsetEnv: ['CI', 'FORCE_COLOR', 'RSTEST_NO_AGENT'],
        options: {
          nodeOptions: {
            cwd: join(__dirname, 'fixtures'),
            env: {
              NO_COLOR: '1',
              ...(agent ? { AI_AGENT: 'x' } : { RSTEST_NO_AGENT: '1' }),
            },
          },
        },
      });

      await expectExecFailed();
      expect(cli.stdout).toContain('Test Files 1 failed');
      expect(cli.stdout.includes('RUNS')).toBe(!agent);
      expect(vtControlSequenceRegex.test(cli.stdout)).toBe(!agent);
    },
  );

  it.for([
    {
      name: 'colors code frame gutters and pointers without highlighting source',
      env: { FORCE_COLOR: '1', RSTEST_NO_AGENT: '1' },
      unsetEnv: ['NO_COLOR'],
      expectAnsi: true,
    },
    {
      name: 'disables ansi output when NO_COLOR is set',
      env: { NO_COLOR: '1', CI: 'true', RSTEST_NO_AGENT: '1' },
      unsetEnv: ['FORCE_COLOR'],
      expectAnsi: false,
    },
    {
      name: 'disables all highlighting in CI with FORCE_COLOR=0',
      env: { FORCE_COLOR: '0', CI: 'true', RSTEST_NO_AGENT: '1' },
      unsetEnv: ['NO_COLOR'],
      expectAnsi: false,
    },
    {
      name: 'disables ansi output in agent sessions',
      env: { AI_AGENT: 'x', CI: 'true' },
      unsetEnv: ['FORCE_COLOR', 'NO_COLOR', 'RSTEST_NO_AGENT'],
      expectAnsi: false,
    },
    {
      name: 'disables ansi output in piped non-CI sessions',
      env: { RSTEST_NO_AGENT: '1' },
      unsetEnv: ['FORCE_COLOR', 'NO_COLOR', 'CI'],
      expectAnsi: false,
    },
  ])('$name', async ({ env, unsetEnv, expectAnsi }, { onTestFinished }) => {
    const { cli } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'ansi.test.ts', '--reporter=default'],
      stripAnsi: false,
      onTestFinished,
      unsetEnv,
      options: {
        nodeOptions: {
          cwd: join(__dirname, 'fixtures'),
          env,
        },
      },
    });

    await cli.exec;
    const output = `${cli.stdout}${cli.stderr}`;
    expect(cli.exec.process?.exitCode).toBe(1);
    expect(output).toContain('hi222');
    expect(output.includes(escapeChar)).toBe(expectAnsi);
    expect(vtControlSequenceRegex.test(output)).toBe(expectAnsi);

    const sourceLine = output
      .split('\n')
      .find((line) => line.includes('expect(message).toMatchInlineSnapshot'));
    expect(sourceLine).toBeDefined();
    expect(sourceLine).toContain(
      `expect(message).toMatchInlineSnapshot('"hi222"');`,
    );
    if (expectAnsi) {
      expect(sourceLine).toContain(`${escapeChar}[90m7 |${escapeChar}[39m`);
      expect(output).toContain(`${escapeChar}[1m^${escapeChar}[22m`);
    } else {
      expect(sourceLine).toContain('7 |');
      expect(output).toMatch(/\n\s+\|\s+\^/);
    }
  });

  it('keeps diagnostics for directory and invalid stack frame paths', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'invalidStackFrame.test.ts'],
      onTestFinished,
      unsetEnv: ['AI_AGENT'],
      options: {
        nodeOptions: {
          cwd: join(__dirname, 'fixtures-invalid-frame'),
          env: { RSTEST_NO_AGENT: '1' },
        },
      },
    });

    await cli.exec;
    const output = `${cli.stdout}${cli.stderr}`;
    expect(cli.exec.process?.exitCode).toBe(1);
    expect(output).toContain('directory frame boom');
    expect(output).toContain('relative file prefix boom');
    expect(output).toContain('malformed file url boom');
    expect(output).not.toContain('EISDIR');
    expect(output).not.toContain('ERR_INVALID_URL');
  });
});
