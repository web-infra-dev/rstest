import assert from 'node:assert/strict';
import fs from 'node:fs';
import nodeModule from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@rstest/core';
import { runRstestCli } from '../scripts';

const cwd = fileURLToPath(new URL('./fixtures/prebundle', import.meta.url));
const preload = fileURLToPath(
  new URL('./fixtures/prebundle/fail-prebundle.cjs', import.meta.url),
);

it('includes environment prebundles in the first build duration', async () => {
  const start = performance.now();
  const { cli, expectExecSuccess } = await runRstestCli({
    command: 'rstest',
    args: [
      'run',
      '--config',
      'rstest.prebundle.config.mts',
      '--reporters',
      'json',
    ],
    options: { nodeOptions: { cwd } },
  });
  await expectExecSuccess();
  const { durationMs } = JSON.parse(cli.stdout.slice(cli.stdout.indexOf('{')));
  expect(durationMs.prebundle.jsdom).toBeGreaterThan(0);
  expect(durationMs.prebundle['happy-dom']).toBeGreaterThan(0);
  expect(durationMs.build).toBeGreaterThanOrEqual(durationMs.prebundle.jsdom);
  expect(durationMs.build).toBeGreaterThanOrEqual(
    durationMs.prebundle['happy-dom'],
  );
  expect(durationMs.total).toBeGreaterThanOrEqual(durationMs.build);
  expect(durationMs.total).toBeGreaterThanOrEqual(durationMs.tests);
  expect(durationMs.build + durationMs.tests).toBeGreaterThanOrEqual(
    durationMs.total,
  );
  expect(durationMs.total).toBeLessThanOrEqual(performance.now() - start);
});

describe.for(['jsdom', 'happy-dom'])('%s prebundle fallback', (environment) => {
  it.for(['build', 'load', 'crash'])(
    'keeps the test environment usable after prebundle %s failure',
    async (failure, { onTestFinished }) => {
      const { cli, expectExecSuccess } = await runRstestCli({
        command: 'rstest',
        args: [
          'run',
          '--config',
          'rstest.prebundle.config.mts',
          '--project',
          environment,
        ],
        options: {
          nodeOptions: {
            cwd,
            env: {
              PREBUNDLE_FAILURE: failure,
              NODE_OPTIONS: `--require=${JSON.stringify(preload)}`,
            },
          },
        },
        onTestFinished,
      });
      await expectExecSuccess();
      expect(cli.log).toContain('falling back to its native entry');
      expect(cli.stdout).toContain('Tests 1 passed');
      if (failure === 'build') expect(cli.log).toContain('Build error');
      if (failure === 'crash') {
        expect(cli.log).toContain(
          `The prebundle process exited with ${process.platform === 'win32' ? 'code 1' : 'SIGKILL'}.`,
        );
      }
    },
  );
});

it.for(['forks', 'threads', 'vmForks', 'vmThreads'] as const)(
  'falls back to native jsdom when the prebundle constructor fails under %s',
  async (pool, { onTestFinished }) => {
    const { cli, expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['run', '--project', 'jsdom', '--pool.type', pool],
      options: {
        nodeOptions: {
          cwd,
          env: {
            PREBUNDLE_FAILURE: 'constructor',
            NODE_OPTIONS: `--require=${JSON.stringify(preload)}`,
          },
        },
      },
      onTestFinished,
    });
    await expectExecSuccess();
    expect(cli.log).toContain('injected jsdom constructor failure');
    expect(cli.log).toContain('falling back to its native entry');
    expect(cli.stdout).toContain('Tests 1 passed');
  },
);

it.for(['forks', 'threads'] as const)(
  'skips the supported jsdom probe and publishes the isolated %s cache before setup',
  async (pool, { onTestFinished }) => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'rstest-jsdom-probe-'),
    );
    const logPath = path.join(tempDir, 'jsdom.jsonl');
    onTestFinished(() => {
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    const { cli, expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        '--config',
        'rstest.prebundle.config.mts',
        '--project',
        'jsdom',
        '--pool.type',
        pool,
        '--isolate',
        'true',
      ],
      unsetEnv: [
        'NODE_COMPILE_CACHE',
        'NODE_COMPILE_CACHE_READONLY',
        'NODE_COMPILE_CACHE_PORTABLE',
        'NODE_DISABLE_COMPILE_CACHE',
        'NODE_V8_COVERAGE',
      ],
      options: {
        nodeOptions: {
          cwd,
          env: {
            PREBUNDLE_JSDOM_LOG: logPath,
            NODE_OPTIONS: `--require=${JSON.stringify(preload)}`,
          },
        },
      },
      onTestFinished,
    });
    await expectExecSuccess();
    expect(cli.stdout).toContain('Tests 1 passed');

    const events = fs
      .readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((line): { event: string; directory?: string } => JSON.parse(line));
    const worker = events.at(-1);
    assert.ok(worker);
    const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
    const supportsReadOnly = major > 26 || (major === 26 && minor >= 8);
    if (
      typeof nodeModule.flushCompileCache === 'function' &&
      (pool === 'forks' || supportsReadOnly)
    ) {
      expect(events.map(({ event }) => event)).toEqual(['flush', 'setup']);
      assert.ok(worker.directory);
      expect(worker.directory).toContain('rstest-worker-');
      expect(fs.existsSync(path.dirname(worker.directory))).toBe(false);
    } else {
      expect(events.map(({ event }) => event)).toEqual(['setup']);
      expect(worker.directory).toBeUndefined();
    }
  },
);

