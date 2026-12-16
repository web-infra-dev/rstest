import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareFixtures } from '../scripts';
import { describe, expect, it } from '@rstest/core';
import {
  runBrowserCli,
  runBrowserWatchCli,
  killCliProcessTree,
  deleteFixtureTarget,
} from './utils';

const __dirname = dirname(fileURLToPath(import.meta.url));

describe('browser mode - setup files', () => {
  it('should execute setup files before tests', async () => {
    const { expectExecSuccess, cli } = await runBrowserCli('setup-files');

    await expectExecSuccess();
    expect(cli.stdout).toMatch(/Tests.*passed/);
  });

  it.each(['list', 'parallel'])(
    'runs setup files in %s order',
    async (order) => {
      const { expectExecSuccess } = await runBrowserCli('setup-files', {
        env: { SETUP_SEQUENCE: order },
      });
      await expectExecSuccess();
    },
  );

  it('collects tests after parallel setup files', async () => {
    const { expectExecSuccess, cli } = await runBrowserCli('setup-files', {
      command: 'list',
      env: { SETUP_SEQUENCE: 'parallel' },
    });
    await expectExecSuccess();
    expect(cli.stdout).toContain('should have setup file executed');
    expect(cli.stdout).not.toContain('RSTEST_SETUP_TOP_LEVEL_RUN_2');
  });

  it('reruns parallel setup files in watch mode', async () => {
    const root = join(__dirname, 'fixtures/setup-files-parallel-watch');
    const { fs } = await prepareFixtures({
      fixturesPath: join(__dirname, 'fixtures/setup-files'),
      fixturesTargetPath: root,
    });
    const { cli } = await runBrowserWatchCli('setup-files-parallel-watch', {
      args: ['tests/index.test.ts'],
      env: { SETUP_SEQUENCE: 'parallel' },
    });
    try {
      await cli.waitForStdout('Test Files 1 passed');
      await cli.waitForStdout('Waiting for file changes...');
      cli.resetStd();
      fs.update(
        join(root, 'setup.ts'),
        (source) => `${source}\nthrow new Error('PARALLEL_SETUP_RELOADED');\n`,
      );
      await cli.waitForStderr('PARALLEL_SETUP_RELOADED');
      await cli.waitForStdout('Test Files 1 failed');
      await cli.waitForStdout('Waiting for file changes...');
      cli.resetStd();
      fs.update(join(root, 'setup.ts'), (source) =>
        source.replace("throw new Error('PARALLEL_SETUP_RELOADED');", ''),
      );
      await cli.waitForStdout('Test Files 1 passed');
      expect(cli.stderr).toBe('');
    } finally {
      await killCliProcessTree(cli);
      await deleteFixtureTarget(fs, root);
    }
  });

  it.each(['single', 'multiple'])(
    'drains parallel setups after %s failure',
    async (failure) => {
      const { expectExecFailed, cli } = await runBrowserCli('setup-files', {
        args: ['tests/index.test.ts'],
        env: { SETUP_SEQUENCE: 'parallel', SETUP_FAILURE: failure },
      });
      await expectExecFailed();
      expect(cli.stdout).toContain('SECOND_SETUP_DRAINED');
      expect(cli.stdout).not.toContain('TEST_COLLECTED_AFTER_FAILED_SETUP');
      expect(cli.stderr).toContain('FIRST_SETUP_FAILURE');
    },
  );

  it('reuses the worker page with setupFiles under isolate: false while re-running setup per file', async () => {
    const { expectExecSuccess, cli } = await runBrowserCli('setup-files', {
      args: [
        '--isolate=false',
        '--pool.maxWorkers=1',
        'tests/index.test.ts',
        'tests/second.test.ts',
      ],
    });

    await expectExecSuccess();
    expect(cli.stdout).not.toContain(
      'Browser projects with setupFiles stay file-isolated',
    );
    expect((cli.stdout.match(/RSTEST_SETUP_BEFORE_EACH_1/g) ?? []).length).toBe(
      2,
    );
    expect(cli.stdout).toContain('RSTEST_SETUP_TOP_LEVEL_RUN_2');
    expect(cli.stdout).toContain('RSTEST_VIRTUAL_SETUP_RUN_2');
    expect(cli.stdout).toContain('RSTEST_SHARED_EVALS_1');
    expect(cli.stdout).toContain('RSTEST_VIRTUAL_SHARED_EVALS_1');
    expect(cli.stdout).not.toContain('RSTEST_SHARED_EVALS_2');
    expect(
      cli.stdout.match(/RSTEST_SETUP_WORKER_FIXTURE_SETUP_1/g) ?? [],
    ).toHaveLength(1);
    expect(
      cli.stdout.match(/RSTEST_SETUP_WORKER_FIXTURE_CLEANUP_1/g) ?? [],
    ).toHaveLength(1);
    expect(cli.stdout).not.toContain('RSTEST_SETUP_WORKER_FIXTURE_SETUP_2');
    expect(cli.stdout).not.toContain('RSTEST_SETUP_WORKER_FIXTURE_CLEANUP_2');
  });

  it('re-evaluates setup files on later files after a setup failure under isolate: false', async () => {
    const { expectExecFailed, cli } = await runBrowserCli('setup-files', {
      args: [
        '--isolate=false',
        '--pool.maxWorkers=1',
        'tests/index.test.ts',
        'tests/second.test.ts',
      ],
      env: { SETUP_FAIL_FIRST_FILE: '1' },
    });

    await expectExecFailed();
    expect(cli.stderr).toContain('FIRST_FILE_SETUP_FAILURE');
    expect(cli.stdout).toContain('RSTEST_SETUP_TOP_LEVEL_RUN_2');
    expect(cli.stdout).toContain('RSTEST_SETUP_BEFORE_EACH_1');
    expect(cli.stdout).toMatch(/Test Files\s+1 failed \| 1 passed \(2\)/);
  });

  it('reuses the worker page with setupFiles across added files in non-isolated watch mode', async () => {
    const root = join(__dirname, 'fixtures/setup-files-no-isolate-watch');
    const { fs } = await prepareFixtures({
      fixturesPath: join(__dirname, 'fixtures/setup-files'),
      fixturesTargetPath: root,
    });
    const { cli } = await runBrowserWatchCli('setup-files-no-isolate-watch', {
      args: [
        '--isolate=false',
        '--pool.maxWorkers=1',
        '--no-disableConsoleIntercept',
      ],
    });
    try {
      await cli.waitForStdout('Test Files 2 passed');
      await cli.waitForStdout('Waiting for file changes...');
      expect(cli.stdout).toContain('RSTEST_SETUP_TOP_LEVEL_RUN_2');
      expect(cli.stdout).toContain('RSTEST_SHARED_EVALS_1');
      expect(cli.stdout).toContain('RSTEST_SETUP_WORKER_FIXTURE_SETUP_1');
      expect(cli.stdout).not.toContain('RSTEST_SETUP_WORKER_FIXTURE_SETUP_2');

      cli.resetStd();
      fs.create(
        join(root, 'tests/third.test.ts'),
        `import { expect } from '@rstest/core';
import { workerTest } from '../sharedState';

workerTest('runs setup in a newly added watch file', ({ setupWorkerValue }) => {
  const globals = globalThis as Record<string, unknown>;
  expect(setupWorkerValue).toBe('setup-worker');
  expect(globals.__SETUP_BEFORE_EACH_COUNT__).toBe(1);
});
`,
      );
      await cli.waitForStdout('Test Files 3 passed');
      await cli.waitForStdout('Waiting for file changes...');
      expect(
        (cli.stdout.match(/RSTEST_SETUP_BEFORE_EACH_1/g) ?? []).length,
      ).toBe(3);
      expect(cli.stdout).toContain('RSTEST_SETUP_TOP_LEVEL_RUN_3');
      expect(cli.stdout).toContain('RSTEST_VIRTUAL_SETUP_RUN_3');
      expect(cli.stdout).toContain('RSTEST_SHARED_EVALS_1');
      expect(cli.stdout).not.toContain('RSTEST_SHARED_EVALS_2');
      expect(
        cli.stdout.match(/RSTEST_SETUP_WORKER_FIXTURE_SETUP_1/g) ?? [],
      ).toHaveLength(1);
      expect(
        cli.stdout.match(/RSTEST_SETUP_WORKER_FIXTURE_CLEANUP_1/g) ?? [],
      ).toHaveLength(1);
      expect(cli.stdout).not.toContain('RSTEST_SETUP_WORKER_FIXTURE_SETUP_2');
      expect(cli.stdout).not.toContain('RSTEST_SETUP_WORKER_FIXTURE_CLEANUP_2');

      cli.resetStd();
      fs.update(
        join(root, 'setup.ts'),
        (source) => `${source}\n// trigger rerun\n`,
      );
      await cli.waitForStdout('Test Files 3 passed');
      await cli.waitForStdout('Waiting for file changes...');
      expect(
        (cli.stdout.match(/RSTEST_SETUP_BEFORE_EACH_1/g) ?? []).length,
      ).toBe(3);
      expect(cli.stdout).toContain('RSTEST_SETUP_TOP_LEVEL_RUN_3');
      expect(cli.stdout).toContain('RSTEST_SHARED_EVALS_1');
      expect(cli.stdout).toContain('RSTEST_SETUP_WORKER_FIXTURE_SETUP_1');
      expect(cli.stdout).not.toContain('RSTEST_SETUP_WORKER_FIXTURE_SETUP_2');
    } finally {
      await killCliProcessTree(cli);
      await deleteFixtureTarget(fs, root);
    }
  });
});
