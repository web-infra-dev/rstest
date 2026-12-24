import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@rstest/core';
import { runRstestCli } from '../scripts';

const fixtureRoot = join(
  dirname(fileURLToPath(import.meta.url)),
  'fixtures/rss',
);
const rstestBin = fileURLToPath(
  new URL('../../packages/core/bin/rstest.js', import.meta.url),
);

type RssRecord = {
  event: string;
  name?: string;
  project?: string;
  role: 'host' | 'worker';
  pid: number;
  threadId: number;
  workerId: number;
  rssScope: string;
  sampledAt: number;
  taskId?: number;
  testPath?: string;
  pool: string;
  rss: number;
  heapUsed: number;
  compiling?: number;
  queued?: number;
  assigned?: number;
};

const readRecords = async (path: string): Promise<RssRecord[]> =>
  (await readFile(path, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));

describe('experimental memory diagnostics', () => {
  it('streams host memory without enabling the Perfetto trace', async () => {
    await rm(join(fixtureRoot, '.rstest'), { recursive: true, force: true });
    await rm(join(fixtureRoot, 'dist'), { recursive: true, force: true });
    const { cli, expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['run', '--dev.writeToDisk'],
      options: {
        nodeOptions: {
          cwd: fixtureRoot,
          env: { DEBUG: 'rstest:memory', TRACE_RSS_PROJECTS: '1' },
        },
      },
    });
    await expectExecSuccess();
    const path = cli.stdout.match(/RSS trace file: (.+\.jsonl)/)?.[1];
    expect(path).toBeTruthy();
    const records = await readRecords(path!);
    expect(records[0]?.event).toBe('start');
    expect(records.at(-1)?.event).toBe('stop');
    for (const event of [
      'compile:start',
      'compile:end',
      'pool:enqueued',
      'worker:task:start',
    ]) {
      const projects = records
        .filter((r) => r.event === event)
        .map((r) => r.project);
      expect(new Set(projects)).toEqual(new Set(['@scope/first', 'second']));
    }
    expect(records.some((r) => r.event === 'project:assets')).toBe(false);
    expect(
      records.filter((r) => r.event === 'compile:end').at(-1)?.compiling,
    ).toBe(0);
    expect(
      records.find(
        (r) => r.event === 'pool:enqueued' && r.project === '@scope/first',
      ),
    ).toMatchObject({
      files: 2,
      ceiling: 1,
    });
    expect(records.some((r) => (r.queued ?? 0) > 0)).toBe(true);
    expect(
      records
        .filter((r) => r.event.startsWith('pool:close:'))
        .map((r) => r.event),
    ).toEqual(['pool:close:start', 'pool:close:end']);
    expect(records.find((r) => r.event === 'pool:close:end')).toMatchObject({
      assigned: 0,
      queued: 0,
      idle: 0,
      stopping: 0,
      prewarmed: 0,
    });
    expect(
      records
        .filter((r) => r.event !== 'worker:exit')
        .every((r) => r.rss > 0 && r.heapUsed > 0),
    ).toBe(true);
    expect(await readdir(join(fixtureRoot, '.rstest'))).toEqual([
      path!.split(/[/\\]/).at(-1),
    ]);
  });

  it.runIf(typeof nodeModule.flushCompileCache === 'function')(
    'distinguishes a prewarmed fork from an assigned task',
    async () => {
      const { cli, expectExecSuccess } = await runRstestCli({
        command: 'rstest',
        args: ['run', '--pool.type=forks', '--isolate', 'true'],
        unsetEnv: [
          'NODE_COMPILE_CACHE',
          'NODE_COMPILE_CACHE_READONLY',
          'NODE_COMPILE_CACHE_PORTABLE',
          'NODE_DISABLE_COMPILE_CACHE',
          'NODE_V8_COVERAGE',
        ],
        options: {
          nodeOptions: { cwd: fixtureRoot, env: { DEBUG: 'rstest:memory' } },
        },
      });
      await expectExecSuccess();
      const path = cli.stdout.match(/RSS trace file: (.+\.jsonl)/)?.[1];
      const records = await readRecords(path!);
      expect(records.find((r) => r.event === 'compile:start')).toMatchObject({
        prewarmed: 1,
        assigned: 0,
        compiling: 1,
      });
      expect(records.find((r) => r.event === 'pool:enqueued')).toMatchObject({
        prewarmed: 0,
        assigned: 1,
      });
      const firstWorker = records.find((r) => r.event === 'worker:start');
      expect(firstWorker).toBeDefined();
      expect(records.find((r) => r.event === 'worker:task:start')?.pid).toBe(
        firstWorker!.pid,
      );
    },
  );

  it('finishes pool teardown before coverage and skips unused coverage payloads', async () => {
    const { cli, expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['run', '--coverage.enabled', '--isolate', 'false'],
      options: {
        nodeOptions: { cwd: fixtureRoot, env: { DEBUG: 'rstest:memory' } },
      },
    });
    await expectExecSuccess();
    const path = cli.stdout.match(/RSS trace file: (.+\.jsonl)/)?.[1];
    const records = await readRecords(path!);
    const closed = records.findIndex((r) => r.event === 'pool:close:end');
    expect(closed).toBeGreaterThan(0);
    expect(
      records.findIndex((r) => r.name === 'coverage:generate-reports'),
    ).toBeGreaterThan(closed);
    expect(records.some((r) => r.name === 'coverage:clone-map')).toBe(false);
  });

  it.each(['forks', 'threads', 'vmForks', 'vmThreads'])(
    'records periodic and per-task memory for reused %s workers',
    async (pool) => {
      const { cli, expectExecSuccess } = await runRstestCli({
        command: 'rstest',
        args: [
          'run',
          '--pool.type',
          pool,
          '--pool.maxWorkers',
          '1',
          '--isolate',
          'false',
        ],
        options: {
          nodeOptions: {
            cwd: fixtureRoot,
            env: {
              DEBUG: 'unrelated,rstest:memory',
              TRACE_RSS_PERIODIC: '1',
              TRACE_RSS_PROJECTS: '1',
            },
          },
        },
      });
      await expectExecSuccess();
      const path = cli.stdout.match(/RSS trace file: (.+\.jsonl)/)?.[1];
      expect(path).toBeTruthy();
      const records = await readRecords(path!);
      const host = records.find((r) => r.role === 'host')!;
      const workers = records.filter((r) => r.role === 'worker');
      const samples = workers.filter((r) => r.event !== 'worker:exit');
      expect(samples.every((r) => r.rss > 0 && r.heapUsed > 0)).toBe(true);
      expect(new Set(workers.map((r) => r.workerId))).toEqual(new Set([1]));
      expect(new Set(workers.map((r) => `${r.pid}:${r.threadId}`)).size).toBe(
        1,
      );
      const starts = samples.filter((r) => r.event === 'worker:task:start');
      expect(
        starts.map((r) => [r.project, basename(r.testPath!)]).sort(),
      ).toEqual([
        ['@scope/first', 'basic.test.ts'],
        ['@scope/first', 'reuse.test.ts'],
        ['second', 'basic.test.ts'],
      ]);
      for (const { taskId, project, testPath } of starts) {
        const task = samples.filter((r) => r.taskId === taskId);
        expect(task.at(-1)?.event).toBe('worker:task:end');
        expect(
          task.every((r) => r.project === project && r.testPath === testPath),
        ).toBe(true);
        if (basename(testPath!) === 'basic.test.ts') {
          expect(task.some((r) => r.event === 'worker:sample')).toBe(true);
        }
      }
      expect(workers.filter((r) => r.event === 'worker:exit')).toHaveLength(1);
      expect(
        samples.every(
          (r) => r.pool === pool && r.sampledAt > 1_700_000_000_000,
        ),
      ).toBe(true);
      if (pool === 'forks' || pool === 'vmForks') {
        expect(
          samples.every(
            (r) =>
              r.pid !== host.pid &&
              r.threadId === 0 &&
              r.rssScope === 'worker-process',
          ),
        ).toBe(true);
      } else {
        expect(
          samples.every(
            (r) =>
              r.pid === host.pid &&
              r.threadId > 0 &&
              r.rssScope === 'shared-process',
          ),
        ).toBe(true);
      }
    },
  );

  it('closes the memory trace when q interrupts the first watch cycle', async () => {
    const { cli, expectExecSuccess } = await runRstestCli({
      command: process.execPath,
      args: [rstestBin, 'watch'],
      options: {
        nodeOptions: {
          cwd: fixtureRoot,
          env: {
            DEBUG: 'rstest:memory',
            TRACE_RSS_STAGE: 'tests',
            CI: undefined,
          },
        },
      },
    });
    await cli.waitForStdout('BLOCKED:tests');
    cli.exec.process!.stdin!.write('q');
    await expectExecSuccess();

    const path = cli.stdout.match(/RSS trace file: (.+\.jsonl)/)?.[1];
    expect(path).toBeTruthy();
    const records = await readRecords(path!);
    expect(records.at(-1)?.event).toBe('stop');
    expect(records.filter((r) => r.event === 'stop')).toHaveLength(1);
  });

  it('records the run error before closing the trace', async ({
    onTestFinished,
  }) => {
    const cwd = await mkdtemp(join(tmpdir(), 'rstest-memory-error-'));
    onTestFinished(() => rm(cwd, { recursive: true, force: true }));
    await writeFile(
      join(cwd, 'rstest.config.mjs'),
      'export default { browser: { enabled: true } };',
    );
    const { cli, expectExecFailed } = await runRstestCli({
      command: process.execPath,
      args: [rstestBin, 'run', 'no-matching-file'],
      unsetEnv: ['NO_COLOR'],
      options: {
        nodeOptions: { cwd, env: { DEBUG: 'rstest:memory', FORCE_COLOR: '1' } },
      },
      onTestFinished,
    });
    await expectExecFailed();
    const message = 'Browser mode requires @rstest/browser';
    expect(cli.stderr).toContain(message);
    const path = cli.stdout.match(/RSS trace file: (.+\.jsonl)/)?.[1];
    expect(path).toBeTruthy();
    const records = await readRecords(path!);
    expect(records.filter((r) => r.event === 'run:error')).toHaveLength(1);
    expect(records.slice(-2)).toMatchObject([
      { event: 'run:error', error: expect.stringContaining(message) },
      { event: 'stop' },
    ]);
  });

  it('does not enable verbose logging or disk output', async () => {
    await rm(join(fixtureRoot, '.rstest'), { recursive: true, force: true });
    await rm(join(fixtureRoot, 'dist'), { recursive: true, force: true });
    const { cli, expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['run'],
      options: {
        nodeOptions: { cwd: fixtureRoot, env: { DEBUG: 'rstest:memory' } },
      },
    });
    await expectExecSuccess();
    expect(cli.stdout).toContain('RSS trace file:');
    expect(cli.stdout).not.toContain('lifecycle: start');
    await expect(stat(join(fixtureRoot, 'dist'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it.each(['', 'rstest', '*', 'rstest:memory-extra'])(
    'does not collect memory with DEBUG=%j',
    async (debug) => {
      await rm(join(fixtureRoot, '.rstest'), { recursive: true, force: true });
      const { cli, expectExecSuccess } = await runRstestCli({
        command: 'rstest',
        args: ['run'],
        options: {
          nodeOptions: { cwd: fixtureRoot, env: { DEBUG: debug } },
        },
      });
      await expectExecSuccess();
      expect(cli.stdout).not.toContain('RSS trace file:');
      await expect(readdir(join(fixtureRoot, '.rstest'))).rejects.toMatchObject(
        {
          code: 'ENOENT',
        },
      );
    },
  );

  it('does not expose a CLI memory option', async () => {
    const help = await runRstestCli({
      command: 'rstest',
      args: ['run', '--help'],
      options: { nodeOptions: { cwd: fixtureRoot } },
    });
    await help.expectExecSuccess();
    expect(help.cli.stdout).not.toContain('--trace-rss');
    const removedOption = await runRstestCli({
      command: 'rstest',
      args: ['run', '--trace-rss'],
      options: { nodeOptions: { cwd: fixtureRoot } },
    });
    await removedOption.expectExecFailed();
    expect(removedOption.cli.log).toContain('Unknown option');
  });

  it.each(['sample', 'close', 'write-close'])(
    'preserves successful tests after a diagnostic %s failure',
    async (failure) => {
      const { cli, expectExecSuccess } = await runRstestCli({
        command: process.execPath,
        args: [
          '--require',
          join(fixtureRoot, 'memory-fault.cjs'),
          rstestBin,
          'run',
        ],
        options: {
          nodeOptions: {
            cwd: fixtureRoot,
            env: { DEBUG: 'rstest:memory', TRACE_RSS_FAILURE: failure },
          },
        },
      });
      await expectExecSuccess();
      expect(cli.stdout).toMatch(/Tests\s+2 passed/);
      expect(cli.log).toContain('injected memory');
      if (failure === 'write-close') {
        expect(cli.log).toContain('injected memory trace write failure');
      }
    },
  );

  it('preserves successful tests after a worker sampler failure', async () => {
    const { cli, expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        '--pool.type=forks',
        `--pool.execArgv=--require=${join(fixtureRoot, 'memory-fault.cjs')}`,
      ],
      options: {
        nodeOptions: {
          cwd: fixtureRoot,
          env: { DEBUG: 'rstest:memory', TRACE_RSS_FAILURE: 'worker-sample' },
        },
      },
    });
    await expectExecSuccess();
    expect(cli.stdout).toMatch(/Tests\s+2 passed/);
  });

  it.each(['compile', 'tests', 'coverage'])(
    'preserves context after a kill during %s',
    async (stage) => {
      const { cli } = await runRstestCli({
        // On Windows, the rstest.cmd launcher has a different PID from Node.
        command: process.execPath,
        args: [rstestBin, 'run'],
        options: {
          nodeOptions: {
            cwd: fixtureRoot,
            env: { DEBUG: 'rstest:memory', TRACE_RSS_STAGE: stage },
          },
        },
      });
      try {
        await cli.waitForStdout(`BLOCKED:${stage}`);
        const path = cli.stdout.match(/RSS trace file: (.+\.jsonl)/)?.[1];
        expect(path).toBeTruthy();
        if (stage === 'tests') {
          await expect
            .poll(async () =>
              (await readRecords(path!)).some(
                (r) => r.event === 'sample' && r.assigned === 1,
              ),
            )
            .toBe(true);
        }
        await cli.killProcessTree();
        const records = await readRecords(path!);
        expect(records.every((r) => r.pid === cli.exec.process?.pid)).toBe(
          true,
        );
        expect(records.at(-1)?.event).not.toBe('stop');
        if (stage === 'compile') {
          expect(records.some((r) => r.event === 'compile:start')).toBe(true);
          expect(records.some((r) => r.event === 'compile:end')).toBe(false);
        } else if (stage === 'coverage') {
          for (const name of ['coverage:merge-maps', 'coverage:clone-map']) {
            expect(
              records.filter((r) => r.name === name).map((r) => r.event),
            ).toEqual(['span:start', 'span:end']);
          }
          expect(
            records.some(
              (r) =>
                r.name === 'coverage:generate-reports' &&
                r.event === 'span:start',
            ),
          ).toBe(true);
          expect(
            records.some(
              (r) =>
                r.name === 'coverage:generate-reports' &&
                r.event === 'span:end',
            ),
          ).toBe(false);
        } else {
          expect(
            records.some(
              (r) =>
                r.event === 'worker:task:start' &&
                r.testPath?.endsWith('basic.test.ts'),
            ),
          ).toBe(true);
          expect(
            records.some((r) => r.event === 'sample' && r.assigned === 1),
          ).toBe(true);
        }
      } finally {
        await cli.killProcessTree();
      }
    },
  );
});
