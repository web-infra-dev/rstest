import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@rstest/core';
import { prepareFixtures } from '../scripts';
import {
  deleteFixtureTarget,
  killCliProcessTree,
  runBrowserCli,
  runBrowserWatchCliWithCwd,
  shouldRunHeadedBrowserTests,
} from './utils';

const fixtureRoot = join(
  dirname(fileURLToPath(import.meta.url)),
  'fixtures/commands',
);

describe('browser mode - custom host commands', () => {
  it('runs custom host commands end-to-end in headless Chromium', async () => {
    const { expectExecSuccess, cli } = await runBrowserCli('commands');
    await expectExecSuccess();
    expect(cli.stdout).toContain('Tests 14 passed');
  });

  it('drains file top-level ctx.onCleanup at file end (isolated and non-isolated)', async () => {
    for (const args of [
      ['--include', 'tests/fileScope.test.ts'],
      ['--include', 'tests/**/*.test.ts', '--isolate=false'],
    ]) {
      const { expectExecSuccess, cli } = await runBrowserCli('commands', {
        args,
      });
      await expectExecSuccess();
      expect(cli.stdout).toContain('COMMAND_CLEANUP:file-top-level');
      expect(cli.stdout).toContain('COMMAND_CLEANUP:file-concurrent-a');
      expect(cli.stdout).toContain(
        'COMMAND_CLEANUP:file-after-concurrent-suite-afterAll',
      );
    }
  });

  it('attributes ctx.onCleanup failures to the owning test or suite without aborting the file', async () => {
    const { expectExecFailed, cli } = await runBrowserCli('commands', {
      args: ['--include', 'cleanup-error/cleanupFailure.test.ts'],
    });
    await expectExecFailed();
    expect(cli.log).toContain('cleanup-failed:case-cleanup-boom');
    expect(cli.log).toContain('cleanup-failed:suite-cleanup-boom');
    expect(cli.stdout).toContain('CASE_CLEANUP_ON_FAILED_RAN');
    expect(cli.stdout).toContain('ENCLOSING_AFTER_ALL_RAN');
    expect(cli.stdout).toContain('FOLLOWUP_TEST_RAN');
    expect(cli.stdout).toContain('AFTER_SUITE_CLEANUP_TEST_RAN');
    expect(cli.stdout).toContain('Tests 1 failed | 3 passed');

    const workerFixtureRun = await runBrowserCli('commands', {
      args: ['--include', 'cleanup-error/workerFixtureCleanupFailure.test.ts'],
    });
    await workerFixtureRun.expectExecFailed();
    expect(workerFixtureRun.cli.log).toContain(
      'cleanup-failed:worker-fixture-cleanup-boom',
    );
  });

  it('isolates browser.commands per project in multi-project runs', async () => {
    const { expectExecSuccess, cli } = await runBrowserCli('commands', {
      args: ['--config', 'rstest.multiproject.config.mts'],
    });
    await expectExecSuccess();
    expect(cli.stdout).toContain('Test Files 2 passed');
  });

  it('supports custom host commands in WebKit and surfaces native CDP error', async () => {
    const { expectExecSuccess, cli } = await runBrowserCli('commands', {
      args: [
        '--config',
        'rstest.instances.config.mts',
        '--browser.instances=webkit',
      ],
    });
    await expectExecSuccess();
    expect(cli.stdout).toContain('Tests 14 passed');
  });

  it('lists tests using commands cleanly and fails fast on top-level command calls during collect', async () => {
    const okList = await runBrowserCli('commands', {
      command: 'list',
    });
    await okList.expectExecSuccess();
    expect(okList.cli.stdout).toContain(
      'receives invariant ctx metadata and strips commands from browser wire config',
    );

    const topLevelList = await runBrowserCli('commands', {
      command: 'list',
      args: ['--include', 'collect-error/topLevel.test.ts'],
    });
    await topLevelList.expectExecFailed();
    expect(topLevelList.cli.log).toContain(
      'Browser commands cannot be called during test collection',
    );
  });

  it('runs custom host commands across watch reruns', async () => {
    const target = join(dirname(fixtureRoot), 'fixtures-test-commands-watch');
    const { fs } = await prepareFixtures({
      fixturesPath: fixtureRoot,
      fixturesTargetPath: target,
    });
    fs.update(join(target, 'rstest.config.mts'), (content) =>
      content.replace(
        'BROWSER_PORTS.commands',
        'BROWSER_PORTS["commands-watch"]',
      ),
    );
    const { cli } = await runBrowserWatchCliWithCwd(target, {
      selfManagedChannel: true,
    });
    try {
      await cli.waitForStdout('Tests 14 passed');
      await cli.waitForStdout('Waiting for file changes...');
      cli.resetStd();
      fs.update(
        join(target, 'tests/commands.test.ts'),
        (source) => `${source}\n// trigger commands watch rerun\n`,
      );
      await cli.waitForStdout('Tests 14 passed');
      await cli.waitForStdout('Waiting for file changes...');
    } finally {
      await killCliProcessTree(cli);
      await deleteFixtureTarget(fs, target);
    }
  });

  it.skipIf(!shouldRunHeadedBrowserTests)(
    'runs custom host commands identically in headed UI iframe mode',
    async () => {
      const { expectExecSuccess, cli } = await runBrowserCli('commands', {
        args: ['--browser.headless', 'false'],
      });
      await expectExecSuccess();
      expect(cli.stdout).toContain('Tests 14 passed');
    },
  );
});
