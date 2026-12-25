import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@rstest/core';
import { runRstestCli } from '../scripts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const outputPath = join(__dirname, '.tmp', 'rstest-report.json');

describe('json reporter', () => {
  it('should print structured JSON to stdout', async () => {
    const { cli } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'junit', '--reporters', 'json'],
      unsetEnv: ['npm_execpath'],
      options: {
        nodeOptions: {
          cwd: __dirname,
        },
      },
    });

    await cli.exec;
    await cli.waitForStreamsEnd();

    expect(cli.exec.process?.exitCode).toBe(1);

    expect(cli.stdout.startsWith('{\n')).toBe(true);
    const report = JSON.parse(cli.stdout);

    expect(report.tool).toBe('rstest');
    expect(report.status).toBe('failed');
    expect(report.summary).toEqual({
      testFiles: 1,
      failedFiles: 1,
      tests: 3,
      failedTests: 1,
      passedTests: 1,
      skippedTests: 1,
      todoTests: 0,
      flakyTests: 0,
    });
    expect(report.files[0].testPath).toBe('fixtures/junit.test.ts');
    expect(report.tests[0].testPath).toBe('fixtures/junit.test.ts');
    expect(report.files[0].relativeTestPath).toBeUndefined();
    expect(report.files[0].summary).toBeUndefined();
    expect(report.tests[0].relativeTestPath).toBeUndefined();
    expect(report.tests[0].fullName).toBe('Junit test > should pass');
    expect(report.tests[1].errors[0].message).toContain("expected 'hi' to be");
  });

  it('should write JSON report to file', async ({ onTestFinished }) => {
    fs.rmSync(outputPath, { force: true });

    onTestFinished(() => {
      fs.rmSync(outputPath, { force: true });
      fs.rmSync(join(__dirname, '.tmp'), { recursive: true, force: true });
    });

    const { cli } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'junit', '-c', './rstest.jsonReporter.config.mts'],
      onTestFinished,
      options: {
        nodeOptions: {
          cwd: __dirname,
        },
      },
    });

    await cli.exec;
    await cli.waitForStreamsEnd();

    expect(cli.exec.process?.exitCode).toBe(1);
    expect(cli.stdout).toContain('Rstest v');
    expect(fs.existsSync(outputPath)).toBe(true);

    const report = JSON.parse(fs.readFileSync(outputPath, 'utf-8'));

    expect(report.status).toBe('failed');
    expect(report.durationMs.tests).toBeGreaterThan(0);
    expect(report.files).toHaveLength(1);
    expect(report.tests).toHaveLength(3);
    expect(report.tests[2].status).toBe('skipped');
  });

  it('should keep the cause of an unhandled error', async () => {
    const { cli } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        '-c',
        './rstest.globalSetupCause.config.mts',
        '--reporters',
        'json',
      ],
      options: {
        nodeOptions: {
          cwd: __dirname,
        },
      },
    });

    await cli.exec;
    await cli.waitForStreamsEnd();

    expect(cli.exec.process?.exitCode).toBe(1);

    expect(cli.stdout.startsWith('{\n')).toBe(true);
    const report = JSON.parse(cli.stdout);

    expect(report.status).toBe('error');
    expect(report.unhandledErrors).toEqual([
      expect.objectContaining({
        name: 'Error',
        message: 'Failed to start the test database',
        cause: expect.objectContaining({
          name: 'Error',
          message: 'connect ECONNREFUSED 127.0.0.1:5432',
          stack: expect.stringMatching(/at connect .*globalSetup\.ts:2:9/),
        }),
      }),
    ]);
  });

  it('should write the report when a reporter hook throws an assertion error', async () => {
    const { cli } = await runRstestCli({
      command: 'rstest',
      args: ['run', '-c', './rstest.reporterCause.config.mts'],
      options: {
        nodeOptions: {
          cwd: __dirname,
        },
      },
    });

    await cli.exec;
    await cli.waitForStreamsEnd();

    expect(cli.exec.process?.exitCode).toBe(1);

    expect(cli.stdout.startsWith('{\n')).toBe(true);
    const report = JSON.parse(cli.stdout);

    expect(report.status).toBe('error');
    expect(report.unhandledErrors).toEqual([
      expect.objectContaining({
        message: expect.stringContaining(
          'Reporter CountReporter (#2) onTestFileResult failed',
        ),
        cause: expect.objectContaining({
          name: 'AssertionError',
          message: expect.stringContaining('1n !== 2n'),
          stack: expect.stringMatching(/assertReporter\.mjs:5:12/),
        }),
      }),
    ]);
  });

  it('should include flakyTests in summary for tests that pass after retry', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        '-c',
        './rstest.githubActions.flaky.config.mts',
        '--reporters',
        'json',
      ],
      onTestFinished,
      options: {
        nodeOptions: {
          cwd: __dirname,
        },
      },
    });

    await cli.exec;
    await cli.waitForStreamsEnd();

    expect(cli.exec.process?.exitCode).toBe(0);

    expect(cli.stdout.startsWith('{\n')).toBe(true);
    const report = JSON.parse(cli.stdout);

    expect(report.status).toBe('passed');
    expect(report.summary).toEqual({
      testFiles: 1,
      failedFiles: 0,
      tests: 1,
      failedTests: 0,
      passedTests: 1,
      skippedTests: 0,
      todoTests: 0,
      flakyTests: 1,
    });
    expect(report.tests[0].retryCount).toBe(1);
    expect(report.tests[0].retryErrors[0].message).toContain(
      'expected 1 to be 2',
    );
  });
});
