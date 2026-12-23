import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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

it
  .skipIf(process.platform === 'win32')
  .for([{ partial: false }, { partial: true }])(
  'reports SIGTERM with md and json reporters (partial results: $partial)',
  async ({ partial }, { onTestFinished }) => {
    const temp = await mkdtemp(join(tmpdir(), 'rstest-interrupted-md-json-'));
    const jsonOutputPath = join(temp, 'report.json');
    const configPath = join(temp, 'rstest.config.mjs');
    await writeFile(
      configPath,
      `export default {
        root: ${JSON.stringify(join(__dirname, 'fixtures-interrupted'))},
        reporters: [
          'md',
          ['json', { outputPath: ${JSON.stringify(jsonOutputPath)} }],
          {
            onUserConsoleLog(log) {
              if (log.content.includes('ready for interruption')) {
                process.stderr.write('ready for interruption\\n');
              }
            },
          },
        ],
      };`,
    );
    onTestFinished(() => rm(temp, { recursive: true, force: true }));

    const { cli, expectExecFailed } = await runRstestCli({
      command: 'rstest',
      args: ['run', '-c', configPath],
      options: {
        nodeOptions: {
          cwd: join(__dirname, 'fixtures-interrupted'),
          env: {
            RSTEST_PARTIAL_RESULTS: partial ? '1' : '0',
          },
        },
      },
      onTestFinished,
    });
    await cli.waitForStderr('ready for interruption');
    cli.exec.process!.kill('SIGTERM');
    await expectExecFailed();
    expect(cli.exec.process!.exitCode).toBe(143);

    const mdOutput = cli.stdout;
    expect(mdOutput).toContain(
      '# Rstest Test Execution Report\n\nTest run interrupted (SIGTERM).\n\n## Summary',
    );
    const [, summaryJson = ''] =
      /## Summary\n\n```json\n([\s\S]*?)\n```/.exec(mdOutput) ?? [];
    const mdSummary = JSON.parse(summaryJson);
    expect(mdSummary.interruptedBy).toBe('SIGTERM');
    expect(mdSummary.status).toBe('failed');

    const jsonReport = JSON.parse(await readFile(jsonOutputPath, 'utf8'));
    expect(jsonReport.interruptedBy).toBe('SIGTERM');
    expect(jsonReport.status).toBe('failed');

    if (partial) {
      expect(mdSummary.counts).toMatchObject({
        tests: 2,
        failedTests: 1,
        passedTests: 1,
      });
      expect(mdOutput).toContain('failure before interruption');
      expect(mdOutput).toContain('ready for interruption');
      expect(jsonReport.summary).toMatchObject({
        tests: 2,
        failedTests: 1,
        passedTests: 1,
      });
      expect(jsonReport.tests).toHaveLength(2);
      expect(jsonReport.consoleLogs).toEqual([
        expect.objectContaining({
          testPath: 'interrupted.test.ts',
          content: expect.stringContaining('ready for interruption'),
        }),
      ]);
    } else {
      expect(mdSummary.counts).toMatchObject({
        tests: 0,
        failedTests: 0,
        passedTests: 0,
      });
      expect(mdOutput).toContain('No test failures reported.');
      expect(mdOutput).not.toContain('all tests passed');
      expect(jsonReport.summary).toMatchObject({
        tests: 0,
        failedTests: 0,
        passedTests: 0,
      });
      expect(jsonReport.tests).toEqual([]);
    }
  },
);
