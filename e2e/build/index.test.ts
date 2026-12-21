import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@rstest/core';
import { prepareFixtures, runRstestCli } from '../scripts/';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

describe('test build config', () => {
  it.for(['rstest', ''])(
    'keeps startup DEBUG=%s when the config changes process.env.DEBUG',
    async (debug, { onTestFinished }) => {
      const cwd = join(__dirname, 'fixtures-test-debug');
      const { fs: fixture } = await prepareFixtures({
        fixturesPath: join(__dirname, 'fixtures/define'),
        fixturesTargetPath: cwd,
      });
      fixture.update(
        join(cwd, 'rstest.config.mts'),
        (config) =>
          `process.env.DEBUG = '${debug ? '' : 'rstest'}';\n${config}`,
      );

      const { cli, expectExecSuccess } = await runRstestCli({
        command: 'rstest',
        args: ['run'],
        options: { nodeOptions: { cwd, env: { DEBUG: debug } } },
        onTestFinished,
      });
      await expectExecSuccess();
      expect(cli.stdout.includes('config inspection completed')).toBe(!!debug);
    },
  );

  it.concurrent.for([
    { name: 'define' },
    { name: 'alias' },
    { name: 'plugin' },
    { name: 'modifyRstestConfig' },
    { name: 'tools/rspack' },
    { name: 'styleReplacement' },
    { name: 'styleFallback' },
    { name: 'decorators' },
  ])(
    '$name config should work correctly',
    async ({ name }, { onTestFinished }) => {
      // Run each fixture inside its own directory so the default output path
      // (dist/.rstest-temp) is scoped to that fixture and never collides with
      // sibling test files that also spawn rstest under e2e/build/.
      const { expectExecSuccess } = await runRstestCli({
        command: 'rstest',
        args: ['run'],
        onTestFinished,
        options: {
          nodeOptions: {
            cwd: join(__dirname, 'fixtures', name),
          },
        },
      });

      await expectExecSuccess();
    },
  );

  it('skips output comparisons for a single in-memory project', async ({
    onTestFinished,
  }) => {
    const { cli, expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        '--config',
        'rstest.incremental.config.mts',
        '--project',
        'default',
      ],
      onTestFinished,
      options: {
        nodeOptions: { cwd: join(__dirname, 'fixtures/tools/rspack') },
      },
    });

    await expectExecSuccess();
    expect(cli.stdout).toContain('compareBeforeEmit default: false');
  });

  it.for(['run', 'list'] as const)(
    'applies Node compiler defaults and explicit overrides for %s',
    async (command, { onTestFinished }) => {
      const { cli, expectExecSuccess } = await runRstestCli({
        command: 'rstest',
        args: [command, '--config', 'rstest.incremental.config.mts'],
        onTestFinished,
        options: {
          nodeOptions: {
            cwd: join(__dirname, 'fixtures/tools/rspack'),
          },
        },
      });

      await expectExecSuccess();

      expect(cli.stdout).toContain('compareBeforeEmit default: false');
      expect(cli.stdout).toContain('incremental default: false');
      expect(cli.stdout).toContain('incremental explicit-object: true');
      expect(cli.stdout).toContain('incremental explicit-callback: true');
      expect(cli.stdout).toContain(
        'watch filesystem default: NativeWatchFileSystem',
      );
      for (const project of ['explicit-object', 'explicit-callback']) {
        expect(cli.stdout).toContain(`compareBeforeEmit ${project}: true`);
        expect(cli.stdout).toContain(
          `watch filesystem ${project}: NodeWatchFileSystem`,
        );
      }
      for (const project of [
        'default',
        'explicit-object',
        'explicit-callback',
      ]) {
        expect(cli.stdout).toContain(`watch ignores ${project}: **/**`);
      }
      if (command === 'list') {
        expect(cli.stdout).toContain(
          'tools.rspack config should work correctly',
        );
      }
    },
  );

  it('modifyRstestConfig should apply before listing test files', async ({
    onTestFinished,
  }) => {
    const { cli, expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['list', '--filesOnly'],
      onTestFinished,
      options: {
        nodeOptions: {
          cwd: join(__dirname, 'fixtures/modifyRstestConfig'),
        },
      },
    });

    await expectExecSuccess();

    expect(cli.stdout).toContain('project-a.test.ts');
    expect(cli.stdout).toContain('project-b.test.ts');
    expect(cli.stdout).toContain('return-project.test.ts');
    expect(cli.stdout).not.toContain('ignored.test.ts');
  });

  it('modifyRstestConfig should apply when initial node test entries are empty', async ({
    onTestFinished,
  }) => {
    const { cli, expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['run', '--config', 'rstest.noInitialTests.config.mts'],
      onTestFinished,
      options: {
        nodeOptions: {
          cwd: join(__dirname, 'fixtures/modifyRstestConfig'),
        },
      },
    });

    await expectExecSuccess();

    expect(cli.stdout).toContain('uses project-a modified config');
    expect(cli.stdout).not.toContain('No test files found');
  });

  it('modifyRstestConfig should refresh run plan before dependency checks', async ({
    onTestFinished,
  }) => {
    const { cli, expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['run', '--config', 'rstest.environment.config.mts'],
      onTestFinished,
      options: {
        nodeOptions: {
          cwd: join(__dirname, 'fixtures/modifyRstestConfig'),
        },
      },
    });

    await expectExecSuccess();

    expect(cli.stdout).toContain('uses modified jsdom environment');
    expect(cli.stdout).not.toContain('No test files found');
  });

  it('modifyRstestConfig should refresh run plan when tests are removed', async ({
    onTestFinished,
  }) => {
    const { cli, expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['run', '--config', 'rstest.emptyAfterModify.config.mts'],
      onTestFinished,
      options: {
        nodeOptions: {
          cwd: join(__dirname, 'fixtures/modifyRstestConfig'),
        },
      },
    });

    await expectExecSuccess();

    expect(cli.stdout).toContain('No test files found');
    expect(cli.stdout).not.toContain('uses project-a modified config');
  });

  it('modifyRstestConfig should preserve shard partition', async ({
    onTestFinished,
  }) => {
    const { cli, expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['run', '--config', 'rstest.shard.config.mts', '--shard', '1/2'],
      onTestFinished,
      options: {
        nodeOptions: {
          cwd: join(__dirname, 'fixtures/modifyRstestConfig'),
        },
      },
    });

    await expectExecSuccess();

    expect(cli.stdout).toContain('Running shard 1 of 2 (2 of 3 test files)');
    expect(cli.stdout).toContain('shard-a.test.ts');
    expect(cli.stdout).toContain('shard-b.test.ts');
    expect(cli.stdout).not.toContain('shard-c.test.ts');
  });

  it('modifyRstestConfig should print final shard count when listing test files', async ({
    onTestFinished,
  }) => {
    const { cli, expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: [
        'list',
        '--filesOnly',
        '--config',
        'rstest.listShard.config.mts',
        '--shard',
        '1/2',
      ],
      onTestFinished,
      options: {
        nodeOptions: {
          cwd: join(__dirname, 'fixtures/modifyRstestConfig'),
        },
      },
    });

    await expectExecSuccess();

    const logs = cli.stdout?.split('\n').filter(Boolean);
    expect(logs).toEqual([
      'Running shard 1 of 2 (2 of 3 test files)',
      'shard-a.test.ts',
      'shard-b.test.ts',
    ]);
  });

  it('should write output to customized distPath.root', async ({
    onTestFinished,
  }) => {
    const fixtureDir = join(__dirname, 'fixtures/customOutput');
    const defaultOutputPath = join(fixtureDir, 'dist/.rstest-temp');
    const customOutputPath = join(fixtureDir, 'custom/.rstest-temp');

    fs.rmSync(defaultOutputPath, { recursive: true, force: true });
    fs.rmSync(join(fixtureDir, 'custom'), {
      recursive: true,
      force: true,
    });

    const { expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['run'],
      onTestFinished,
      options: {
        nodeOptions: {
          cwd: fixtureDir,
        },
      },
    });

    await expectExecSuccess();

    expect(fs.existsSync(join(customOutputPath, 'rstest-manifest.json'))).toBe(
      true,
    );
    expect(
      fs.existsSync(
        join(
          customOutputPath,
          process.env.RSTEST_OUTPUT_MODULE === 'false'
            ? 'rstest-runtime.js'
            : 'rstest-runtime.mjs',
        ),
      ),
    ).toBe(true);
    expect(fs.existsSync(join(defaultOutputPath, 'rstest-manifest.json'))).toBe(
      false,
    );
  });
  it('runs tests when the worker cannot read the disk output directory', async ({
    onTestFinished,
  }) => {
    const outputDir = await fs.promises.mkdtemp(
      join(tmpdir(), 'rstest-permission-output-'),
    );
    onTestFinished(() =>
      fs.promises.rm(outputDir, {
        recursive: true,
        force: true,
        maxRetries: 10,
      }),
    );

    const { expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['run'],
      onTestFinished,
      options: {
        nodeOptions: {
          cwd: join(__dirname, 'fixtures/customOutput'),
          env: { RSTEST_PERMISSION_OUTPUT_DIR: outputDir },
        },
      },
    });

    await expectExecSuccess();
    expect(fs.existsSync(join(outputDir, 'rstest-manifest.json'))).toBe(true);
  });
});

it('reports configured Less compilation errors instead of ignoring styles', async ({
  onTestFinished,
}) => {
  const { cli, expectExecFailed } = await runRstestCli({
    command: 'rstest',
    args: ['run', '--config', 'rstest.errors.config.mts'],
    onTestFinished,
    options: {
      nodeOptions: { cwd: join(__dirname, 'fixtures/styleFallback') },
    },
  });
  await expectExecFailed();
  expect(cli.stderr).toContain('Variable @color is undefined');
  expect(cli.stderr).not.toContain('from ./styleFallbackLoader.mjs');
});
