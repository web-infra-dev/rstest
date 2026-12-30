import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from '@rstest/core';
import { parseMarkerPayload, runRstestCli } from '../scripts/';

const __dirname = dirname(fileURLToPath(import.meta.url));

describe('node pool e2e', () => {
  it.for(['forks', 'threads', 'vmThreads', 'vmForks'] as const)(
    'should run tests under the %s pool',
    async (pool, { onTestFinished }) => {
      const { expectExecSuccess, expectLog } = await runRstestCli({
        command: 'rstest',
        args: [
          'run',
          '--pool',
          pool,
          `--pool.execArgv=--import=${pathToFileURL(join(__dirname, './fixtures/preloadCleanups.mjs')).href}`,
          '--isolate',
          'true',
          ...(pool === 'vmThreads' || pool === 'vmForks'
            ? ['--pool.memoryLimit', '256MB']
            : []),
        ],
        onTestFinished,
        options: {
          nodeOptions: {
            cwd: join(__dirname, './fixtures'),
            env: {
              ISOLATE: undefined,
              RSTEST_EXPECT_VM:
                pool === 'vmThreads' || pool === 'vmForks' ? '1' : undefined,
              NODE_OPTIONS:
                pool === 'forks' || pool === 'threads'
                  ? `--import=${pathToFileURL(join(__dirname, './fixtures/nativePoolGuard.mjs')).href}`
                  : undefined,
              RSTEST_EXPECT_FORKS:
                pool === 'forks' || pool === 'vmForks' ? '1' : undefined,
            },
          },
        },
      });

      await expectExecSuccess();
      expectLog('PRELOAD_CLEANUP_file');
      expectLog('PRELOAD_CLEANUP_worker');
    },
  );

  it.for(['forks', 'threads', 'vmForks', 'vmThreads'] as const)(
    'restores live spy targets after GC in %s',
    async (pool, { onTestFinished }) => {
      const { expectExecSuccess } = await runRstestCli({
        command: process.execPath,
        args: [
          '--expose-gc',
          join(__dirname, '../../packages/core/bin/rstest.js'),
          'run',
          '--pool',
          pool,
        ],
        onTestFinished,
        options: {
          nodeOptions: { cwd: join(__dirname, './fixtures/spy-restore-gc') },
        },
      });
      await expectExecSuccess();
    },
  );

  it.for(['vmForks', 'vmThreads'] as const)(
    'releases ESM contexts between files in %s',
    async (pool, { onTestFinished }) => {
      const { expectExecSuccess, expectLog } = await runRstestCli({
        command: process.execPath,
        args: [
          '--expose-gc',
          join(__dirname, '../../packages/core/bin/rstest.js'),
          'run',
          'test/isolate',
          'test/stack',
          '--reporter',
          'verbose',
          '--testEnvironment',
          'node',
          '--pool',
          pool,
          '--output.module',
          'true',
        ],
        onTestFinished,
        options: {
          nodeOptions: {
            cwd: join(__dirname, 'fixtures'),
            env: { RSTEST_VM_MODULE_GC: '1' },
          },
        },
      });
      await expectExecSuccess();
      expectLog('collects the previous VM global');
    },
  );

  // VM pools reuse workers even with `isolate: true`.
  it.for([
    { pool: 'forks', isolate: false },
    { pool: 'threads', isolate: false },
    { pool: 'vmForks', isolate: true },
    { pool: 'vmThreads', isolate: true },
  ])(
    'does not add an async storage for each file a worker runs: %j',
    async ({ pool, isolate }, { onTestFinished }) => {
      // AsyncContextFrame never copies storages, so opt out of it where it is
      // the default (Node 24 and later).
      const flag = '--no-async-context-frame';
      const { cli, expectExecSuccess } = await runRstestCli({
        command: 'rstest',
        args: [
          'run',
          '--pool',
          pool,
          '--pool.maxWorkers',
          '1',
          '--isolate',
          String(isolate),
        ],
        onTestFinished,
        options: {
          nodeOptions: {
            cwd: join(__dirname, './fixtures/async-storage'),
            env: {
              NODE_OPTIONS: process.allowedNodeEnvironmentFlags.has(flag)
                ? flag
                : undefined,
            },
          },
        },
      });

      await expectExecSuccess();
      const files = [
        ...cli.stdout.matchAll(/worker (\d+:\d+) storages (\d+)/g),
      ];
      expect(new Set(files.map(([, worker]) => worker)).size).toBe(1);
      expect(files.map(([, , storages]) => storages)).toEqual(['1', '1']);
    },
  );

  it.for(['vmForks', 'vmThreads'] as const)(
    'reuses CommonJS bytecode backed by worker memory in %s',
    async (pool, { onTestFinished }) => {
      const probe = pathToFileURL(
        join(__dirname, 'fixtures/checkCachedData.mjs'),
      );
      const { expectExecSuccess, expectLog } = await runRstestCli({
        command: 'rstest',
        args: [
          'run',
          'test/isolate',
          'test/stack',
          '--testEnvironment',
          'node',
          '--pool',
          pool,
          '--output.module',
          'false',
          `--pool.execArgv=--import=${probe.href}`,
        ],
        onTestFinished,
        options: { nodeOptions: { cwd: join(__dirname, 'fixtures') } },
      });
      await expectExecSuccess();
      expectLog('REUSED_WORKER_BYTECODE');
    },
  );

  it.for(['vmForks', 'vmThreads'])(
    'preserves a spied builtin namespace with CJS output in %s',
    async (pool, { onTestFinished }) => {
      const { expectExecSuccess } = await runRstestCli({
        command: 'rstest',
        args: [
          'run',
          './mock/tests/mockDynamicImportExternal.test.ts',
          '--pool',
          pool,
          '--isolate',
          'true',
        ],
        onTestFinished,
        options: {
          nodeOptions: {
            cwd: join(__dirname, '..'),
            env: { RSTEST_OUTPUT_MODULE: 'false', ISOLATE: undefined },
          },
        },
      });
      await expectExecSuccess();
    },
  );

  it('should support the complete importActual path under vmThreads', async ({
    onTestFinished,
  }) => {
    const { expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        './mock/tests/importActual.test.ts',
        '--pool',
        'vmThreads',
        '--pool.memoryLimit',
        '256MB',
        '--isolate',
        'true',
      ],
      onTestFinished,
      options: {
        nodeOptions: {
          cwd: join(__dirname, '..'),
          env: { ISOLATE: undefined },
        },
      },
    });

    await expectExecSuccess();
  });

  it.for(
    (['vmForks', 'vmThreads'] as const).flatMap((pool) =>
      [false, true].flatMap((isolate) =>
        [false, true].map((cleanupFailure) => ({
          pool,
          isolate,
          cleanupFailure,
        })),
      ),
    ),
  )(
    'keeps VM files isolated: %j',
    async ({ pool, isolate, cleanupFailure }, { onTestFinished }) => {
      const markerDirectory = mkdtempSync(join(tmpdir(), 'rstest-vm-cleanup-'));
      const cleanupMarker = join(markerDirectory, 'worker-fixture-cleanup.txt');
      const guardMarker = join(markerDirectory, 'process-guard.txt');
      const waitMarker = join(markerDirectory, 'wait-reactions.txt');
      const fileCleanupMarker = join(markerDirectory, 'file-cleanup.txt');
      writeFileSync(fileCleanupMarker, '');
      writeFileSync(waitMarker, '');
      onTestFinished(() =>
        rmSync(markerDirectory, { force: true, recursive: true }),
      );
      const { cli, expectExecSuccess, expectExecFailed } = await runRstestCli({
        command: 'rstest',
        args: [
          'run',
          '--pool',
          pool,
          '--pool.maxWorkers',
          '1',
          '--pool.memoryLimit',
          '256MB',
          '--isolate',
          String(isolate),
        ],
        onTestFinished,
        options: {
          nodeOptions: {
            cwd: join(__dirname, './fixtures/vm-isolate-false'),
            env: {
              RSTEST_VM_CLEANUP_MARKER: cleanupMarker,
              RSTEST_VM_GUARD_MARKER: guardMarker,
              RSTEST_VM_WAIT_MARKER: waitMarker,
              RSTEST_VM_FILE_CLEANUP_MARKER: fileCleanupMarker,
              RSTEST_VM_FILE_CLEANUP_FAIL: String(cleanupFailure),
            },
          },
        },
      });

      if (cleanupFailure) {
        await expectExecFailed();
        expect(`${cli.stdout}\n${cli.stderr}`).toContain(
          'VM_FILE_CLEANUP_FAILURE',
        );
      } else {
        await expectExecSuccess();
      }
      expect(readFileSync(fileCleanupMarker, 'utf8')).toBe(
        'cleaned\ncleaned\n',
      );

      const output = `${cli.stdout}\n${cli.stderr}`;
      expect(output.match(/VM_SETUP_FILE/g)).toHaveLength(2);
      expect(output.match(/VM_OBJECT_URL_REVOKED/g)).toHaveLength(1);
      expect(output.match(/VM_PROMISIFIED_TIMERS_CANCELLED/g)).toHaveLength(1);
      expect(output.match(/VM_WORKER_FIXTURE_SETUP/g)).toHaveLength(2);
      expect(
        readFileSync(cleanupMarker, 'utf8').trim().split('\n'),
      ).toHaveLength(2);
      expect(readFileSync(guardMarker, 'utf8').trim()).toBe('guarded');
      expect(readFileSync(waitMarker, 'utf8')).toBe('');

      const threadIds = [...output.matchAll(/VM_THREAD_ID:(\d+)/g)].map(
        (match) => match[1],
      );
      expect(threadIds).toHaveLength(2);
      expect(new Set(threadIds).size).toBe(1);
      const processIds = [...output.matchAll(/VM_PROCESS_ID:(\d+)/g)].map(
        (match) => match[1],
      );
      expect(processIds).toHaveLength(2);
      expect(new Set(processIds).size).toBe(1);
    },
  );

  it('rejects non-cloneable environment options before worker dispatch', async ({
    onTestFinished,
  }) => {
    const { expectExecFailed, expectStderrLog } = await runRstestCli({
      command: 'rstest',
      args: ['run'],
      onTestFinished,
      options: {
        nodeOptions: {
          cwd: join(__dirname, './fixtures/non-cloneable-options'),
        },
      },
    });

    await expectExecFailed();
    expectStderrLog(
      'Node worker pools require `testEnvironment.options` to be structured-cloneable',
    );
  });

  it.for(['forks', 'threads'] as const)(
    'manages the isolated %s compile cache for run and list and preserves user caches',
    async (pool, { onTestFinished }) => {
      const dir = mkdtempSync(join(tmpdir(), 'rstest-compile-cache-'));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      const { expectExecSuccess } = await runRstestCli({
        command: 'node',
        args: ['worker-compile-cache.mjs', pool, join(dir, 'workers')],
        onTestFinished,
        unsetEnv: [
          'NODE_COMPILE_CACHE',
          'NODE_COMPILE_CACHE_READONLY',
          'NODE_COMPILE_CACHE_PORTABLE',
          'NODE_DISABLE_COMPILE_CACHE',
          'NODE_V8_COVERAGE',
        ],
        options: { nodeOptions: { cwd: join(__dirname, 'fixtures') } },
      });
      await expectExecSuccess();
    },
  );

  it.for(['forks', 'vmForks'] as const)(
    'closes reusable %s workers before finalize runs in non-watch mode',
    async (pool, { onTestFinished }) => {
      const markerDir = mkdtempSync(join(tmpdir(), 'rstest-early-close-'));
      const pidFile = join(markerDir, 'worker-pid.txt');
      onTestFinished(() => rmSync(markerDir, { force: true, recursive: true }));

      const { cli, expectExecSuccess } = await runRstestCli({
        command: 'node',
        args: ['run-early-pool-close.mjs', pool, pidFile],
        onTestFinished,
        options: {
          nodeOptions: {
            cwd: join(__dirname, './fixtures'),
          },
        },
      });

      await expectExecSuccess();
      const payload = parseMarkerPayload<{
        status: string;
        workerPid: number | null;
        workerAliveAtRunEnd: boolean | null;
      }>(cli.stdout, '__EARLY_POOL_CLOSE__');

      expect(payload.status).toBe('passed');
      expect(payload.workerPid).toBeTypeOf('number');
      expect(payload.workerAliveAtRunEnd).toBe(false);
    },
  );
});
