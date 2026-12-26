import { readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@rstest/core';
import { runRstestCli } from '../scripts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const canRunHeadedPlaywrightTests =
  process.platform === 'darwin' ||
  process.platform === 'win32' ||
  (process.platform === 'linux' &&
    Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY));

const shouldRunHeadedPlaywrightTests =
  canRunHeadedPlaywrightTests &&
  Boolean(process.env.CI || process.env.RSTEST_E2E_RUN_HEADED);

describe('@rstest/playwright', () => {
  it.for([
    { stage: 'trace', result: 'pass' },
    { stage: 'trace', result: 'fail' },
    { stage: 'trace', result: 'timeout' },
    { stage: 'trace-and-close', result: 'pass' },
    { stage: 'trace-and-close', result: 'fail' },
    { stage: 'trace-and-close', result: 'timeout' },
    { stage: 'close', result: 'pass' },
    { stage: 'close', result: 'fail' },
    { stage: 'close', result: 'timeout' },
    { stage: 'browser', result: 'fail' },
  ])(
    'bounds stalled $stage cleanup after body $result',
    async ({ stage, result }) => {
      const { cli } = await runRstestCli({
        command: 'rstest',
        args: [
          'run',
          'cleanup-timeout.test.ts',
          '--pool.maxWorkers=1',
          '--pool',
          process.env.RSTEST_POOL_TYPE ?? 'forks',
          '--testTimeout=2000',
        ],
        options: {
          nodeOptions: {
            cwd: join(__dirname, 'fixtures'),
            env: {
              RSTEST_E2E_CLEANUP_STAGE: stage,
              RSTEST_E2E_CLEANUP_RESULT: result,
            },
          },
        },
      });
      // If the CLI hangs, the outer test timeout triggers runRstestCli's process-tree cleanup.
      await cli.exec;
      expect(cli.exec.process?.signalCode).toBeNull();
      expect(cli.exec.process?.exitCode).toBe(1);
      expect(cli.log).toContain(`RSTEST_PLAYWRIGHT_STALLED_${stage}`);
      const operation = stage.startsWith('trace')
        ? 'tracing.stop'
        : stage === 'close'
          ? 'context.close'
          : 'browser.close';
      expect(cli.log).toContain(`Playwright ${operation} timed out in 200ms`);
      if (stage !== 'browser') {
        expect(cli.stdout).toContain(
          'RSTEST_PLAYWRIGHT_TIMEOUT_BROWSER_CLOSED',
        );
        expect(cli.stdout).toContain('RSTEST_PLAYWRIGHT_TIMEOUT_RECOVERED');
      }
      if (stage.startsWith('trace')) {
        expect(cli.stdout).toContain(
          'RSTEST_PLAYWRIGHT_TIMEOUT_CONTEXT_CLOSED',
        );
      }
      if (stage === 'trace-and-close') {
        expect(cli.log).toContain('injected context close failure');
      }
      if (result === 'fail') {
        expect(cli.log).toContain('original body failure');
      } else if (result === 'timeout') {
        expect(cli.log).toContain('test timed out in 2000ms');
      }
    },
  );

  it('runs with Playwright fixtures and assertions', async () => {
    const { cli, expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'index.test.ts', 'debug.test.ts'],
      options: {
        nodeOptions: {
          cwd: join(__dirname, 'fixtures'),
          env: {
            RSTEST_PLAYWRIGHT_TRACE: 'off',
          },
        },
      },
    });

    await expectExecSuccess();
    expect(cli.stdout).toContain('RSTEST_PLAYWRIGHT_E2E_OK');
    expect(cli.stdout).toContain('RSTEST_PLAYWRIGHT_NAMED_FIXTURE_CLEANUP_OK');
    expect(cli.stdout).toContain('RSTEST_PLAYWRIGHT_FILE_FIXTURE_CLEANUP_OK');
    expect(cli.stdout).toContain('RSTEST_PLAYWRIGHT_DEBUG_OFF');
    expect(cli.stdout).toContain('Test Files 2 passed');
  });

  it.for(['forks', 'vmThreads'])(
    'only resolves directly destructured test.for fixtures (%s)',
    async (pool) => {
      const { cli, expectExecSuccess } = await runRstestCli({
        command: 'rstest',
        args: [
          'run',
          '--pool.maxWorkers=1',
          '--pool',
          pool,
          'for-fixtures.test.ts',
          'config-second.test.ts',
        ],
        options: {
          nodeOptions: {
            cwd: join(__dirname, 'fixtures'),
          },
        },
      });

      await expectExecSuccess();
      expect(cli.stdout).toContain('RSTEST_PLAYWRIGHT_FOR_FIXTURES_OK');
      expect(cli.stdout).toContain('RSTEST_PLAYWRIGHT_CONFIG_OK');
      expect(cli.stdout).toContain('RSTEST_PLAYWRIGHT_CONFIG_SECOND_FILE_OK');
      expect(cli.stdout).toContain('RSTEST_PLAYWRIGHT_RUNTIME_EXTEND_OK');
    },
  );

  it.for(['forks', 'vmThreads'])(
    'cleans Playwright config between projects with isolate false (%s)',
    async (pool) => {
      const { cli, expectExecSuccess } = await runRstestCli({
        command: 'rstest',
        args: ['run', '--pool.maxWorkers=1', '--pool', pool],
        options: {
          nodeOptions: {
            cwd: join(__dirname, 'fixtures', 'project-config'),
          },
        },
      });

      await expectExecSuccess();
      expect(cli.stdout).toContain(
        'RSTEST_PLAYWRIGHT_CONFIG_PROJECT_ISOLATED_OK',
      );
    },
  );

  it.for([
    { timeout: '', withoutHelper: '' },
    { timeout: '100', withoutHelper: '' },
    { timeout: '100', withoutHelper: 'true' },
  ])(
    'applies Playwright assertion timeout config ($timeout, without helper: $withoutHelper)',
    async ({ timeout, withoutHelper }) => {
      const { cli, expectExecSuccess } = await runRstestCli({
        command: 'rstest',
        args: [
          'run',
          'expect-timeout.test.ts',
          '-t',
          'uses configurable|keeps assertion',
        ],
        options: {
          nodeOptions: {
            cwd: join(__dirname, 'fixtures'),
            env: {
              RSTEST_E2E_POLL_TIMEOUT: timeout,
              RSTEST_E2E_NO_PLAYWRIGHT_CONFIG: withoutHelper,
            },
          },
        },
      });

      await expectExecSuccess();
      expect(cli.stdout).toContain('RSTEST_PLAYWRIGHT_EXPECT_TIMEOUT_OK');
    },
  );

  it('provides E2E test, hook, and polling defaults', async () => {
    const { cli, expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'expect-timeout.test.ts', '-t', 'E2E defaults'],
      options: { nodeOptions: { cwd: join(__dirname, 'fixtures') } },
    });

    await expectExecSuccess();
    expect(cli.stdout).toContain('RSTEST_PLAYWRIGHT_TEST_DEFAULT_OK');
    expect(cli.stdout).toContain('RSTEST_PLAYWRIGHT_HOOK_DEFAULT_OK');
    expect(cli.stdout).toContain('RSTEST_PLAYWRIGHT_POLL_DEFAULT_OK');
  });

  it.for([
    {
      name: 'test',
      pattern: 'allows tests',
      args: ['--testTimeout=100'],
      env: {},
    },
    {
      name: 'hook',
      pattern: 'allows hooks',
      args: ['--hookTimeout=100'],
      env: {},
    },
    {
      name: 'poll',
      pattern: 'allows polling',
      args: [],
      env: { RSTEST_E2E_POLL_TIMEOUT: '100' },
    },
  ])(
    'honors explicit E2E timeout overrides ($name)',
    async ({ pattern, args, env }) => {
      const { cli, expectExecFailed } = await runRstestCli({
        command: 'rstest',
        args: ['run', 'expect-timeout.test.ts', '-t', pattern, ...args],
        options: { nodeOptions: { cwd: join(__dirname, 'fixtures'), env } },
      });

      await expectExecFailed();
      expect(cli.stdout + cli.stderr).toContain('100ms');
    },
  );

  it('preserves Playwright assertion errors at the timeout deadline', async () => {
    const { cli, expectExecFailed } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'expect-timeout.test.ts', '-t', 'preserves the locator'],
      options: {
        nodeOptions: {
          cwd: join(__dirname, 'fixtures'),
        },
      },
    });

    await expectExecFailed();
    expect(cli.stdout).toContain('Expected locator to be visible.');
    expect(cli.stdout).not.toContain(
      'Playwright assertion timed out after 0ms.',
    );
  });

  it('caps explicit Playwright assertion timeouts at the test deadline', async () => {
    const { cli, expectExecFailed } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        'expect-timeout.test.ts',
        '-t',
        'caps explicit assertion timeout',
      ],
      options: { nodeOptions: { cwd: join(__dirname, 'fixtures') } },
    });

    await expectExecFailed();
    expect(cli.stdout).toContain('Expected locator to be visible.');
    expect(cli.stdout).not.toMatch(/test timed out in \d+ms/i);
  });

  it('reuses and cleans up a browser across worker files', async () => {
    const cleanupMarker = join(
      __dirname,
      'fixtures',
      'browser-reuse-cleanup.txt',
    );
    await rm(cleanupMarker, { force: true });

    const { cli, expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        '--globals',
        '--pool.maxWorkers=1',
        'browser-reuse-a.test.ts',
        'browser-reuse-b.test.ts',
      ],
      options: {
        nodeOptions: {
          cwd: join(__dirname, 'fixtures'),
        },
      },
    });

    await expectExecSuccess();
    expect(cli.stdout).toContain('RSTEST_PLAYWRIGHT_CROSS_FILE_FIRST_OK');
    expect(cli.stdout).toContain('RSTEST_PLAYWRIGHT_CROSS_FILE_REUSE_OK');
    expect(cli.stdout).toContain('Test Files 2 passed');
    await expect(readFile(cleanupMarker, 'utf8')).resolves.toBe(
      'RSTEST_PLAYWRIGHT_CROSS_FILE_CLEANUP_OK',
    );
    await rm(cleanupMarker, { force: true });
  });

  it('writes Playwright trace debug artifacts', async () => {
    const { cli, expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'trace.test.ts'],
      options: {
        nodeOptions: {
          cwd: join(__dirname, 'fixtures'),
        },
      },
    });

    await expectExecSuccess();
    expect(cli.stdout).toContain('RSTEST_PLAYWRIGHT_TRACE_OK');
    expect(cli.stdout).toContain('RSTEST_PLAYWRIGHT_TRACE_RETRY_OK');
    expect(cli.stdout).toContain('RSTEST_PLAYWRIGHT_TRACE_FIRST_RETRY_OK');
    expect(cli.stdout).toContain('RSTEST_PLAYWRIGHT_TRACE_ALL_RETRIES_OK');
    expect(cli.stdout).toContain('[rstest-playwright] Trace saved:');
  });

  it('attaches Playwright trace artifacts to test results for json and md reporters', async () => {
    const jsonRun = await runRstestCli({
      command: 'rstest',
      args: ['run', 'trace.test.ts', '--reporters=json'],
      options: {
        nodeOptions: {
          cwd: join(__dirname, 'fixtures'),
        },
      },
    });

    await jsonRun.expectExecSuccess();
    const jsonStart = jsonRun.cli.stdout.indexOf('{');
    const jsonReport = JSON.parse(jsonRun.cli.stdout.slice(jsonStart)) as {
      tests: Array<{
        name: string;
        attachments?: Array<{
          name: string;
          path: string;
          contentType?: string;
          retryCount?: number;
        }>;
      }>;
    };
    const byName = new Map(jsonReport.tests.map((test) => [test.name, test]));

    expect(
      byName.get('writes Playwright trace debug artifacts')?.attachments,
    ).toEqual([
      {
        name: 'trace',
        path: expect.stringMatching(
          /^\.rstest test traces\/writes-Playwright-trace-debug-artifacts-[0-9a-f]+\/trace\.zip$/,
        ),
        contentType: 'application/zip',
      },
      {
        name: 'trace-summary',
        path: expect.stringMatching(
          /^\.rstest test traces\/writes-Playwright-trace-debug-artifacts-[0-9a-f]+\/trace-summary\.json$/,
        ),
        contentType: 'application/json',
      },
      {
        name: 'trace-debug',
        path: expect.stringMatching(
          /^\.rstest test traces\/writes-Playwright-trace-debug-artifacts-[0-9a-f]+\/debug\.md$/,
        ),
        contentType: 'text/markdown',
      },
    ]);
    expect(
      byName.get('does not trace a passing initial attempt')?.attachments,
    ).toBeUndefined();
    expect(
      byName
        .get('keeps retry trace attempts separate')
        ?.attachments?.map((a) => [a.name, a.retryCount]),
    ).toEqual([
      ['trace', 0],
      ['trace-summary', 0],
      ['trace-debug', 0],
      ['trace', 1],
      ['trace-summary', 1],
      ['trace-debug', 1],
    ]);
    expect(
      byName
        .get('traces only the first retry')
        ?.attachments?.map((a) => [a.name, a.retryCount]),
    ).toEqual([
      ['trace', 1],
      ['trace-summary', 1],
      ['trace-debug', 1],
    ]);

    const mdRun = await runRstestCli({
      command: 'rstest',
      args: ['run', 'trace-on-finished-failure.test.ts', '--reporters=md'],
      options: {
        nodeOptions: {
          cwd: join(__dirname, 'fixtures'),
        },
      },
    });

    await mdRun.cli.exec;
    expect(mdRun.cli.exec.process?.exitCode).toBe(1);
    const detailsMatch = mdRun.cli.stdout.match(
      /details:\n\n```json\n([\s\S]*?)\n```/,
    );
    expect(detailsMatch).toBeTruthy();
    const details = JSON.parse(detailsMatch![1]!);
    expect(details.attachments).toEqual([
      {
        name: 'trace',
        path: expect.stringMatching(
          /^\.rstest-on-finished-traces\/retains-trace-when-onTestFinished-fails-[0-9a-f]+\/trace\.zip$/,
        ),
        contentType: 'application/zip',
      },
      {
        name: 'trace-summary',
        path: expect.stringMatching(
          /^\.rstest-on-finished-traces\/retains-trace-when-onTestFinished-fails-[0-9a-f]+\/trace-summary\.json$/,
        ),
        contentType: 'application/json',
      },
      {
        name: 'trace-debug',
        path: expect.stringMatching(
          /^\.rstest-on-finished-traces\/retains-trace-when-onTestFinished-fails-[0-9a-f]+\/debug\.md$/,
        ),
        contentType: 'text/markdown',
      },
    ]);
  });

  it('can enable Playwright trace from env', async () => {
    const { cli, expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'trace-env.test.ts'],
      options: {
        nodeOptions: {
          cwd: join(__dirname, 'fixtures'),
          env: {
            RSTEST_PLAYWRIGHT_TRACE: 'on-first-retry',
            RSTEST_PLAYWRIGHT_TRACE_OUTPUT_DIR: '.rstest-env-traces',
          },
        },
      },
    });

    await expectExecSuccess();
    expect(cli.stdout).toContain('RSTEST_PLAYWRIGHT_TRACE_ENV_OK');
    expect(cli.stdout).toContain('[rstest-playwright] Trace saved:');
  });

  it('lets Playwright trace fixture config override env', async () => {
    const { cli, expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'trace-env-priority.test.ts'],
      options: {
        nodeOptions: {
          cwd: join(__dirname, 'fixtures'),
          env: {
            RSTEST_PLAYWRIGHT_TRACE: 'on',
            RSTEST_PLAYWRIGHT_TRACE_OUTPUT_DIR: '.rstest-env-priority-traces',
          },
        },
      },
    });

    await expectExecSuccess();
    expect(cli.stdout).toContain('RSTEST_PLAYWRIGHT_TRACE_PRIORITY_OK');
    expect(cli.stdout).not.toContain('[rstest-playwright] Trace saved:');
  });

  it('retains Playwright trace when onTestFinished fails', async () => {
    const { cli } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'trace-on-finished-failure.test.ts'],
      options: {
        nodeOptions: {
          cwd: join(__dirname, 'fixtures'),
        },
      },
    });

    await cli.exec;
    expect(cli.exec.process?.exitCode).toBe(1);
    expect(cli.stdout).toContain('RSTEST_PLAYWRIGHT_TRACE_ON_FINISHED_FAIL_OK');
  });

  it('retains Playwright trace when later fixture teardown fails', async () => {
    const { cli } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'trace-teardown-failure.test.ts'],
      options: {
        nodeOptions: {
          cwd: join(__dirname, 'fixtures'),
        },
      },
    });

    await cli.exec;
    expect(cli.exec.process?.exitCode).toBe(1);
    expect(cli.stdout).toContain('RSTEST_PLAYWRIGHT_TRACE_TEARDOWN_FAIL_OK');
  });

  it('finalizes Playwright trace when context close fails', async () => {
    const { cli } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'trace-context-close-failure.test.ts'],
      options: {
        nodeOptions: {
          cwd: join(__dirname, 'fixtures'),
        },
      },
    });

    await cli.exec;
    expect(cli.exec.process?.exitCode).toBe(1);
    expect(cli.stdout).toContain(
      'RSTEST_PLAYWRIGHT_TRACE_CONTEXT_CLOSE_FAIL_OK',
    );
  });

  it('keeps Playwright resources alive for failure diagnostics', async () => {
    const { cli } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'failure-diagnostics.test.ts'],
      options: {
        nodeOptions: {
          cwd: join(__dirname, 'fixtures'),
        },
      },
    });

    await cli.exec;
    expect(cli.exec.process?.exitCode).toBe(1);
    expect(cli.stdout).toContain('RSTEST_PLAYWRIGHT_FAILURE_DIAGNOSTICS_OK');
  });

  it('cleans up request and serve fixtures after another fixture fails', async () => {
    const { cli, expectExecFailed } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'cleanup-failure.test.ts'],
      options: {
        nodeOptions: {
          cwd: join(__dirname, 'fixtures'),
        },
      },
    });

    await expectExecFailed();
    expect(cli.log).toContain('user cleanup failed');
    expect(cli.stdout).toContain('RSTEST_PLAYWRIGHT_CLEANUP_OK');
  });

  it('reports extended hook fixtures missing from base tests', async () => {
    const { cli, expectExecFailed } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'hook-fixture-mismatch.test.ts'],
      options: {
        nodeOptions: {
          cwd: join(__dirname, 'fixtures'),
        },
      },
    });

    await expectExecFailed();
    const output = `${cli.stdout}\n${cli.stderr}`;
    expect(output).toContain('Hook has unknown fixture "customValue"');
    expect(output).not.toContain('Playwright hook received a missing fixture');
  });

  it('does not write retained traces for passing tests', async () => {
    const { cli, expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'trace-retain-pass.test.ts'],
      options: {
        nodeOptions: {
          cwd: join(__dirname, 'fixtures'),
        },
      },
    });

    await expectExecSuccess();
    expect(cli.stdout).toContain('RSTEST_PLAYWRIGHT_RETAIN_PASS_OK');
    expect(cli.stdout).not.toContain('[rstest-playwright] Trace saved:');
  });

  it.skipIf(!shouldRunHeadedPlaywrightTests)(
    'can opt into headed debug mode from a test',
    { timeout: 60_000 },
    async () => {
      const { cli, expectExecSuccess } = await runRstestCli({
        command: 'rstest',
        args: ['run', 'debug.test.ts'],
        options: {
          nodeOptions: {
            cwd: join(__dirname, 'fixtures'),
            env: {
              RSTEST_PLAYWRIGHT_E2E_DEBUG: 'true',
            },
          },
        },
      });

      await expectExecSuccess();
      expect(cli.stdout).toContain('RSTEST_PLAYWRIGHT_DEBUG_ON');
    },
  );
});
