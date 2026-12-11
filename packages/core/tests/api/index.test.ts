import { mkdirSync, writeFileSync } from 'node:fs';
import { createRstest as createBuiltRstest } from '@rstest/core/api';
import { join } from 'pathe';
import stripAnsi from 'strip-ansi';
import { createRstest } from '../../src/api';
import type { RstestConfig } from '../../src/types';
import { withTempDir } from '../helpers/tempDir';
import {
  emptyDuration,
  emptyRunSummary,
  emptySnapshotSummary,
} from '../reporter/helpers';

const defaultReporterConfig = [
  [
    'default',
    {
      logger: {
        outputStream: process.stdout,
        errorStream: process.stderr,
        getColumns: () => 80,
      },
    },
  ],
] satisfies RstestConfig['reporters'];

const withProcessOutputState = async (
  callback: (state: {
    stdoutWrite: typeof process.stdout.write;
    stderrWrite: typeof process.stderr.write;
    exitListenerCount: number;
  }) => Promise<void>,
): Promise<void> => {
  const stdoutWrite = process.stdout.write;
  const stderrWrite = process.stderr.write;
  const exitListenerCount = process.listenerCount('exit');
  try {
    await callback({ stdoutWrite, stderrWrite, exitListenerCount });
  } finally {
    process.stdout.write = stdoutWrite;
    process.stderr.write = stderrWrite;
  }
};

const writeEmptyBlobReport = (root: string): void => {
  mkdirSync(join(root, '.rstest-reports'));
  writeFileSync(
    join(root, '.rstest-reports/blob.json'),
    JSON.stringify({
      version: `${RSTEST_VERSION}:2`,
      runStart: { files: [] },
      results: [],
      testResults: [],
      summary: emptyRunSummary,
      duration: emptyDuration,
      snapshotSummary: emptySnapshotSummary,
      unhandledErrors: [],
      files: {},
    }),
  );
};