it.skipIf(process.platform === 'win32').for(['run', 'list'])(
  'cleans up an interrupted jsdom prebundle during %s',
  async (command, { onTestFinished }) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rstest-interrupt-'));
    onTestFinished(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const { cli, expectExecFailed } = await runRstestCli({
      command: 'rstest',
      args: [
        command,
        '--config',
        'rstest.prebundle.config.mts',
        '--project',
        'jsdom',
        '--isolate',
        'true',
      ],
      unsetEnv: [
        'NODE_COMPILE_CACHE',
        'NODE_COMPILE_CACHE_READONLY',
        'NODE_COMPILE_CACHE_PORTABLE',
        'NODE_DISABLE_COMPILE_CACHE',
        'NODE_V8_COVERAGE',
      ],
      options: {
        nodeOptions: {
          cwd,
          env: {
            TMPDIR: tmp,
            PREBUNDLE_FAILURE: 'interrupt',
            NODE_OPTIONS: `--require=${JSON.stringify(preload)}`,
          },
        },
      },
      onTestFinished,
    });
    await cli.waitForStdout('building jsdom prebundle');
    const owned = () =>
      fs.readdirSync(tmp).filter((name) => name.startsWith('rstest-'));
    if (typeof nodeModule.flushCompileCache === 'function') {
      expect(owned()).toContainEqual(expect.stringMatching(/^rstest-worker-/));
    }
    cli.exec.process!.kill('SIGTERM');
    await expectExecFailed();
    expect(cli.exec.process!.exitCode).toBe(143);
    expect(owned()).toEqual([]);
  },
);

it('falls back to native jsdom when the prebundle fails its compatibility probe', async ({
  onTestFinished,
}) => {
  const { cli, expectExecSuccess } = await runRstestCli({
    command: 'rstest',
    args: [
      'run',
      '--config',
      'rstest.prebundle.config.mts',
      '--project',
      'jsdom',
    ],
    options: {
      nodeOptions: {
        cwd,
        env: {
          PREBUNDLE_FAILURE: 'probe',
          NODE_OPTIONS: `--require=${JSON.stringify(preload)}`,
        },
      },
    },
    onTestFinished,
  });
  await expectExecSuccess();
  expect(cli.log).toContain('falling back to its native entry');
  expect(cli.log).toContain('injected prebundle probe failure');
  expect(cli.stdout).toContain('Tests 1 passed');
});

it('dispatches a pure-Node project while a sibling DOM prebundle is still building', async ({
  onTestFinished,
}) => {
  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'rstest-prebundle-ready-for-'),
  );
  const marker = path.join(tempDir, 'node-project-started');
  const observedMarker = path.join(tempDir, 'prebundle-observed-node');
  onTestFinished(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const { cli, expectExecSuccess } = await runRstestCli({
    command: 'rstest',
    args: ['run', '--config', 'rstest.mixed.config.mts'],
    options: {
      nodeOptions: {
        cwd,
        env: {
          PREBUNDLE_WAIT_MARKER: marker,
          PREBUNDLE_OBSERVED_MARKER: observedMarker,
          NODE_OPTIONS: `--require=${JSON.stringify(preload)}`,
        },
      },
    },
    onTestFinished,
  });
  await expectExecSuccess();
  expect(fs.existsSync(marker)).toBe(true);
  expect(fs.existsSync(observedMarker)).toBe(true);
  expect(cli.log).not.toContain('falling back to its native entry');
  expect(cli.stdout).toContain('Tests 2 passed');
});

describe('jsdom 31 compatibility', () => {
  const [major = 0, minor = 0, patch = 0] = process.versions.node
    .split('.')
    .map(Number);
  const supported =
    major >= 26 ||
    (major === 24 && minor >= 15) ||
    (major === 22 && (minor > 22 || (minor === 22 && patch >= 2)));

  it.skipIf(!supported)(
    'loads the automatic bundle and native jsdom 31',
    async ({ onTestFinished }) => {
      const { cli, expectExecSuccess } = await runRstestCli({
        command: 'rstest',
        args: ['run'],
        options: {
          nodeOptions: {
            cwd: fileURLToPath(new URL('./fixtures-jsdom-31', import.meta.url)),
            env: { DEBUG: 'rstest' },
          },
        },
        onTestFinished,
      });
      await expectExecSuccess();
      expect(cli.stdout).toContain('loaded bundled test environment jsdom');
      expect(cli.log).not.toContain('falling back to its native entry');
      expect(cli.stdout).toContain('Tests 4 passed');
    },
  );
});
