import { describe, expect, it } from '@rstest/core';
import {
  replayLaunchLog,
  runBrowserCli,
  shouldRunHeadedBrowserTests,
} from './utils';

describe('browser mode - error handling', () => {
  it('fails when navigation replaces the headless runner document', async () => {
    const { cli, expectExecFailed } = await runBrowserCli('error', {
      args: ['tests/navigation.test.ts', '-t', 'replaces the runner document'],
    });

    await expectExecFailed();
    expect(cli.stdout + cli.stderr).toMatch(
      /Browser page navigated away while running .*navigation\.test\.ts/,
    );
  });

  it('allows same-document and child frame navigation', async () => {
    const { cli, expectExecSuccess } = await runBrowserCli('error', {
      args: ['tests/navigation.test.ts', '-t', 'keeps the runner document'],
    });

    await expectExecSuccess();
    expect(cli.stdout).toContain('Test Files 1 passed');
  });

  it('prints plain browser diffs and GitHub annotations in CI', async () => {
    const { cli, expectExecFailed } = await runBrowserCli('error', {
      args: ['tests/assertionError.test.ts'],
      env: {
        CI: 'true',
        GITHUB_ACTIONS: 'true',
        RSTEST_NO_AGENT: '1',
      },
      unsetEnv: ['NO_COLOR', 'FORCE_COLOR'],
      stripAnsi: false,
    });

    await expectExecFailed();
    expect(cli.stderr).toContain('- 2\n+ 1');
    expect(cli.stdout).toContain('::error');
    expect(cli.stdout).not.toContain('\u001b');
  });

  it('reports a test entry load failure as a failed file', async () => {
    const { cli, expectExecFailed } = await runBrowserCli('error', {
      args: ['tests/loadError.test.ts'],
    });

    await expectExecFailed();
    const output = `${cli.stdout}\n${cli.stderr}`;
    expect(output).toMatch(/✗.*loadError\.test\.ts/);
    expect(output).toContain('Test Files 1 failed');
    expect(output).toContain('BROWSER_ENTRY_LOAD_FAILURE');
    expect(output).not.toContain('Unhandled Error');
  });

  it('prints the cause of an error thrown while listing tests', async () => {
    const { cli, expectExecFailed } = await runBrowserCli('error', {
      command: 'list',
      args: ['tests/collectErrorCause.test.ts'],
    });

    await expectExecFailed();
    const output = `${cli.stdout}\n${cli.stderr}`;
    expect(output).toContain('Failed to load the test data');
    expect(output).toContain('Caused by: TypeError: fixture file is missing');
  });

  it('prints the cause of a worker fixture cleanup error', async () => {
    const { cli, expectExecFailed } = await runBrowserCli('error', {
      args: ['tests/workerFixtureCleanupCause.test.ts'],
    });

    await expectExecFailed();
    const output = `${cli.stdout}\n${cli.stderr}`;
    expect(output).toContain(
      'Worker fixture cleanup failed: Failed to close the connection',
    );
    expect(output).toContain('Caused by: TypeError: socket already closed');
  });

  it('prints the cause of a listed error whose stack is not text', async () => {
    const { cli, expectExecFailed } = await runBrowserCli('error', {
      command: 'list',
      args: ['tests/collectErrorStack.test.ts'],
    });

    await expectExecFailed();
    const output = `${cli.stdout}\n${cli.stderr}`;
    expect(output).toContain('Failed to read the test data');
    expect(output).toContain('Caused by: TypeError: remote store is offline');
    expect(output).not.toContain('is not a function');
  });

  it('prints the cause of a worker fixture cleanup error whose stack is not text', async () => {
    const { cli, expectExecFailed } = await runBrowserCli('error', {
      args: ['tests/workerFixtureCleanupStack.test.ts'],
    });

    await expectExecFailed();
    const output = `${cli.stdout}\n${cli.stderr}`;
    expect(output).toContain(
      'Worker fixture cleanup failed: Failed to end the session',
    );
    expect(output).toContain('Caused by: TypeError: session already ended');
    expect(output).not.toContain('Unhandled Reporter Error');
  });

  it('removes colors from browser assertion diffs with --no-color', async () => {
    const { cli, expectExecFailed } = await runBrowserCli('error', {
      args: ['--no-color', 'tests/assertionError.test.ts'],
      env: { RSTEST_NO_AGENT: '1', FORCE_COLOR: '1' },
      unsetEnv: ['NO_COLOR'],
      stripAnsi: false,
    });

    await expectExecFailed();
    expect(cli.stderr).toContain('- 2\n+ 1');
    expect(cli.stdout + cli.stderr).not.toContain('\u001b');
  });

  it('should handle runtime, assertion, and timeout errors', async () => {
    const { expectExecFailed, cli } = await runBrowserCli('error', {
      args: [
        'tests/runtimeError.test.ts',
        'tests/assertionError.test.ts',
        'tests/timeoutError.test.ts',
      ],
    });

    await expectExecFailed();
    expect(cli.stdout).toMatch(/fail|timeout/i);
    expect(cli.stdout).toMatch(/nonExistent|Cannot read/);
    expect(cli.stdout).toMatch(/expected.*to.*be/i);
    expect(cli.stderr).toContain('> 5 |     expect(1).toBe(2);');
    expect(cli.stderr).toMatch(/\n\s+\|\s+\^/);
  });

  it('reports an expect.element mismatch before the test timeout', async () => {
    const { cli, expectExecFailed } = await runBrowserCli('error', {
      args: ['tests/elementAssertionTimeout.test.ts'],
    });

    await expectExecFailed();
    const output = `${cli.stdout}\n${cli.stderr}`;
    expect(output).toContain('Expect "to.have.text"');
    expect(output).toContain('with timeout 5000ms');
    expect(output).not.toMatch(/timed out in 500ms/i);
  });

  it('caps explicit expect.element timeouts at the test deadline', async () => {
    const { cli, expectExecFailed } = await runBrowserCli('error', {
      args: [
        'tests/elementAssertionTimeout.test.ts',
        '--testNamePattern',
        'caps explicit element assertion timeout',
      ],
    });

    await expectExecFailed();
    const output = `${cli.stdout}\n${cli.stderr}`;
    const timeout = Number(
      output.match(/Expect "to\.have\.text" \[ with timeout (\d+)ms/)?.[1],
    );
    expect(timeout).toBeGreaterThan(0);
    expect(timeout).toBeLessThan(10_000);
  });

  it('caps explicit zero expect.element timeouts at the test deadline', async () => {
    const { cli, expectExecFailed } = await runBrowserCli('error', {
      args: [
        'tests/elementAssertionTimeout.test.ts',
        '--testNamePattern',
        'caps explicit zero element timeout',
      ],
    });

    await expectExecFailed();
    const output = `${cli.stdout}\n${cli.stderr}`;
    const timeout = Number(
      output.match(/Expect "to\.have\.text" \[ with timeout (\d+)ms/)?.[1],
    );
    expect(timeout).toBeGreaterThan(0);
    expect(timeout).toBeLessThan(10_000);
  });

  it('reports suite hook element mismatches before hook timeouts', async () => {
    const { cli, expectExecFailed } = await runBrowserCli('error', {
      args: [
        'tests/elementAssertionTimeout.test.ts',
        '--testNamePattern',
        'runs suite hooks',
      ],
    });

    await expectExecFailed();
    const output = `${cli.stdout}\n${cli.stderr}`;
    expect(output).toContain('Expect "to.have.text"');
    expect(output).not.toContain('beforeAll hook timed out in 2000ms');
    expect(output).not.toContain('afterAll hook timed out in 2000ms');
    expect(output).not.toContain('fixture setup timed out in 2000ms');
    expect(output).not.toContain('fixture cleanup timed out in 2000ms');
  });

  it('resets the element timeout before teardown hooks', async () => {
    const { cli, expectExecFailed } = await runBrowserCli('error', {
      args: ['tests/teardownElementAssertionTimeout.test.ts'],
    });

    await expectExecFailed();
    const output = `${cli.stdout}\n${cli.stderr}`;
    expect(output).toContain('Expect "to.have.text"');
    expect(output).not.toContain('afterEach hook timed out in 2000ms');
  });

  it('keeps concurrent suite hooks concurrent', async () => {
    const { expectExecSuccess } = await runBrowserCli('error', {
      args: ['tests/concurrentSuiteHooks.test.ts'],
    });

    await expectExecSuccess();
  });

  it('does not leak a concurrent suite hook deadline into a sibling test', async () => {
    const { expectExecSuccess } = await runBrowserCli('error', {
      args: ['tests/concurrentElementAssertionContext.test.ts'],
    });

    await expectExecSuccess();
  });

  it('activates the cleanup deadline during fixture cancellation', async () => {
    const { cli, expectExecFailed } = await runBrowserCli('error', {
      args: ['tests/fixtureCancellationCleanupTimeout.test.ts'],
    });

    await expectExecFailed();
    const output = `${cli.stdout}\n${cli.stderr}`;
    expect(output).toContain('fixture setup timed out in 1000ms');
    expect(output).toContain(
      'cancellation cleanup reached after element assertion',
    );
    expect(output).not.toContain('Expect "to.have.text"');
    expect(output).not.toContain('fixture cleanup timed out in 1000ms');
  });

  it('caps use-style fixture cleanup assertions', async () => {
    const { cli, expectExecFailed } = await runBrowserCli('error', {
      args: ['tests/useStyleFixtureCleanupTimeout.test.ts'],
    });

    await expectExecFailed();
    const output = `${cli.stdout}\n${cli.stderr}`;
    expect(output).toContain('Expect "to.have.text"');
    expect(output).not.toContain('fixture cleanup timed out in 1000ms');
  });

  it('fails startup when the browser config phase throws', async () => {
    const { cli } = await runBrowserCli('error', {
      args: ['-c', 'rstest.startupError.config.mts'],
      env: { DEBUG: 'rstest' },
    });

    await cli.exec;

    const output = `${cli.stdout}\n${cli.stderr}`;
    expect(cli.exec.exitCode).toBe(1);
    expect(output).toContain('Browser config failed intentionally');
    expect(output).not.toContain('Failed to run Rstest.');
    expect(output).toContain('Unhandled Error');
    expect(output).not.toMatch(/Test Files.*passed/);
    // Config-phase failure happens before prewarm runs, so no browser is launched.
    const { launched, closed } = replayLaunchLog(cli.log);
    expect(launched).toBe(0);
    expect(closed).toBe(0);
  });

  it('closes prewarmed browsers when the initial compile fails', async () => {
    const { cli } = await runBrowserCli('error', {
      args: ['-c', 'rstest.compileError.config.mts'],
      env: { DEBUG: 'rstest' },
    });

    await cli.exec;

    const output = `${cli.stdout}\n${cli.stderr}`;
    expect(cli.exec.exitCode).toBe(1);
    expect(output).toContain('Browser compile failed intentionally');
    const { launched, closed } = replayLaunchLog(cli.log);
    expect(launched).toBe(1);
    expect(closed).toBe(1);
  });

  it('should fail the file when an unhandled rejection escapes a test', async () => {
    const { cli } = await runBrowserCli('error', {
      args: ['tests/unhandledRejection.test.ts'],
    });

    await cli.exec;

    // The single test passes, but the escaped rejection must fail the file
    // (parity with node's uncaughtException/unhandledRejection capture).
    expect(cli.exec.exitCode).not.toBe(0);
    const output = `${cli.stdout}\n${cli.stderr}`;
    expect(output).toContain('Error: UNHANDLED_BROWSER_REJECTION');
    // Each escaped error is reported on its own, not as one list.
    expect(output).not.toContain('Unknown Error');
  });

  it('completes when a test file leaves fake timers enabled', async () => {
    for (const args of [
      ['tests/fakeTimersUnrestored.test.ts'],
      ['tests/fakeTimersUnrestored.test.ts', '--isolate=false'],
    ]) {
      const { cli, expectExecSuccess } = await runBrowserCli('error', {
        args,
      });

      await expectExecSuccess();
      expect(cli.stdout).toContain('Test Files 1 passed');
    }
  });

  it('reports an unhandled rejection when a test file leaves fake timers enabled', async () => {
    const { cli } = await runBrowserCli('error', {
      args: ['tests/fakeTimersUnhandledRejection.test.ts'],
    });

    await cli.exec;

    expect(cli.exec.exitCode).not.toBe(0);
    const output = `${cli.stdout}\n${cli.stderr}`;
    expect(output).toContain('Error: UNHANDLED_FAKE_TIMER_REJECTION');
  });

  it('logs browser error events without an error object without failing the file', async () => {
    const { cli, expectExecSuccess } = await runBrowserCli('error', {
      args: ['tests/errorEventWithoutError.test.ts'],
    });

    await expectExecSuccess();
    expect(cli.stdout).toContain('Test Files 1 passed');
    expect(cli.stderr).toContain('BROWSER_ERROR_REPORT_WITHOUT_ERROR');
  });

  it('keeps a zero poll timeout finite in Browser Mode', async () => {
    const { cli, expectExecFailed } = await runBrowserCli('error', {
      args: [
        '-c',
        'rstest.zeroPoll.config.mts',
        'tests/elementAssertionTimeout.test.ts',
      ],
    });

    await expectExecFailed();
    expect(`${cli.stdout}\n${cli.stderr}`).toContain('with timeout 1ms');
  });

  it('reports hook fixtures missing from browser tests', async () => {
    const { cli, expectExecFailed } = await runBrowserCli('error', {
      args: ['tests/hookFixtureMismatch.test.ts'],
    });

    await expectExecFailed();
    const output = `${cli.stdout}\n${cli.stderr}`;
    expect(output).toContain('Hook has unknown fixture "browserValue"');
    expect(output).not.toContain('browser hook received a missing fixture');
  });

  it('continues after one file fixture cleanup times out', async () => {
    const { cli, expectExecFailed } = await runBrowserCli('error', {
      args: [
        'tests/aFileFixtureCleanupTimeout.test.ts',
        'tests/bAfterFileFixtureCleanupTimeout.test.ts',
        '--pool.maxWorkers=1',
      ],
    });

    await expectExecFailed();
    const output = `${cli.stdout}\n${cli.stderr}`;
    expect(output).toContain(
      'File fixture cleanup did not finish within 10000ms',
    );
    expect(output).toContain(
      'RSTEST_BROWSER_CONTINUED_AFTER_FILE_CLEANUP_TIMEOUT',
    );
    expect(output).toMatch(/Test Files.*1 failed.*1 passed/);
  });

  it.runIf(shouldRunHeadedBrowserTests)(
    'continues headed execution after one file fixture cleanup times out',
    async () => {
      const { cli, expectExecFailed } = await runBrowserCli('error', {
        args: [
          '--browser.headless',
          'false',
          'tests/aFileFixtureCleanupTimeout.test.ts',
          'tests/bAfterFileFixtureCleanupTimeout.test.ts',
        ],
      });

      await expectExecFailed();
      const output = `${cli.stdout}\n${cli.stderr}`;
      expect(output).toContain(
        'File fixture cleanup did not finish within 10000ms',
      );
      expect(output).toContain(
        'RSTEST_BROWSER_CONTINUED_AFTER_FILE_CLEANUP_TIMEOUT',
      );
      expect(output).toMatch(/Test Files.*1 failed.*1 passed/);
    },
  );
});