describe('createRstest', () => {
  it('uses config file provenance for build cache dependencies', async () => {
    await withTempDir('rstest-api-config-', async (root) => {
      for (const filePath of [
        join(root, 'configs/rstest.config.mts'),
        'configs/rstest.config.mts',
      ]) {
        const rstest = await createRstest({
          cwd: root,
          config: {
            content: {
              root: './project',
              performance: {
                buildCache: {
                  buildDependencies: ['./cache-flags.ts'],
                },
              },
            },
            filePath,
            dependencies: [join(root, 'configs/shared.ts')],
          },
        });

        expect(rstest.context.projects[0]?.configFileDependencies).toEqual([
          join(root, 'configs/shared.ts'),
        ]);
        expect(rstest.context.config.performance?.buildCache).toMatchObject({
          buildDependencies: [join(root, 'configs/cache-flags.ts')],
        });
      }
    });
  });

  it('adds the root config file and its dependencies to forceRerunTriggers', async () => {
    await withTempDir('rstest-api-triggers-', async (root) => {
      const rstest = await createRstest({
        cwd: root,
        config: {
          content: {},
          filePath: join(root, 'custom.config.ts'),
          dependencies: [join(root, 'shared.ts')],
        },
      });

      expect(rstest.context.config.forceRerunTriggers).toEqual([
        '**/package.json/**',
        '**/rstest.config.*',
        join(root, 'custom.config.ts'),
        join(root, 'shared.ts'),
      ]);
    });
  });

  it('keeps explicit forceRerunTriggers on the root config', async () => {
    await withTempDir('rstest-api-triggers-', async (root) => {
      const rstest = await createRstest({
        cwd: root,
        config: {
          content: { forceRerunTriggers: [] },
          filePath: join(root, 'custom.config.ts'),
          dependencies: [join(root, 'shared.ts')],
        },
      });

      expect(rstest.context.config.forceRerunTriggers).toEqual([]);
    });
  });

  it('does not instantiate reporters for the metadata snapshot', async () => {
    await withProcessOutputState(async (state) => {
      const config = {
        reporters: defaultReporterConfig,
      } satisfies RstestConfig;

      for (let index = 0; index < 2; index++) {
        const rstest = await createRstest({ config });

        expect(rstest.context.config.reporters).toEqual(config.reporters);
        expect(process.stdout.write).toBe(state.stdoutWrite);
        expect(process.stderr.write).toBe(state.stderrWrite);
        expect(process.listenerCount('exit')).toBe(state.exitListenerCount);
      }
    });
  });

  it('rejects unmatched selectors when explicit projects are configured', async () => {
    await withTempDir('rstest-api-project-filter-', async (root) => {
      const projectRoot = join(root, 'alpha');
      mkdirSync(projectRoot);
      writeFileSync(join(root, 'root.test.js'), "test('root', () => {});\n");
      writeFileSync(
        join(projectRoot, 'alpha.test.js'),
        "test('alpha', () => {});\n",
      );
      const rstest = await createBuiltRstest({
        cwd: root,
        config: {
          globals: true,
          reporters: [],
          projects: [
            {
              name: 'alpha',
              root: './alpha',
              globals: true,
              include: ['alpha.test.js'],
            },
          ],
        },
      });
      const project = ['missing'];
      const message = 'No projects found';

      const error: Error = await rstest.run({ project }).then(
        () => {
          throw new Error('run() resolved');
        },
        (reason) => reason,
      );
      const errorMessage = stripAnsi(error.message);
      expect(errorMessage).toMatch(/^No projects found,/);
      expect(errorMessage).toContain('projectName filter: [\n  "missing"\n]');
      await expect(rstest.watch({ project })).rejects.toThrow(message);
      await expect(rstest.listTests({ project })).rejects.toThrow(message);
    });
  });

  it('ignores project selectors for an implicit root project like the CLI', async () => {
    await withTempDir('rstest-api-root-project-filter-', async (root) => {
      writeFileSync(join(root, 'root.test.js'), "test('root', () => {});\n");
      const rstest = await createBuiltRstest({
        cwd: root,
        config: {
          globals: true,
          include: ['root.test.js'],
          reporters: [],
        },
      });
      const project = ['missing'];

      await expect(rstest.run({ project })).resolves.toMatchObject({
        status: 'passed',
        results: [
          expect.objectContaining({
            project: 'rstest',
            testPath: join(root, 'root.test.js'),
          }),
        ],
        summary: { tests: { total: 1 } },
        unhandledErrors: [],
      });
    });
  });

  it('exposes the default project and listed test metadata', async () => {
    await withTempDir('rstest-api-default-project-', async (root) => {
      const testPath = join(root, 'root.test.js');
      writeFileSync(
        testPath,
        "describe('suite', () => { test('case', () => {}); });\n",
      );
      const rstest = await createBuiltRstest({
        cwd: root,
        config: {
          globals: true,
          include: ['root.test.js'],
          reporters: [],
        },
      });

      expect(rstest.context.projects).toHaveLength(1);
      expect(rstest.context.projects[0]).toMatchObject({
        name: 'rstest',
        rootPath: root,
      });

      const listed = await rstest.listTests({ includeSuites: true });
      expect(
        listed.map(({ project, testPath, name, fullName, type }) => ({
          project,
          testPath,
          name,
          fullName,
          type,
        })),
      ).toEqual([
        {
          project: 'rstest',
          testPath,
          name: 'suite',
          fullName: 'suite',
          type: 'suite',
        },
        {
          project: 'rstest',
          testPath,
          name: 'case',
          fullName: 'suite > case',
          type: 'case',
        },
      ]);

      const [file] = await rstest.listTests({ filesOnly: true });
      expect(file).toEqual({ project: 'rstest', testPath, type: 'file' });
      expect(file).not.toHaveProperty('name');
      expect(file).not.toHaveProperty('fullName');
    });
  });

  it('reports a non-integer shard as an operation error', async () => {
    await withTempDir('rstest-api-invalid-shard-', async (root) => {
      const rstest = await createBuiltRstest({
        cwd: root,
        config: { reporters: [] },
      });

      await expect(rstest.run({ shard: '1.5/2' })).rejects.toThrow(
        'Invalid shard option: 1.5/2',
      );
    });
  });

  it('reports zero-match status according to the operation semantics', async () => {
    await withTempDir('rstest-api-zero-match-', async (root) => {
      const rstest = await createRstest({
        cwd: root,
        config: {
          include: ['*.test.js'],
          reporters: [],
        },
      });

      await expect(rstest.run()).resolves.toMatchObject({ status: 'failed' });
      await expect(
        rstest.run({ passWithNoTests: true }),
      ).resolves.toMatchObject({ status: 'passed' });

      let initialWatchStatus;
      const watcher = await rstest.watch({
        onResult(result) {
          initialWatchStatus = result.status;
        },
      });
      expect(initialWatchStatus).toBe('passed');
      await watcher.close();
    });
  });

  it('runs onExit for per-operation TTY reporters', async () => {
    await withTempDir('rstest-api-reporter-', async (root) => {
      writeFileSync(join(root, 'index.test.js'), "test('works', () => {});\n");
      await withProcessOutputState(async (state) => {
        const stdoutIsTTY = process.stdout.isTTY;
        const ci = process.env.CI;
        Object.defineProperty(process.stdout, 'isTTY', {
          configurable: true,
          value: true,
        });
        delete process.env.CI;

        try {
          const rstest = await createBuiltRstest({
            cwd: root,
            config: {
              globals: true,
              include: ['*.test.js'],
              reporters: [['default', { summary: false }]],
            },
          });

          for (let index = 0; index < 2; index++) {
            await expect(rstest.run()).resolves.toMatchObject({
              status: 'passed',
            });
            expect(process.stdout.write).toBe(state.stdoutWrite);
            expect(process.stderr.write).toBe(state.stderrWrite);
            expect(process.listenerCount('exit')).toBe(state.exitListenerCount);
          }
        } finally {
          Object.defineProperty(process.stdout, 'isTTY', {
            configurable: true,
            value: stdoutIsTTY,
          });
          if (ci === undefined) {
            delete process.env.CI;
          } else {
            process.env.CI = ci;
          }
        }
      });
    });
  });

  it('runs custom reporter onExit after run, merge, and watch close, but not list', async () => {
    await withTempDir('rstest-api-custom-reporter-', async (root) => {
      writeFileSync(join(root, 'index.test.js'), "test('works', () => {});\n");
      writeEmptyBlobReport(root);
      const onExit = rs.fn(async () => {});
      const rstest = await createBuiltRstest({
        cwd: root,
        config: {
          globals: true,
          include: ['index.test.js'],
          reporters: [{ onExit }],
        },
      });

      await rstest.run();
      expect(onExit).toHaveBeenCalledTimes(1);

      await rstest.listTests();
      // List contexts attach no reporters, so they have no onExit hook to run.
      expect(onExit).toHaveBeenCalledTimes(1);

      await rstest.mergeReports();
      expect(onExit).toHaveBeenCalledTimes(2);

      const watcher = await rstest.watch();
      expect(onExit).toHaveBeenCalledTimes(2);
      await watcher.close();
      expect(onExit).toHaveBeenCalledTimes(3);
    });
  });

  it('does not replace a run result with a reporter onExit error', async () => {
    await withTempDir('rstest-api-reporter-on-exit-error-', async (root) => {
      writeFileSync(join(root, 'index.test.js'), "test('works', () => {});\n");
      const rstest = await createBuiltRstest({
        cwd: root,
        config: {
          globals: true,
          include: ['index.test.js'],
          reporters: [
            {
              onExit() {
                throw new Error('onExit failed');
              },
            },
          ],
        },
      });

      await expect(rstest.run()).resolves.toMatchObject({ status: 'passed' });
    });
  });

  it('runs onExit when watch creation rejects blob reporting', async () => {
    await withTempDir('rstest-api-watch-blob-', async (root) => {
      await withProcessOutputState(async (state) => {
        const onExit = rs.fn();
        const rstest = await createBuiltRstest({
          cwd: root,
          config: {
            reporters: [...defaultReporterConfig, { onExit }, 'blob'],
          },
        });

        await expect(rstest.watch()).rejects.toThrow(
          'Blob reporter is not supported in watch mode.',
        );
        expect(onExit).toHaveBeenCalledTimes(1);
        expect(process.stdout.write).toBe(state.stdoutWrite);
        expect(process.stderr.write).toBe(state.stderrWrite);
        expect(process.listenerCount('exit')).toBe(state.exitListenerCount);
      });
    });
  });

  it('accepts custom reporter instances and tuples in RunOptions.reporters without mutating base config', async () => {
    await withTempDir('rstest-api-run-reporters-', async (root) => {
      writeFileSync(join(root, 'index.test.js'), "test('works', () => {});\n");
      const baseEnd = rs.fn();
      const overrideEnd = rs.fn();
      const rstest = await createBuiltRstest({
        cwd: root,
        config: {
          globals: true,
          include: ['index.test.js'],
          reporters: [{ onTestRunEnd: baseEnd }],
        },
      });

      await expect(
        rstest.run({
          reporters: [
            { onTestRunEnd: overrideEnd },
            ['default', { summary: false }],
          ],
        }),
      ).resolves.toMatchObject({ status: 'passed' });
      expect(overrideEnd).toHaveBeenCalledTimes(1);
      expect(baseEnd).not.toHaveBeenCalled();

      await expect(rstest.run()).resolves.toMatchObject({ status: 'passed' });
      expect(overrideEnd).toHaveBeenCalledTimes(1);
      expect(baseEnd).toHaveBeenCalledTimes(1);
    });
  });

  it('applies reporters and coverage overrides in mergeReports without mutating base config', async () => {
    await withTempDir('rstest-api-merge-overrides-', async (root) => {
      writeEmptyBlobReport(root);
      const baseEnd = rs.fn();
      const overrideEnd = rs.fn();
      const rstest = await createBuiltRstest({
        cwd: root,
        config: {
          reporters: [{ onTestRunEnd: baseEnd }],
          coverage: {
            enabled: true,
            provider: 'v8',
          },
        },
      });

      // Base config enables v8 coverage (which is absent in the temp dir),
      // so succeeding here proves `coverage: false` took effect and extra
      // run-only keys on the options object are not forwarded.
      const optionsWithExtraRunFields = {
        reporters: [{ onTestRunEnd: overrideEnd }],
        coverage: false as const,
        shard: 'invalid',
      };
      const disabledResult = await rstest.mergeReports(
        optionsWithExtraRunFields,
      );
      expect(disabledResult.status).toBe('passed');
      expect(disabledResult.coverage).toBeUndefined();
      expect(overrideEnd).toHaveBeenCalledTimes(1);
      expect(baseEnd).not.toHaveBeenCalled();
      expect(rstest.context.config.coverage.enabled).toBe(true);

      await expect(rstest.mergeReports()).rejects.toThrow(
        /Failed to load coverage provider module:.*@rstest\/coverage-v8/,
      );
      expect(baseEnd).not.toHaveBeenCalled();

      await expect(
        rstest.mergeReports({
          reporters: [{ onTestRunEnd: overrideEnd }],
          coverage: { enabled: true, provider: 'istanbul' },
        }),
      ).rejects.toThrow(
        /Failed to load coverage provider module:.*@rstest\/coverage-istanbul/,
      );
    });
  });
});
