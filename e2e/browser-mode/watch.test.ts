import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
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
  it('retains a recreated file after the sequencer fails on deletion', async () => {
    const root = `${__dirname}/fixtures/fixtures-test-watch-sequencer`;
    const { fs } = await prepareFixtures({
      fixturesPath: `${__dirname}/fixtures/watch`,
      fixturesTargetPath: root,
    });
    const file = path.join(root, 'tests/another.test.ts');
    const { cli } = await runBrowserWatchCliWithCwd(root, {
      args: [
        '-c',
        'rstest.sequencer.config.mts',
        '--browser.screenshotFailures=false',
      ],
    });
    // An unrelated rebuild can print the ready banner before this cycle ends.
    const cycleFinished = /Test Files[\s\S]*Waiting for file changes\.\.\./;
    try {
      await cli.waitForStdout(cycleFinished);
      expect(cli.stdout).toContain('Test Files 2 passed');

      cli.resetStd();
      fs.delete(file);
      await cli.waitForStderr('Sequencing failed');
      await cli.waitForStdout(cycleFinished);
      expect(cli.stdout).toContain('Test Files 1 passed');

      cli.resetStd();
      fs.create(
        file,
        "import { test } from '@rstest/core'; test('restored', () => { throw new Error('restored failure') });",
      );
      await cli.waitForStderr('restored failure');
      await cli.waitForStdout(cycleFinished);
      expect(cli.stdout).toMatch(/Test Files\s+1 failed \| 1 passed/);

      cli.resetStd();
      cli.exec.process!.stdin!.write('f');
      await cli.waitForStderr('restored failure');
      await cli.waitForStdout(cycleFinished);
      expect(cli.stdout).toContain('another.test.ts');
    } finally {
      await killCliProcessTree(cli);
      await deleteFixtureTarget(fs, root);
    }
  });

  it('skips the superseded queue when a rebuild interrupts sequencing', async () => {
    const root = `${__dirname}/fixtures/fixtures-test-watch-sequencer-cancel`;
    const { fs } = await prepareFixtures({
      fixturesPath: `${__dirname}/fixtures/watch`,
      fixturesTargetPath: root,
    });
    const { cli } = await runBrowserWatchCliWithCwd(root, {
      args: ['-c', 'rstest.sequencer.config.mts'],
      env: { PAUSE_SEQUENCER: '1' },
    });
    try {
      await cli.waitForStdout('Waiting for file changes...');
      cli.resetStd();
      const stdin = cli.exec.process!.stdin!;
      stdin.write('a');
      await cli.waitForStdout('Sequencer paused');

      fs.update(path.join(root, 'tests/index.test.ts'), (content) =>
        content.replace('should pass initial test', 'edited test'),
      );
      await cli.waitForStdout('Re-running 1 affected test file(s)');
      stdin.write(' ');
      await cli.waitForStdout('RERUN:3:1');
      expect(cli.stdout.match(/DISPATCH:\d+:\w+\.test\.ts/g)).toEqual([
        'DISPATCH:3:index.test.ts',
      ]);
      expect(cli.stdout).toContain('RERUN:2:0');
    } finally {
      await killCliProcessTree(cli);
      await deleteFixtureTarget(fs, root);
    }
  });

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

  it('picks up a dependency edit that compiles while the initial test run is still in progress', async () => {
    const fixturesTargetPath = `${__dirname}/fixtures/fixtures-test-browser-watch-initial-run-edit`;

    const { fs } = await prepareFixtures({
      fixturesPath: `${__dirname}/fixtures/watch`,
      fixturesTargetPath,
    });

    // Hold slow.test.ts open on a deterministic local HTTP barrier until we
    // confirm the dependency edit has compiled during the initial run (while
    // `hooksEnabled` is still false).
    let barrierReleased = false;
    const pendingBarrierResponses: ServerResponse[] = [];
    const releaseBarrier = () => {
      barrierReleased = true;
      for (const res of pendingBarrierResponses.splice(0)) {
        if (!res.writableEnded) {
          res.end('released');
        }
      }
    };
    const barrierServer = createServer((req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      if (req.url !== '/release') {
        res.statusCode = 404;
        res.end();
        return;
      }
      if (barrierReleased) {
        res.end('released');
        return;
      }
      pendingBarrierResponses.push(res);
    });
    await new Promise<void>((resolve, reject) => {
      barrierServer.once('error', reject);
      barrierServer.listen(0, '127.0.0.1', () => {
        barrierServer.off('error', reject);
        resolve();
      });
    });
    const barrierPort = (barrierServer.address() as AddressInfo).port;
    let cli:
      Awaited<ReturnType<typeof runBrowserWatchCliWithCwd>>['cli'] | undefined;

    try {
      // Use two workers and an unrelated barrier-gated test so index.test.ts
      // finishes on v1 while the initial test cycle is still in progress.
      fs.update(path.join(fixturesTargetPath, 'rstest.config.mts'), (content) =>
        content
          .replace('port: BROWSER_PORTS.watch,', 'port: 0,')
          .replace(
            'defineConfig({',
            'defineConfig({\n  pool: { maxWorkers: 2 },',
          ),
      );
      fs.delete(path.join(fixturesTargetPath, 'tests/another.test.ts'));
      fs.create(
        path.join(fixturesTargetPath, 'tests/slow.test.ts'),
        `import { describe, expect, it } from '@rstest/core';

describe('slow initial test', () => {
  it('keeps the initial cycle open until barrier releases', async () => {
    const res = await fetch('http://127.0.0.1:${barrierPort}/release');
    expect(await res.text()).toBe('released');
  });
});`,
      );

      ({ cli } = await runBrowserWatchCliWithCwd(fixturesTargetPath));

      await cli.waitForStdout('✓ tests/index.test.ts');
      expect(cli.stdout).not.toContain('Waiting for file changes...');

      // Edit src/helper.ts during the initial run and confirm the recompile
      // finishes before the initial run arms watch hooks.
      fs.update(path.join(fixturesTargetPath, 'src/helper.ts'), (content) =>
        content.replace("return 'hello'", "return 'world'"),
      );
      await cli.waitForStdout('[Watch] Affected test files:');
      expect(cli.stdout).toMatch(
        /\[Watch\] Affected test files:.*index\.test\.ts/,
      );
      expect(cli.stdout).not.toContain('Waiting for file changes...');

      releaseBarrier();

      // Once the initial cycle completes, the queued edit must trigger a
      // catch-up rerun of index.test.ts and observe `'world'` instead of
      // staying stuck on v1.
      await cli.waitForStdout('Re-running 1 affected test file(s)');
      await cli.waitForStdout("expected 'world' to be 'hello'");
      await cli.waitForStdout('Test Files 1 failed | 1 passed');
      await cli.waitForStdout('Waiting for file changes...');
    } finally {
      releaseBarrier();
      if (cli) {
        await killCliProcessTree(cli);
      }
      await new Promise<void>((resolve) => {
        barrierServer.closeAllConnections();
        barrierServer.close(() => resolve());
      });
      await deleteFixtureTarget(fs, fixturesTargetPath);
    }
  }, 60_000);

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

  it('tracks Web Worker, CSS @import, and source.preEntry module-graph reachability in watch mode', async () => {
    const fixturesTargetPath = `${__dirname}/fixtures/fixtures-test-browser-watch-module-graph`;

    const { fs } = await prepareFixtures({
      fixturesPath: `${__dirname}/fixtures/watch`,
      fixturesTargetPath,
    });

    fs.delete(path.join(fixturesTargetPath, 'tests/index.test.ts'));
    fs.delete(path.join(fixturesTargetPath, 'tests/another.test.ts'));
    fs.delete(path.join(fixturesTargetPath, 'src/helper.ts'));

    fs.update(
      path.join(fixturesTargetPath, 'rstest.config.mts'),
      `import { defineConfig } from '@rstest/core';

export default defineConfig({
  browser: {
    enabled: true,
    provider: 'playwright',
    headless: true,
    port: 0,
  },
  source: {
    preEntry: ['./src/preEntry.ts'],
  },
  include: ['tests/**/*.test.ts'],
});
`,
    );

    const preHelperPath = path.join(fixturesTargetPath, 'src/preHelper.ts');
    const tokensCssPath = path.join(fixturesTargetPath, 'src/tokens.css');
    const workerHelperPath = path.join(
      fixturesTargetPath,
      'src/workerHelper.ts',
    );

    fs.create(preHelperPath, `export const preVersion = 'pre:v1';\n`);
    fs.create(
      path.join(fixturesTargetPath, 'src/preEntry.ts'),
      `import { preVersion } from './preHelper';

(globalThis as { __preEntryVersion?: string }).__preEntryVersion = preVersion;
`,
    );

    fs.create(tokensCssPath, `:root { --shared-color: rgb(1, 2, 3); }\n`);
    fs.create(
      path.join(fixturesTargetPath, 'src/shared.css'),
      `@import './tokens.css';
/* ${'c'.repeat(25_000)} */
.shared-swatch {
  color: var(--shared-color);
}
`,
    );

    fs.create(workerHelperPath, `export const workerVersion = 'worker:v1';\n`);
    fs.create(
      path.join(fixturesTargetPath, 'src/worker.ts'),
      `import { workerVersion } from './workerHelper';

self.onmessage = () => {
  self.postMessage(workerVersion);
};
`,
    );

    const cssTestCode = (
      name: string,
    ) => `import { expect, it } from '@rstest/core';
import '../src/shared.css';

it('reads shared CSS token in ${name}', () => {
  const el = document.createElement('div');
  el.className = 'shared-swatch';
  document.body.appendChild(el);
  expect(getComputedStyle(el).color).toBe('rgb(1, 2, 3)');
  el.remove();
});
`;

    fs.create(
      path.join(fixturesTargetPath, 'tests/cssA.test.ts'),
      cssTestCode('a'),
    );
    fs.create(
      path.join(fixturesTargetPath, 'tests/cssB.test.ts'),
      cssTestCode('b'),
    );

    fs.create(
      path.join(fixturesTargetPath, 'tests/worker.test.ts'),
      `import { expect, it } from '@rstest/core';

it('receives message from bundled Web Worker', async () => {
  const worker = new Worker(new URL('../src/worker.ts', import.meta.url));
  try {
    const reply = await new Promise<string>((resolve, reject) => {
      worker.onmessage = (event) => resolve(String(event.data));
      worker.onerror = (event) => reject(event.error ?? new Error(event.message));
      worker.postMessage('ping');
    });
    expect(reply).toBe('worker:v1');
  } finally {
    worker.terminate();
  }
});
`,
    );

    fs.create(
      path.join(fixturesTargetPath, 'tests/unrelated.test.ts'),
      `import { expect, it } from '@rstest/core';

it('observes preEntry global without importing CSS or worker', () => {
  expect(
    (globalThis as { __preEntryVersion?: string }).__preEntryVersion,
  ).toBe('pre:v1');
});
`,
    );

    const { cli } = await runBrowserWatchCliWithCwd(fixturesTargetPath);

    try {
      await cli.waitForStdout('Test Files 4 passed');
      await cli.waitForStdout('Waiting for file changes...');

      // 1. Edit Web Worker helper (lives in a separate runtime chunk): only
      // worker.test.ts must rerun.
      cli.resetStd();
      fs.update(workerHelperPath, (content) =>
        content.replace('worker:v1', 'worker:v2'),
      );

      await cli.waitForStdout('Re-running 1 affected test file(s)');
      expect(cli.stdout).toMatch(
        /\[Watch\] Affected test files:.*worker\.test\.ts/,
      );
      expect(cli.stdout).not.toMatch(
        /\[Watch\] Affected test files:.*unrelated\.test\.ts/,
      );
      await cli.waitForStdout('Test Files 1 failed | 3 passed');
      await cli.waitForStdout('Waiting for file changes...');

      // 2. Edit CSS @import leaf used by shared.css (> 25KB): only cssA and
      // cssB must rerun.
      cli.resetStd();
      fs.update(tokensCssPath, (content) =>
        content.replace('rgb(1, 2, 3)', 'rgb(4, 5, 6)'),
      );

      await cli.waitForStdout('Re-running 2 affected test file(s)');
      expect(cli.stdout).toMatch(
        /\[Watch\] Affected test files:.*cssA\.test\.ts/,
      );
      expect(cli.stdout).toMatch(
        /\[Watch\] Affected test files:.*cssB\.test\.ts/,
      );
      expect(cli.stdout).not.toMatch(
        /\[Watch\] Affected test files:.*worker\.test\.ts/,
      );
      expect(cli.stdout).not.toMatch(
        /\[Watch\] Affected test files:.*unrelated\.test\.ts/,
      );
      await cli.waitForStdout('Test Files 3 failed | 1 passed');
      await cli.waitForStdout('Waiting for file changes...');

      // 3. Edit transitive dependency of source.preEntry (lives in runner
      // entrypoint runtime chunk): all 4 test files must rerun.
      cli.resetStd();
      fs.update(preHelperPath, (content) =>
        content.replace('pre:v1', 'pre:v2'),
      );

      await cli.waitForStdout(
        '[Watch] Pre-entry file changed, re-running all test files of the project',
      );
      await cli.waitForStdout('Re-running 4 affected test file(s)');
      await cli.waitForStdout('✗ tests/unrelated.test.ts');
      await cli.waitForStdout('Test Files 4 failed');
      await cli.waitForStdout('Waiting for file changes...');
    } finally {
      await killCliProcessTree(cli);
      await deleteFixtureTarget(fs, fixturesTargetPath);
    }
  }, 60_000);
});
