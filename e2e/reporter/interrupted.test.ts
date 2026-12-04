import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from '@rstest/core';
import { runRstestCli } from '../scripts';

it.skipIf(process.platform === 'win32').for([
  { reporter: 'default', partial: false },
  { reporter: 'default', partial: true },
  { reporter: 'dot', partial: true },
])(
  'reports SIGTERM with $reporter, GitHub Actions and JUnit (partial results: $partial)',
  async ({ reporter, partial }, { onTestFinished }) => {
    const temp = await mkdtemp(join(tmpdir(), 'rstest-interrupted-'));
    const summaryPath = join(temp, 'summary.md');
    onTestFinished(() => rm(temp, { recursive: true, force: true }));
    const { cli, expectExecFailed } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        '--reporters',
        reporter,
        '--reporters',
        'github-actions',
        '--reporters',
        'junit',
      ],
      options: {
        nodeOptions: {
          cwd: join(__dirname, 'fixtures-interrupted'),
          env: {
            GITHUB_ACTIONS: 'true',
            GITHUB_STEP_SUMMARY: summaryPath,
            RSTEST_PARTIAL_RESULTS: partial ? '1' : '0',
          },
        },
      },
      onTestFinished,
    });
    await cli.waitForStdout('ready for interruption');
    cli.exec.process!.kill('SIGTERM');
    await expectExecFailed();
    expect(cli.exec.process!.exitCode).toBe(143);
    const summary = await readFile(summaryPath, 'utf8');
    const [terminal, xml] = cli.stdout.split(
      '<?xml version="1.0" encoding="UTF-8"?>',
    );
    for (const output of [terminal, summary]) {
      expect(output).toContain('Test run interrupted (SIGTERM).');
      expect(output).not.toContain('no tests');
      if (partial) {
        expect(output).toContain('Partial results');
        expect(output).toMatch(/1 failed.*1 passed/);
        expect(output).toContain('failure before interruption');
      } else {
        expect(output).not.toContain('Test Files');
      }
    }
    expect(summary).toContain('⏹️');
    expect(summary.includes('## Failures')).toBe(partial);
    if (partial) {
      expect(xml).toContain(
        '<testsuites name="rstest tests" tests="2" failures="1"',
      );
      expect(xml).toContain(
        '<testsuite name="interrupted.test.ts" tests="2" failures="1"',
      );
      expect(xml?.match(/<testcase /g)).toHaveLength(2);
      expect(xml).toContain('<testcase name="passes before the signal"');
      expect(xml).toMatch(
        /<testcase name="fails before the signal"[^>]*>\s*<failure message="failure before interruption"/,
      );
    } else {
      expect(xml).toContain(
        '<testsuites name="rstest tests" tests="0" failures="0"',
      );
      expect(xml).not.toContain('<testsuite ');
    }
  },
);
