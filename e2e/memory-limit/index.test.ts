import {
  cpSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  appendFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@rstest/core';
import { runRstestCli } from '../scripts/';

const __dirname = dirname(fileURLToPath(import.meta.url));

describe('pool.memoryLimit', () => {
  it.for([
    {
      name: 'recycles forks at the RSS limit',
      args: ['run', '--pool.memoryLimit', '2'],
      workers: 4,
      metric: 'rss',
    },
    {
      name: 'recycles forks during collection',
      args: ['list', '--pool.memoryLimit', '2'],
      workers: 4,
      metric: 'rss',
    },
    {
      name: 'reuses forks without a limit',
      args: ['run'],
      workers: 1,
      metric: undefined,
    },
    {
      name: 'reuses forks below the limit',
      args: ['run', '--pool.memoryLimit', '100000GB'],
      workers: 1,
      metric: 'rss',
    },
    {
      name: 'ignores the limit for threads',
      args: ['run', '--pool', 'threads', '--pool.memoryLimit', '2'],
      workers: 1,
      metric: undefined,
    },
    {
      name: 'keeps isolated forks single-use',
      args: ['run', '--isolate', 'true', '--pool.memoryLimit', '100000GB'],
      workers: 4,
      metric: undefined,
    },
    {
      name: 'rechecks heap pressure independently in concurrent VM threads',
      args: [
        'run',
        '--pool',
        'vmThreads',
        '--pool.maxWorkers',
        '2',
        '--pool.memoryLimit',
        '128MiB',
      ],
      workers: 2,
      metric: 'heapUsed',
      heapMiB: [128, 32],
      gcCount: 4,
    },
    ...(['vmForks', 'vmThreads'] as const).flatMap((pool) => [
      {
        name: `samples heap for ${pool} with the default memory limit`,
        args: ['run', '--pool', pool],
        workers: 1,
        metric: 'heapUsed',
      },
      ...[
        {
          name: `recycles ${pool} when recent collections reclaim little and growth stays small`,
          workers: 2,
          heapMiB: [128, 104, 128],
          gcCount: 2,
        },
        {
          name: `rechecks ${pool} on a growth spike and smooths later low recovery`,
          // Low recovery, then exactly half a limit of growth. The third GC
          // reclaims little but the rolling rate still warrants a fourth GC.
          heapMiB: [128, 104, 168, 64, 128, 104, 128, 104],
          workers: 1,
          gcCount: 4,
        },
        {
          name: `measures ${pool} growth from the last file even below the limit`,
          // The third file grew by 44 MiB since the second and 64 MiB since GC.
          heapMiB: [128, 104, 124, 168],
          workers: 2,
          gcCount: 2,
        },
        {
          name: `reuses ${pool} at the 25% recovery boundary`,
          heapMiB: [128, 96],
          workers: 1,
          gcCount: 4,
        },
        {
          name: `recycles ${pool} when a growth spike survives GC`,
          heapMiB: [128, 104, 176, 144],
          workers: 2,
          gcCount: 4,
        },
        {
          name: `recycles ${pool} on the original sample if GC fails`,
          heapMiB: [128],
          gcFailure: true,
          workers: 4,
          gcCount: 4,
        },
      ].map((scenario) => ({
        ...scenario,
        args: ['run', '--pool', pool, '--pool.memoryLimit', '128MiB'],
        metric: 'heapUsed',
      })),
      ...(['run', 'list'] as const).flatMap((command) => [
        {
          name: `reuses a ${pool} worker after collecting garbage during ${command}`,
          args: [command, '--pool', pool, '--pool.memoryLimit', '128MiB'],
          workers: 1,
          metric: 'heapUsed',
          heapMiB: [128, 32],
          gcCount: 4,
        },
        {
          name: `recycles a single ${pool} worker during ${command}`,
          args: [command, '--pool', pool, '--pool.memoryLimit', '2'],
          workers: 4,
          metric: 'heapUsed',
          gcCount: 4,
        },
      ]),
    ]),
  ])('$name', async (testCase, { onTestFinished }) => {
    const { args, workers, metric, heapMiB, gcCount = 0 } = testCase;
    const gcFailure = 'gcFailure' in testCase && testCase.gcFailure;
    const directory = mkdtempSync(join(tmpdir(), 'rstest-memory-limit-'));
    const logPath = join(directory, 'workers.log');
    const memoryLogPath = join(directory, 'memory.log');
    writeFileSync(memoryLogPath, '');
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const { expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args,
      onTestFinished,
      options: {
        nodeOptions: {
          cwd: join(__dirname, 'fixtures'),
          env: {
            RSTEST_MEMLIMIT_LOG: logPath,
            RSTEST_MEMORY_SAMPLE_LOG: memoryLogPath,
            RSTEST_HEAP_MIB: heapMiB?.join(','),
            RSTEST_GC_FAILURE: gcFailure ? '1' : undefined,
            NODE_OPTIONS: `--require=${join(__dirname, 'fixtures/memory-probe.cjs')}`,
          },
        },
      },
    });
    await expectExecSuccess();
    const lines = readFileSync(logPath, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(4);
    const workerIds = new Set(lines.map((line) => line.split('\t')[0]));
    expect(workerIds.size).toBe(workers);
    const samples = readFileSync(memoryLogPath, 'utf8')
      .split('\n')
      .map((line) => line.split('\t'))
      .filter(([id]) => workerIds.has(id))
      .map(([, sampledMetric]) => sampledMetric);
    const rechecks = gcFailure ? 0 : gcCount;
    expect(samples.filter((sample) => sample !== 'gc')).toEqual(
      metric ? Array(lines.length + rechecks).fill(metric) : [],
    );
    expect(samples.filter((sample) => sample === 'gc')).toHaveLength(gcCount);
  });

  it('rejects an invalid forks memory limit', async ({ onTestFinished }) => {
    const { cli, expectExecFailed } = await runRstestCli({
      command: 'rstest',
      args: ['run', '--pool.memoryLimit', '5XB'],
      onTestFinished,
      options: { nodeOptions: { cwd: join(__dirname, 'fixtures') } },
    });
    await expectExecFailed();
    expect(cli.stdout + cli.stderr).toContain('Invalid pool.memoryLimit: 5XB');
  });
});

it('recycles forks after a watch rebuild', async ({ onTestFinished }) => {
  const directory = mkdtempSync(join(__dirname, 'fixtures-watch-'));
  cpSync(join(__dirname, 'fixtures'), directory, { recursive: true });
  const logDirectory = mkdtempSync(join(tmpdir(), 'rstest-memory-watch-'));
  const logPath = join(logDirectory, 'workers.log');
  const { cli } = await runRstestCli({
    command: 'rstest',
    args: ['watch', '--pool.memoryLimit', '2'],
    onTestFinished,
    options: {
      nodeOptions: {
        cwd: directory,
        env: { RSTEST_MEMLIMIT_LOG: logPath },
      },
    },
  });
  onTestFinished(async () => {
    await cli.killProcessTree();
    rmSync(directory, { recursive: true, force: true });
    rmSync(logDirectory, { recursive: true, force: true });
  });
  await cli.waitForStdout('Waiting for file changes');
  const initial = readFileSync(logPath, 'utf8').trim().split('\n');
  expect(initial).toHaveLength(4);
  cli.resetStd();
  appendFileSync(
    join(directory, 'test/f1.test.ts'),
    "\nit('watch rebuild', () => { expect(1).toBe(1); });\n",
  );
  await cli.waitForStdout('Waiting for file changes');
  const lines = readFileSync(logPath, 'utf8').trim().split('\n');
  expect(lines).toHaveLength(5);
  expect(new Set(lines.map((line) => line.split('\t')[0])).size).toBe(5);
});
