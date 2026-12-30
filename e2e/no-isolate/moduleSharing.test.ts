import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@rstest/core';
import { prepareFixtures, runRstestCli } from '../scripts/';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const [nodeMajor = 0, nodeMinor = 0, nodePatch = 0] = process.versions.node
  .split('.')
  .map(Number);
const supportsJSDOM30 =
  nodeMajor >= 26 ||
  (nodeMajor === 24 && nodeMinor >= 15) ||
  (nodeMajor === 22 &&
    (nodeMinor > 22 || (nodeMinor === 22 && nodePatch >= 2)));

describe('module state sharing under isolate: false', () => {
  it.for(['forks', 'vmForks', 'vmThreads'] as const)(
    'uses the resolved environment module under %s',
    async (pool, { onTestFinished }) => {
      const { cli, expectExecSuccess } = await runRstestCli({
        command: 'rstest',
        args: ['run', '--pool', pool],
        onTestFinished,
        options: {
          nodeOptions: {
            cwd: join(__dirname, 'fixtures', 'environment-module-affinity'),
            env: { DEBUG: 'rstest' },
          },
        },
      });

      await expectExecSuccess();
      if (supportsJSDOM30) {
        expect(cli.stdout).toContain('loaded bundled test environment jsdom');
        expect(cli.stdout + cli.stderr).not.toContain(
          'falling back to its native entry',
        );
      } else {
        expect(cli.stdout).not.toContain('bundled test environment jsdom');
      }
    },
  );

  it('restores project-scoped globals before reusing a worker', async ({
    onTestFinished,
  }) => {
    const fixturesTargetPath = join(
      __dirname,
      `fixtures-test-project-state-cleanup${
        process.env.RSTEST_OUTPUT_MODULE !== 'false' ? '-module' : ''
      }`,
    );
    await prepareFixtures({
      fixturesPath: join(__dirname, 'fixtures', 'project-state-cleanup'),
      fixturesTargetPath,
    });

    const { cli, expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['run'],
      onTestFinished,
      options: {
        nodeOptions: {
          cwd: fixturesTargetPath,
        },
      },
    });

    await expectExecSuccess();
    expect(cli.stdout).not.toContain('PROJECT_A_INTERCEPTED_LOG');
    expect(cli.stdout).toContain('PROJECT_B_RAW_LOG');
  });

  // Entry chunks (setup and test files) run their module when they are
  // evaluated, so each file needs a fresh one. A shared chunk only defines
  // modules, so a reused worker must not compile it again for every file.
  it.for(['forks', 'threads'] as const)(
    'evaluates a shared chunk once per worker in %s',
    async (pool, { onTestFinished }) => {
      const { cli, expectExecSuccess } = await runRstestCli({
        command: 'rstest',
        args: ['run', '--pool', pool],
        onTestFinished,
        options: {
          nodeOptions: {
            cwd: join(__dirname, 'fixtures', 'chunk-reuse'),
          },
        },
      });

      await expectExecSuccess();
      const files = [
        ...cli.stdout.matchAll(/pid (\d+): (shared \d+, setup \d+)/g),
      ];
      expect(new Set(files.map(([, pid]) => pid)).size).toBe(1);
      expect(files.map(([, , evaluations]) => evaluations)).toEqual([
        'shared 1, setup 1',
        'shared 1, setup 2',
      ]);
    },
  );

  // Runs the whole `sharing` fixture dir (one worker, isolate: false) and
  // asserts every file passes. The fixtures never assume a file execution order
  // (the runner does not guarantee one); each guard holds whichever way the
  // files are scheduled. Covers five regressions:
  // - https://github.com/web-infra-dev/rstest/issues/1373: a module imported by
  //   multiple files is evaluated once per worker (state shared) while setup
  //   still re-runs per file (a/b.test.ts + shared.ts).
  // - https://github.com/web-infra-dev/rstest/issues/1376: a context-bound API
  //   captured in a shared module must resolve the current file, not the
  //   evaluating file's torn-down context. Three peer files drive the WHOLE
  //   surface through one persisted helper (surfaceA/B/C + surfaceHelper.ts);
  //   whichever runs second exercises the late-bind path, and its shared
  //   afterAll (a non-first file's) is observed by whichever runs third. The
  //   subtle `expect` self-delegation is unit-covered
  //   (tests/runtime/api/expect.test.ts).
  // - https://github.com/web-infra-dev/rstest/pull/1376#discussion_r3457255132: a
  //   mock defined in a module shared across files persists, so `clearMocks`
  //   must keep resetting it across the file boundary even though the per-file
  //   reset no longer clears the (weakly-held) registry (mockShareA/mockShareB +
  //   sharedMock.ts).
  // - https://github.com/web-infra-dev/rstest/issues/767: the test environment
  //   shares the module registry's per-worker lifetime. A persisted module may
  //   capture the DOM at evaluation time (`@testing-library/dom`'s `screen`
  //   binds `document.body` at import); with a per-file environment teardown
  //   those captures dangled on a closed jsdom window, failing every file after
  //   the first on a reused worker — so `shared.ts` captures the DOM alongside
  //   its eval counter, and its a/b.test.ts peers assert both. The flip side is
  //   that a worker must never serve two environment configs: an environment
  //   docblock splits this jsdom project in two, and the Node group must not
  //   inherit DOM globals from the jsdom group.
  // - #2495: a file filter makes both groups enqueue together. Each group has
  //   multiple files so either can run first without hiding worker churn.
  it.for(['forks', 'threads'])(
    'shares module state and reuses one worker per environment in %s',
    async (pool, { onTestFinished }) => {
      const { cli, expectExecSuccess } = await runRstestCli({
        command: 'rstest',
        args: ['run', '.test.ts', '--pool', pool],
        onTestFinished,
        options: {
          nodeOptions: {
            cwd: join(__dirname, 'fixtures', 'sharing'),
          },
        },
      });

      await expectExecSuccess();
      const files = [
        ...cli.stdout.matchAll(/sharing (node|jsdom) worker (\d+:\d+)/g),
      ];
      for (const environment of ['node', 'jsdom']) {
        const group = files.filter(([, name]) => name === environment);
        expect(group.length).toBeGreaterThan(1);
        expect(new Set(group.map(([, , id]) => id)).size).toBe(1);
      }
      expect(new Set(files.map(([, , id]) => id)).size).toBe(2);
    },
  );
});
