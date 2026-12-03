import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@rstest/core';
import { prepareFixtures } from '../scripts';
import {
  deleteFixtureTarget,
  killCliProcessTree,
  prepareLargeSharedModuleWatchFixture,
  runBrowserWatchCli,
  runBrowserWatchCliWithCwd,
  runBrowserWatchCrud,
} from './utils';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe('browser mode - watch', () => {
  it('exits after a fatal browser rebuild', async () => {
    const root = `${__dirname}/fixtures/fixtures-test-fatal-rebuild`;
    const { fs } = await prepareFixtures({
      fixturesPath: `${__dirname}/fixtures/watch`,
      fixturesTargetPath: root,
    });
    fs.update(path.join(root, 'rstest.config.mts'), (content) =>
      `import fatalRebuild from '../../../watch/fatalRebuildPlugin.mjs';\n${content}`.replace(
        'defineConfig({',
        'defineConfig({ tools: { rspack: { plugins: [fatalRebuild] } },',
      ),
    );
    const { cli, expectExecFailed } = await runBrowserWatchCliWithCwd(root);
    try {
      await cli.waitForStdout('Test Files 2 passed');
      await cli.waitForStdout('Waiting for file changes...');
      cli.resetStd();
      fs.create(path.join(root, 'fatal.marker'), '');
      fs.update(
        path.join(root, 'src/helper.ts'),
        (text) => `${text}\n// rebuild`,
      );
      await expectExecFailed();
      expect(cli.stderr).toContain('rebuild compile exploded');
      expect(cli.stderr).toContain('Failed to run Rstest.');
      expect(cli.exec.process!.exitCode).toBe(1);
      expect(cli.stdout).not.toContain('Waiting for file changes...');
    } finally {
      await killCliProcessTree(cli);
      await deleteFixtureTarget(fs, root);
    }
  });

  it('re-runs on setup, source, and test-file-set changes in one session', async () => {
    const fixturesTargetPath = `${__dirname}/fixtures/fixtures-test-browser-watch`;

    const { fs } = await prepareFixtures({
      fixturesPath: `${__dirname}/fixtures/watch`,
      fixturesTargetPath,
    });

    const { cli } = await runBrowserWatchCliWithCwd(fixturesTargetPath);

    // ========== Initial Run ==========
    // Fixture has 2 test files: index.test.ts and another.test.ts
    // Both import from src/helper.ts
    await cli.waitForStdout('Duration');
    expect(cli.stdout).toMatch('Test Files 2 passed');
    if (!cli.stdout.includes('Waiting for file changes...')) {
      await cli.waitForStdout('Waiting for file changes...');
    }

    // ========== Edit the setup file ==========
    // A setup change invalidates every test file of the project.
    cli.resetStd();
    fs.update(path.join(fixturesTargetPath, 'setup.ts'), (content) =>
      content.replace("'one'", "'two'"),
    );

    await cli.waitForStdout(
      '[Watch] Setup file changed, re-running all test files of the project',
    );
    await cli.waitForStdout('Re-running 2 affected test file(s)');
    await cli.waitForStdout('✓ tests/index.test.ts');
    await cli.waitForStdout('✓ tests/another.test.ts');
    if (!cli.stdout.includes('Waiting for file changes...')) {
      await cli.waitForStdout('Waiting for file changes...');
    }

    const helperPath = path.join(fixturesTargetPath, 'src/helper.ts');

    // ========== Update shared source file ==========
    // Both test files depend on helper.ts, so both should re-run
    cli.resetStd();
    fs.update(helperPath, (content) => {
      return content.replace("return 'hello'", "return 'world'");
    });

    // Wait for the re-run message that shows both files were detected
    await cli.waitForStdout('Re-running 2 affected test file(s)');
    // Verify both test files are in the affected list (from debug log)
    expect(cli.stdout).toMatch(
      /\[Watch\] Affected test files:.*another\.test\.ts/,
    );
    expect(cli.stdout).toMatch(
      /\[Watch\] Affected test files:.*index\.test\.ts/,
    );
    // Wait for test execution result (proves the rerun actually executed)
    await cli.waitForStdout("expected 'world' to be 'hello'");
    if (!cli.stdout.includes('Waiting for file changes...')) {
      await cli.waitForStdout('Waiting for file changes...');
    }

    // ========== Fix source file ==========
    cli.resetStd();
    fs.update(helperPath, (content) => {
      return content.replace("return 'world'", "return 'hello'");
    });

    // Wait for the re-run and verify both files are affected again
    await cli.waitForStdout('Re-running 2 affected test file(s)');
    expect(cli.stdout).toMatch(
      /\[Watch\] Affected test files:.*another\.test\.ts/,
    );
    expect(cli.stdout).toMatch(
      /\[Watch\] Affected test files:.*index\.test\.ts/,
    );
    // At least one test should pass
    await cli.waitForStdout('✓ tests/');
    if (!cli.stdout.includes('Waiting for file changes...')) {
      await cli.waitForStdout('Waiting for file changes...');
    }

    await runBrowserWatchCrud({
      cli,
      fixtureFs: fs,
      fixtureRoot: fixturesTargetPath,
    });

    await killCliProcessTree(cli);
    await deleteFixtureTarget(fs, fixturesTargetPath);
  }, 60_000);

  it('reports a failed file and recovers when its setup fails to load', async () => {
    const fixturesTargetPath = `${__dirname}/fixtures/fixtures-test-browser-watch-initial-fatal`;
    const setupPath = path.join(fixturesTargetPath, 'setup.ts');
    const initialFatal = "throw new Error('initial browser setup failed');\n";

    const { fs } = await prepareFixtures({
      fixturesPath: `${__dirname}/fixtures/watch`,
      fixturesTargetPath,
    });
    fs.delete(path.join(fixturesTargetPath, 'tests/another.test.ts'));
    fs.update(setupPath, (content) => initialFatal + content);

    const { cli } = await runBrowserWatchCliWithCwd(fixturesTargetPath);

    try {
      await cli.waitForStderr('initial browser setup failed');
      await cli.waitForStdout('Waiting for file changes...');
      expect(cli.stdout).toContain('Test Files 1 failed');
      expect(`${cli.stdout}\n${cli.stderr}`).not.toContain('Unhandled Error');

      cli.resetStd();
      fs.update(setupPath, (content) => content.replace(initialFatal, ''));

      await cli.waitForStdout(
        '[Watch] Setup file changed, re-running all test files of the project',
      );
      await cli.waitForStdout('Re-running 1 affected test file(s)');
      await cli.waitForStdout('Test Files 1 passed');
    } finally {
      await killCliProcessTree(cli);
      await deleteFixtureTarget(fs, fixturesTargetPath);
    }
  }, 60_000);

  // The bundler keeps no file watcher attached while its dev-compile hook is
  // pending, so a rerun trigger signalled from that hook must hand the cycle to
  // core and return. Holding the hook for the whole cycle makes every file
  // created or deleted during a run invisible for good: no rebuild, no rerun,
  // no matter how long the session then idles.
  it('should pick up a test file deleted while a cycle is still running', async () => {
    const fixturesTargetPath = `${__dirname}/fixtures/fixtures-test-browser-watch-in-flight`;

    const { fs } = await prepareFixtures({
      fixturesPath: `${__dirname}/fixtures/watch`,
      fixturesTargetPath,
    });

    // Two files: one that keeps a cycle busy long enough to delete the other
    // in the middle of it, and both importing the source that triggers it.
    fs.delete(path.join(fixturesTargetPath, 'tests/another.test.ts'));
    fs.create(
      path.join(fixturesTargetPath, 'tests/slow.test.ts'),
      `import { describe, expect, it } from '@rstest/core';
import { getMessage } from '../src/helper';

describe('slow test', () => {
  it('should keep the cycle busy', async () => {
    await new Promise((resolve) => setTimeout(resolve, 4000));
    expect(typeof getMessage()).toBe('string');
  });
});`,
    );

    const { cli } = await runBrowserWatchCliWithCwd(fixturesTargetPath);

    await cli.waitForStdout('Duration');
    expect(cli.stdout).toMatch('Test Files 2 passed');

    // Touch the shared source so both files re-run, then delete one of them
    // while that cycle is still executing the slow test.
    cli.resetStd();
    fs.update(path.join(fixturesTargetPath, 'src/helper.ts'), (content) =>
      content.replace("return 'hello'", "return 'world'"),
    );
    await cli.waitForStdout('Re-running 2 affected test file(s)');
    fs.delete(path.join(fixturesTargetPath, 'tests/index.test.ts'));

    await cli.waitForStdout('Test file set changed, re-running 1 file(s)');
    await cli.waitForStdout('✓ tests/slow.test.ts');

    await killCliProcessTree(cli);
    await deleteFixtureTarget(fs, fixturesTargetPath);
  }, 90_000);

  it('should not emit HMR fallback warning when setup files are eager compiled', async () => {
    const { cli } = await runBrowserWatchCli('browser-react');

    await cli.waitForStdout('Duration');
    expect(cli.stdout).toContain('setupImport.test.tsx');
    expect(cli.stdout).not.toContain(
      'HMR update failed, performing full reload',
    );
    expect(cli.stdout).not.toContain('is not accepted');

    await killCliProcessTree(cli);
  }, 30_000);

  it('re-runs affected test files when a large shared module (> 20KB) changes', async () => {
    const fixturesTargetPath = `${__dirname}/fixtures/fixtures-test-browser-watch-shared-large-module`;
    const { fs, sharedPath, sharedSetupPath } =
      await prepareLargeSharedModuleWatchFixture({
        fixturesTargetPath,
        headless: true,
      });

    const { cli } = await runBrowserWatchCliWithCwd(fixturesTargetPath);

    try {
      await cli.waitForStdout('Test Files 5 passed');
      await cli.waitForStdout('Waiting for file changes...');

      // Edit the split shared module: direct (a, b), transitive (c), and
      // dynamically-imported (dyn) dependents must all rerun, while unrelated
      // must be skipped.
      cli.resetStd();
      fs.update(sharedPath, (content) => content.replace(':v1', ':v2'));

      await cli.waitForStdout('Re-running 4 affected test file(s)');
      expect(cli.stdout).toMatch(/\[Watch\] Affected test files:.*a\.test\.ts/);
      expect(cli.stdout).toMatch(/\[Watch\] Affected test files:.*b\.test\.ts/);
      expect(cli.stdout).toMatch(/\[Watch\] Affected test files:.*c\.test\.ts/);
      expect(cli.stdout).toMatch(
        /\[Watch\] Affected test files:.*dyn\.test\.ts/,
      );
      expect(cli.stdout).not.toMatch(
        /\[Watch\] Affected test files:.*unrelated\.test\.ts/,
      );
      await cli.waitForStdout('Test Files 4 failed | 1 passed');
      await cli.waitForStdout('Waiting for file changes...');

      // Restore shared module: the same 4 files rerun and pass.
      cli.resetStd();
      fs.update(sharedPath, (content) => content.replace(':v2', ':v1'));

      await cli.waitForStdout('Re-running 4 affected test file(s)');
      expect(cli.stdout).not.toMatch(
        /\[Watch\] Affected test files:.*unrelated\.test\.ts/,
      );
      await cli.waitForStdout('Test Files 5 passed');
      await cli.waitForStdout('Waiting for file changes...');

      // Edit the split shared module imported by setup.ts + a.test.ts: setup
      // invalidation must trigger a full project rerun including unrelated.
      cli.resetStd();
      fs.update(sharedSetupPath, (content) => content.replace(':s1', ':s2'));

      await cli.waitForStdout(
        '[Watch] Setup file changed, re-running all test files of the project',
      );
      await cli.waitForStdout('Re-running 5 affected test file(s)');
      await cli.waitForStdout('✗ tests/unrelated.test.ts');
      await cli.waitForStdout('Test Files 2 failed | 3 passed');
      await cli.waitForStdout('Waiting for file changes...');
    } finally {
      await killCliProcessTree(cli);
      await deleteFixtureTarget(fs, fixturesTargetPath);
    }
  }, 60_000);
});
