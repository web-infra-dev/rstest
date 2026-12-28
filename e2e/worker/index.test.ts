import { fork } from 'node:child_process';
import { once } from 'node:events';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@rstest/core';
import { runRstestCli } from '../scripts/';
import { coreDist } from '../scripts/utils';

const __filename = fileURLToPath(import.meta.url);

const __dirname = dirname(__filename);
const fixtureDir = join(__dirname, 'fixtures');
const workerEntry = join(coreDist, 'worker.js');

describe('test worker behavior', () => {
  for (const mode of ['SIGINT', 'disconnect']) {
    describe.skipIf(process.platform === 'win32' && mode === 'SIGINT')(
      `built worker (${mode})`,
      () => {
        it.for([mode])(
          'honors the host termination policy in the built worker (%s)',
          async (mode) => {
            const child = fork(workerEntry, [], {
              // An active handle prevents a missing disconnect handler from passing
              // merely because the worker has no other work keeping it alive.
              execArgv: [
                '--import',
                'data:text/javascript,setInterval(() => {}, 1000)',
              ],
              stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
            });
            const exited = once(child, 'exit');
            try {
              const started = once(child, 'message', {
                signal: AbortSignal.timeout(5000),
              });
              child.send({
                __rstest_worker_request__: true,
                request: { type: 'start', workerId: 1 },
              });
              const [message] = await started;
              expect(message).toMatchObject({
                __rstest_worker_response__: true,
                response: { type: 'started', pid: child.pid },
              });

              if (mode === 'SIGINT') {
                child.kill('SIGINT');
                expect(
                  await Promise.race([
                    exited.then(() => 'exited'),
                    delay(100, 'alive'),
                  ]),
                ).toBe('alive');
                child.kill('SIGTERM');
                expect(
                  await Promise.race([
                    exited,
                    delay(1000, 'still alive', { ref: false }),
                  ]),
                ).toEqual([null, 'SIGTERM']);
              } else {
                child.disconnect();
                expect(
                  await Promise.race([
                    exited,
                    delay(1000, 'still alive', { ref: false }),
                  ]),
                ).toEqual([0, null]);
              }
            } finally {
              if (child.exitCode === null && child.signalCode === null) {
                child.kill('SIGKILL');
              }
              await exited;
            }
          },
        );
      },
    );
  }

  it.for(['run', 'list'])(
    'does not swallow an uncaught error during VM handler handoff (%s)',
    async (command) => {
      const { expectExecFailed, cli } = await runRstestCli({
        command: 'rstest',
        args: [command, 'unhandledRejection.test.ts', '--pool', 'vmThreads'],
        options: {
          nodeOptions: {
            cwd: fixtureDir,
            env: { RSTEST_VM_TEARDOWN_ERROR: 'true' },
          },
        },
      });
      await expectExecFailed();
      expect(cli.log).toContain('VM_TEARDOWN_UNCAUGHT');
    },
  );

  it.for(['forks', 'threads'])(
    'reports late errors from a previous file once at run level (%s)',
    async (pool, { onTestFinished }) => {
      const { expectExecFailed, cli } = await runRstestCli({
        command: 'rstest',
        args: [
          'run',
          '--isolate',
          'false',
          '--pool',
          pool,
          '--pool.maxWorkers',
          '1',
          '--reporters',
          'json',
        ],
        onTestFinished,
        unsetEnv: ['npm_execpath'],
        options: { nodeOptions: { cwd: join(fixtureDir, 'lateErrors') } },
      });

      await expectExecFailed();
      expect(cli.exec.process?.exitCode).toBe(1);
      const report = JSON.parse(cli.stdout);
      expect(report.status).toBe('error');
      expect(report.summary).toMatchObject({
        testFiles: 2,
        failedFiles: 0,
        passedTests: 2,
      });
      expect(report.unhandledErrors).toHaveLength(2);
      expect(report.unhandledErrors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'unhandledRejection',
            message: 'LATE_REJECTION',
          }),
          expect.objectContaining({
            name: 'uncaughtException',
            message: 'LATE_EXCEPTION',
            cause: expect.objectContaining({
              name: 'TypeError',
              message: 'LATE_CAUSE',
            }),
          }),
        ]),
      );
      expect(cli.stderr).not.toContain('Worker stderr');
    },
  );

  it('reports a rejection left by a nested timer without worker cleanup', async () => {
    const { expectExecFailed, cli } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'rejectionInNestedTimer.test.ts', '--pool', 'vmThreads'],
      options: { nodeOptions: { cwd: fixtureDir } },
    });

    await expectExecFailed();
    expect(cli.log).toContain('NESTED_TIMER_REJECTION');
  });

  it.for(['forks', 'threads', 'vmForks', 'vmThreads'])(
    'reports a rejection left by nested unreferenced timers (%s)',
    async (pool) => {
      const { expectExecFailed, cli } = await runRstestCli({
        command: 'rstest',
        args: ['run', 'rejectionInUnrefTimers.test.ts', '--pool', pool],
        options: { nodeOptions: { cwd: fixtureDir } },
      });

      await expectExecFailed();
      expect(cli.log).toContain('UNREF_TIMER_REJECTION');
      expect(cli.log).toMatch(/Test Files\s+1 failed/);
    },
  );

  it.for(['run', 'list'])(
    'reports a timer rejection left by worker cleanup (%s)',
    async (command) => {
      const { expectExecFailed, cli } = await runRstestCli({
        command: 'rstest',
        args: [
          command,
          'rejectionInWorkerCleanup.test.ts',
          '--pool',
          'vmThreads',
        ],
        options: { nodeOptions: { cwd: fixtureDir } },
      });

      await expectExecFailed();
      expect(cli.log).toContain('WORKER_CLEANUP_REJECTION');
    },
  );

  it('should output node warnings correctly', async () => {
    const { expectExecSuccess, expectStderrLog, cli } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'node.warning.test.ts'],
      options: {
        nodeOptions: {
          cwd: fixtureDir,
        },
      },
    });

    await expectExecSuccess();
    expectStderrLog(/MaxListenersExceededWarning/);
    // ExperimentalWarning should be suppressed
    expect(cli.log).not.toContain('ExperimentalWarning');
  });

  it('reports the crashing case as failed and includes worker stderr when worker exits unexpectedly', async () => {
    const marker = 'RSTEST_WORKER_PANIC_MARKER';
    const { expectExecFailed, cli } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'worker.panic.test.ts'],
      options: {
        nodeOptions: {
          cwd: fixtureDir,
        },
      },
    });

    await expectExecFailed();
    expect(cli.log).toContain('Worker exited unexpectedly');
    expect(cli.log).toContain(`Worker stderr before exit:\n  ${marker}`);
    expect(cli.log).not.toContain('Maybe relevant test case');
    expect(cli.log).not.toContain('The below test cases may be relevant');
    // The case that was running at crash time is attributed as a failed test
    // case rather than silently dropped from the counts (#1535).
    expect(
      cli.log,
      'case running at crash time is reported by name (#1535)',
    ).toMatch(
      /FAIL\s+.*worker\.panic\.test\.ts > worker panic > should crash the worker process/,
    );
    expect(
      cli.stdout,
      'crashed case counted as a failed test, not dropped (#1535)',
    ).toMatch(/Tests\s+1 failed/);
  });

  it('lets pool.execArgv override the heap limit inherited from the host', async ({
    onTestFinished,
  }) => {
    const { expectExecSuccess, cli } = await runRstestCli({
      command: 'node',
      args: [
        '--max-old-space-size=96',
        join(coreDist, '../bin/rstest.js'),
        'run',
        'worker.heap.test.ts',
        '-c',
        'worker.heap.config.ts',
      ],
      onTestFinished,
      options: {
        nodeOptions: {
          cwd: fixtureDir,
        },
      },
    });

    await expectExecSuccess();
    expect(cli.stdout).toMatch(/Tests\s+1 passed/);
  });

  it('does not forward host V8 flags to threads workers', async ({
    onTestFinished,
  }) => {
    const { expectExecSuccess } = await runRstestCli({
      command: 'node',
      args: [
        '--max-old-space-size=512',
        join(coreDist, '../bin/rstest.js'),
        'run',
        'node.warning.test.ts',
        '--pool',
        'threads',
      ],
      onTestFinished,
      options: {
        nodeOptions: {
          cwd: fixtureDir,
        },
      },
    });

    await expectExecSuccess();
  });

  it('does not forward the host inspector flag to fork workers', async ({
    onTestFinished,
  }) => {
    const { expectExecSuccess, cli } = await runRstestCli({
      command: 'node',
      args: [
        '--inspect=127.0.0.1:0',
        join(coreDist, '../bin/rstest.js'),
        'run',
        'node.warning.test.ts',
      ],
      onTestFinished,
      options: {
        nodeOptions: {
          cwd: fixtureDir,
        },
      },
    });

    await expectExecSuccess();
    // Only the host opens an inspector; a forwarded flag would add one per worker.
    expect(cli.log.match(/Debugger listening on/g)).toHaveLength(1);
  });

  it('should handle unhandledRejection error correctly', async () => {
    const { expectExecFailed, expectStderrLog } = await runRstestCli({
      command: 'rstest',
      args: ['run', 'unhandledRejection.test.ts'],
      options: {
        nodeOptions: {
          cwd: fixtureDir,
        },
      },
    });

    await expectExecFailed();
    expectStderrLog(/AssertionError: expected 'hello' to be 'hii'/);
  });

  it.for(['forks', 'threads', 'vmForks', 'vmThreads'])(
    'reports a rejection left in a microtask without crashing the worker (%s)',
    async (pool) => {
      const { expectExecFailed, cli } = await runRstestCli({
        command: 'rstest',
        args: [
          'run',
          'rejectionWithoutTimers.test.ts',
          'rejectionWhileCollecting.test.ts',
          '--isolate',
          'false',
          '--pool',
          pool,
          '--pool.maxWorkers',
          '1',
        ],
        options: {
          nodeOptions: {
            cwd: fixtureDir,
          },
        },
      });

      await expectExecFailed();
      expect(cli.log).toMatch(/Test Files\s+2 failed/);
      expect(cli.log).toContain('unhandledRejection: COLLECT_REJECTION');
      expect(cli.log).toContain('unhandledRejection: MICROTASK_REJECTION');
      expect(cli.log).not.toContain('Worker stderr before exit');
    },
  );

  it.for(['forks', 'threads', 'vmForks', 'vmThreads'])(
    'reports a rejection left by the last test without crashing the worker (%s)',
    async (pool) => {
      const { expectExecFailed, cli } = await runRstestCli({
        command: 'rstest',
        args: ['run', 'rejectionInLastTest.test.ts', '--pool', pool],
        options: {
          nodeOptions: {
            cwd: fixtureDir,
          },
        },
      });

      await expectExecFailed();
      expect(cli.log).toContain('unhandledRejection: LAST_TEST_REJECTION');
      expect(cli.log).toContain('unhandledRejection: LAST_TIMER_REJECTION');
      expect(cli.log).not.toContain('Worker stderr before exit');
    },
  );

  it.for(['forks', 'threads', 'vmForks', 'vmThreads'])(
    'reports a rejection left while collecting without crashing the worker (%s)',
    async (pool) => {
      const { expectExecFailed, cli } = await runRstestCli({
        command: 'rstest',
        args: ['list', 'rejectionWhileCollecting.test.ts', '--pool', pool],
        options: {
          nodeOptions: {
            cwd: fixtureDir,
          },
        },
      });

      await expectExecFailed();
      expect(cli.log).toContain('unhandledRejection: COLLECT_REJECTION');
      expect(cli.log).not.toContain('Worker stderr before exit');
    },
  );
});
