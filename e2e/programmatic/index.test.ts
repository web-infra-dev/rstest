import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@rstest/core';
import { join as joinPosix } from 'pathe';
import { BROWSER_PORTS } from '../browser-mode/fixtures/ports';
import {
  shouldRunFirefoxBrowserTests,
  shouldRunHeadedBrowserTests,
} from '../browser-mode/utils';
import { parseMarkerPayload, runRstestCli } from '../scripts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const fixturesDir = join(__dirname, 'fixtures');

const parsePayload = (stdout: string) =>
  parseMarkerPayload<Record<string, any>>(stdout, '__RSTEST_API_RESULT__');

// The three browser-filter cases run one after another and each child exits
// before the next spawns, so one port serves all of them.
const BROWSERS_FILTER_PORT = BROWSER_PORTS['programmatic-browsers-filter'];

describe('programmatic createRstest', () => {
  it.for(['forks', 'vmThreads'] as const)(
    'uses inline config and rejects build failures with %s',
    async (pool, { onTestFinished }) => {
      const { cli } = await runRstestCli({
        command: 'node',
        args: ['run-inline.mjs', pool],
        onTestFinished,
        options: { nodeOptions: { cwd: fixturesDir } },
      });

      await cli.exec;
      const result = parsePayload(cli.stdout);

      expect(result.context).toEqual({
        rootPath: join(fixturesDir, 'disk'),
        include: ['*.test.ts'],
        projects: [
          {
            name: 'rstest',
            rootPath: join(fixturesDir, 'disk'),
            configFileDependencies: [],
          },
        ],
      });
      expect(result.reporterFiles).toBe(1);
      expect(result.pool).toMatchObject({
        type: pool,
        maxWorkers: 1,
        memoryLimit: '256MB',
      });
      expect(result.status).toBe('passed');
      expect(result.summary).toEqual({
        tests: {
          total: 2,
          passed: 2,
          failed: 0,
          skipped: 0,
          todo: 0,
          flaky: 0,
        },
        files: { total: 1, failed: 0 },
      });
      expect(result.results).toEqual([
        { status: 'passed', testPath: 'sum.test.ts' },
      ]);
      expect(result.unhandledErrors).toEqual([]);
      expect(result.duration.hasTotal).toBe(true);
      expect(result.snapshotPresent).toBe(true);
      expect(result.buildFailure.status).toBe('rejected');
      expect(result.buildFailure.message).toContain(
        'programmatic build exploded',
      );
    },
  );

  it('accepts config + virtual modules plugin (Midscene shape)', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'node',
      args: ['run-virtual.mjs'],
      onTestFinished,
      options: { nodeOptions: { cwd: fixturesDir } },
    });

    await cli.exec;
    const result = parsePayload(cli.stdout);

    expect(result.status).toBe('passed');
    expect(result.repeatRuns).toEqual([
      { status: 'passed', runs: 4 },
      { status: 'passed', runs: 1 },
      { status: 'passed', runs: 3 },
    ]);
    expect(result.summary.tests.passed).toBe(1);
    expect(result.results).toEqual([
      { status: 'passed', testName: 'virtual/programmatic.test.ts' },
    ]);
  });

  it('keeps results for the same path in different projects', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'node',
      args: ['run-multi-project.mjs'],
      onTestFinished,
      options: { nodeOptions: { cwd: fixturesDir } },
    });

    const execution = await cli.exec;
    const result = parsePayload(cli.stdout);

    expect(execution.exitCode).toBe(0);
    expect(result.status).toBe('passed');
    expect(result.results).toEqual([
      { project: 'project-a', testPath: 'sum.test.ts' },
      { project: 'project-b', testPath: 'sum.test.ts' },
    ]);
    expect(result.summary.files).toEqual({ total: 2, failed: 0 });
    expect(cli.stdout).toContain('Test Files 2 passed');
  });

  it('returns metadata from test context and suite hooks', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'node',
      args: ['run-metadata.mjs'],
      onTestFinished,
      options: { nodeOptions: { cwd: fixturesDir } },
    });

    await cli.exec;
    const result = parsePayload(cli.stdout);

    expect(result.status).toBe('passed');
    expect(result.contextProjects).toEqual([
      {
        name: 'rstest',
        rootPath: join(fixturesDir, 'disk'),
        configFileDependencies: [],
      },
    ]);
    expect(result.fileMeta).toEqual({ fileHook: 'afterAll' });
    expect(result.caseMeta).toEqual([
      { fromSuite: true, shared: 'suite' },
      {
        fromSuite: true,
        shared: 'case',
        caseOnly: true,
        caseValue: 'second',
        replaced: true,
      },
    ]);
    expect(result.reporterFileMeta).toEqual({ fileHook: 'afterAll' });
    expect(result.reporterCaseMeta).toEqual([
      { fromSuite: true, shared: 'suite' },
      {
        fromSuite: true,
        shared: 'case',
        caseOnly: true,
        caseValue: 'second',
        replaced: true,
      },
    ]);
    expect(result.suiteMeta).toEqual([
      { fromSuite: true, shared: 'suite', suiteHook: 'afterAll' },
    ]);
  });

  it('isolates exit codes, worker env, and teardown by context', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'node',
      args: ['run-host-safety.mjs'],
      onTestFinished,
      unsetEnv: ['RSTEST'],
      options: {
        nodeOptions: {
          cwd: fixturesDir,
          env: { NODE_ENV: 'production' },
        },
      },
    });

    const execution = await cli.exec;
    const result = parsePayload(cli.stdout);

    expect(execution.exitCode).toBe(0);
    expect(result.results).toEqual(['passed', 'passed']);
    expect(result.initializedEnv).toEqual({
      RSTEST: 'true',
      NODE_ENV: 'production',
    });
    expect(result.reusedWorkerDeletion).toBe(true);
    expect(result.observedMutations).toEqual([]);
    expect(result.successHostState).toEqual({
      value: 'host-value',
      deleted: 'host-delete',
      exitCode: 9,
    });
    expect(result.failure).toEqual({
      status: 'failed',
      summary: {
        tests: { failed: 1 },
        files: { failed: 1 },
      },
      hostExitCode: 0,
      observedMutation: false,
    });
    expect(result.teardownEntries).toEqual(['context-a', 'context-b']);
  });

  it('reports a global teardown failure through the run result status', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'node',
      args: ['run-teardown-failure.mjs'],
      onTestFinished,
      options: { nodeOptions: { cwd: fixturesDir } },
    });

    const execution = await cli.exec;
    const result = parsePayload(cli.stdout);

    // Embedded runs do not mirror the internal exit code, so the resolved
    // result is the only structured failure signal the caller gets. The
    // `onTestRunEnd` payload already dispatched with its pre-teardown status.
    expect(execution.exitCode).toBe(0);
    expect(result.hostExitCode).toBeNull();
    expect(result.status).toBe('failed');
    expect(result.unhandledErrors).toEqual([]);
    expect(result.summary.tests.failed).toBe(0);
  });

  it('reports missing dependencies without prompting embedded callers', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'node',
      args: ['run-missing-dependencies.mjs'],
      onTestFinished,
      unsetEnv: ['CI'],
      options: {
        nodeOptions: { cwd: fixturesDir, env: { NO_COLOR: '1' } },
      },
    });

    const execution = await cli.exec;
    const result = parsePayload(cli.stdout);
    const dependencyMessage =
      'Failed to load coverage provider module: @rstest/coverage-istanbul';

    expect(execution.exitCode).toBe(0);
    expect(result.run).toMatchObject({ status: 'rejected' });
    expect(result.run.message).toContain(dependencyMessage);
    expect(result.watch.message).toContain(dependencyMessage);
    expect(result.mergeReports).toMatchObject({ status: 'rejected' });
    expect(result.mergeReports.message).toContain(dependencyMessage);
    expect(cli.log).not.toContain('Install it now?');
    expect(cli.log).not.toContain('Installing ');
  });

  it('prompts for missing coverage dependencies through runCLI in a TTY host', async ({
    onTestFinished,
  }) => {
    const { cli, expectExecFailed } = await runRstestCli({
      command: 'node',
      args: ['run-cli-missing-dependencies.mjs'],
      onTestFinished,
      unsetEnv: ['CI'],
      options: { nodeOptions: { cwd: fixturesDir, env: { NO_COLOR: '1' } } },
    });
    await cli.waitForStdout('Install it now?');
    expect(cli.stdout).toContain('@rstest/coverage-istanbul');
    cli.exec.process!.stdin!.write('n\r');
    await expectExecFailed();
    expect(cli.log).not.toContain('Installing ');
  });

  it('accepts a loaded disk config without resolving extends twice', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'node',
      args: ['run-loaded-config.mjs'],
      onTestFinished,
      options: { nodeOptions: { cwd: fixturesDir } },
    });

    const execution = await cli.exec;
    const result = parsePayload(cli.stdout);

    expect(execution.exitCode).toBe(0);
    expect(result).toEqual({
      status: 'passed',
      tests: 1,
      extendsCalls: 1,
    });
  });

  it('lists tests with project metadata and honors explicit shard', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'node',
      args: ['run-list.mjs'],
      onTestFinished,
      options: { nodeOptions: { cwd: fixturesDir } },
    });

    const execution = await cli.exec;
    const result = parsePayload(cli.stdout);

    expect(execution.exitCode).toBe(0);
    const outputWithoutShardBanners = cli.stdout
      .split('\n')
      .filter((line) => !line.startsWith('Running shard '))
      .filter(Boolean)
      .join('\n');
    expect(outputWithoutShardBanners).toBe(
      `__RSTEST_API_RESULT__${JSON.stringify(result)}__END__`,
    );
    expect(result.context).toEqual({
      rootPathMatches: true,
      projects: [
        { name: 'alpha', rootPath: 'alpha', configFileDependencies: [] },
        { name: 'beta', rootPath: 'beta', configFileDependencies: [] },
      ],
    });
    expect(result.files).toEqual([
      { testPath: 'alpha.test.ts', project: 'alpha', type: 'file' },
    ]);
    expect(result.filtered).toEqual(['alpha.test.ts']);
    expect(result.teardownError).toEqual({
      isListTestsError: false,
      message: 'Failed to list tests.',
    });
    expect(result.collectionError).toMatchObject({
      isListTestsError: true,
      name: 'ListTestsError',
      message: 'Failed to list tests.',
      files: [
        {
          testPath: 'collection-error.test.ts',
          project: 'rstest',
          errors: [{ message: 'collection failed from helper' }],
        },
      ],
      unhandledErrors: [],
    });
    expect(result.collectionError.files[0].errors[0].stack).toContain(
      'error-source.ts:1',
    );
    expect(
      result.collectionError.files[0].errors[0].stack.split('\n')[1],
    ).toContain(`${join('fixtures-collection-error', 'error-source.ts')}:1:7)`);
    const [member] = result.collectionError.files[0].errors[0].errors;
    expect(member.message).toBe('invalid test declaration');
    expect(member.stack.split('\n')[1]).toContain(
      `${join('fixtures-collection-error', 'error-source.ts')}:2:4)`,
    );
    expect(result.skippedDeclarations).toEqual([
      {
        testPath: 'only-skipped.test.ts',
        name: 'skipped case',
        fullName: 'skipped case',
        parentNames: [],
        project: 'rstest',
        runMode: 'skip',
        type: 'case',
      },
      {
        testPath: 'todo.test.ts',
        name: 'todo case',
        fullName: 'todo case',
        parentNames: [],
        project: 'rstest',
        runMode: 'todo',
        type: 'case',
      },
    ]);
    // Pin the depth-first declaration order consumed by structured clients.
    expect(result.listed).toEqual([
      {
        testPath: 'beta.test.ts',
        name: 'shared suite',
        fullName: 'shared suite',
        parentNames: [],
        project: 'beta',
        location: { line: 4, column: 9 },
        type: 'suite',
      },
      {
        testPath: 'beta.test.ts',
        name: 'shared case',
        fullName: 'shared suite > shared case',
        parentNames: ['shared suite'],
        project: 'beta',
        location: { line: 5, column: 5 },
        type: 'case',
      },
    ]);
  });

  it('applies custom reporter and coverage overrides in run() and mergeReports()', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'node',
      args: ['run-merge.mjs'],
      onTestFinished,
      options: { nodeOptions: { cwd: fixturesDir } },
    });

    const execution = await cli.exec;
    const result = parsePayload(cli.stdout);

    expect(execution.exitCode).toBe(0);
    expect(result).toEqual({
      runStatus: 'passed',
      baseEvents: ['passed'],
      runOverrideEvents: ['passed'],
      mergeOverrideEvents: [
        { status: 'passed', hasCoverage: false },
        { status: 'passed', hasCoverage: true },
      ],
      mergeNoCovHasCoverage: false,
      mergeOverrideCovHasCoverage: true,
      mergeBaseHasCoverage: true,
      baseCovAfterDisabled: false,
      overrideCovExists: true,
      baseCovAfterOverride: false,
      baseCovAfterBase: true,
    });
  });

  it('writes performance traces without printing or blocking', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'node',
      args: ['run-trace.mjs'],
      onTestFinished,
      options: { nodeOptions: { cwd: fixturesDir } },
    });

    const execution = await cli.exec;
    const result = parsePayload(cli.stdout);

    expect(execution.exitCode).toBe(0);
    expect(result.statuses).toEqual(['passed', 'passed']);
    const expectTrace = (trace: Record<string, any>, dir: string) => {
      expect(trace).toEqual({
        traceDir: joinPosix(result.root, dir),
        summaryDir: joinPosix(result.root, dir),
        traceName: expect.stringMatching(/^trace-.+\.json$/),
        summaryName: expect.any(String),
        traceEvents: expect.any(Number),
        summaryLength: expect.any(Number),
      });
      expect(trace.traceEvents).toBeGreaterThan(0);
      expect(trace.summaryLength).toBeGreaterThan(0);
      expect(trace.summaryName).toBe(
        trace.traceName.replace(/\.json$/, '.summary.md'),
      );
    };
    expectTrace(result.defaultTrace, '.rstest');
    expectTrace(result.initialWatchTrace, '.rstest');
    expectTrace(result.rerunWatchTrace, '.rstest');
    expect(result.rerunWatchTrace.traceName).not.toBe(
      result.initialWatchTrace.traceName,
    );

    expect(result.untracedHasTraceKey).toBe(false);
    expect(result.defaultFilesBefore).toHaveLength(2);
    expect(result.defaultFilesAfter).toEqual(result.defaultFilesBefore);

    expect(cli.stdout).not.toContain('Perfetto');
    expect(cli.stdout).not.toContain('Trace summary');
    expect(cli.stdout).not.toContain('Press Ctrl+C');
  });

  it('reports watch results per cycle and closes with teardown', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'node',
      args: ['run-watch.mjs'],
      onTestFinished,
      options: { nodeOptions: { cwd: fixturesDir } },
    });

    const execution = await cli.exec;
    const result = parsePayload(cli.stdout);

    expect(execution.exitCode).toBe(0);
    expect(result.cycles).toHaveLength(2);
    expect(result.cycles[0]).toEqual({
      status: 'passed',
      results: expect.arrayContaining(['first.test.ts', 'second.test.ts']),
      rerunTestPaths: expect.arrayContaining([
        'first.test.ts',
        'second.test.ts',
      ]),
      tests: 2,
    });
    expect(result.cycles[0].results).toHaveLength(2);
    expect(result.cycles[0].rerunTestPaths).toHaveLength(2);
    expect(result.cycles[1]).toEqual({
      status: 'passed',
      results: expect.arrayContaining(['first.test.ts', 'second.test.ts']),
      rerunTestPaths: ['first.test.ts'],
      tests: 2,
    });
    expect(result.cycles[1].results).toHaveLength(2);
    expect(result.emptyFilterFiles).toEqual([]);
    expect(result.zeroMatchCycles[0]).toEqual([]);
    expect(result.zeroMatchCycles.at(-1)).toEqual(['added.test.ts']);
    expect(result.emptyProjectCycles[0]).toEqual([]);
    expect(result.emptyProjectCycles.at(-1)).toEqual(['first.test.ts']);
    expect(result.updateOptions).toEqual({
      run: {
        false: { status: 'failed', createdSnapshot: false },
        undefined: { status: 'passed', createdSnapshot: true },
      },
      watch: {
        false: { status: 'failed', createdSnapshot: false },
        undefined: { status: 'passed', createdSnapshot: true },
      },
    });
    expect(result.teardownFailure).toEqual({
      run: { status: 'passed' },
      closeErrors: ['Global teardown failed.', 'Global teardown failed.'],
    });
    expect(result.selectorRejections).toEqual({
      related:
        'watch() does not support the `related` or `changed` options. Use run() for a one-shot related run.',
      changed:
        'watch() does not support the `related` or `changed` options. Use run() for a one-shot related run.',
    });
    expect(result.teardown).toEqual(['teardown']);
  });

  it('delivers executor rerun rejections as error results and recovers', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'node',
      args: ['run-watch-error.mjs'],
      onTestFinished,
      options: { nodeOptions: { cwd: fixturesDir } },
    });
    const execution = await cli.exec;
    const { cycles } = parsePayload(cli.stdout);
    expect(execution.exitCode).toBe(0);
    expect(cycles.map((cycle: { status: string }) => cycle.status)).toEqual([
      'passed',
      'error',
      'passed',
    ]);
    expect(cycles[1].errors).toHaveLength(1);
    expect(cycles[1].errors[0].stack).toContain('getRsbuildStats');
  });

  it('reports a fatal compilation error in run and rejects watch after it', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'node',
      args: ['run-compile-failed.mjs'],
      onTestFinished,
      options: { nodeOptions: { cwd: fixturesDir } },
    });

    const execution = await cli.exec;
    const result = parsePayload(cli.stdout);
    expect(execution.exitCode).toBe(0);
    expect(result.status).toBe('error');
    expect(result.errors).toEqual([
      expect.stringContaining('compile exploded'),
    ]);
    expect(result.cycles).toEqual([
      {
        status: 'error',
        errors: [expect.stringContaining('compile exploded')],
      },
    ]);
    expect(result.watchRejection).toEqual(
      expect.stringContaining('compile exploded'),
    );
  });

  it('rejects mixed watch when the browser cannot boot and closes the node server', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'node',
      args: [
        'run-mixed-watch-startup-error.mjs',
        String(BROWSER_PORTS['programmatic-runner']),
      ],
      onTestFinished,
      options: { nodeOptions: { cwd: fixturesDir } },
    });
    const execution = await cli.exec;
    const result = parsePayload(cli.stdout);
    expect(execution.exitCode).toBe(0);
    expect(result.rejection).toContain('missing-browser');
    expect(result.nodeServerClosed).toBe(true);
  });

  it('watches browser tests and rejects a first-cycle globalSetup failure', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'node',
      args: ['run-browser.mjs', String(BROWSER_PORTS['programmatic-runner'])],
      onTestFinished,
      options: { nodeOptions: { cwd: fixturesDir } },
    });

    const execution = await cli.exec;
    const result = parsePayload(cli.stdout);

    expect(execution.exitCode).toBe(0);
    expect(result).toMatchObject({
      status: 'passed',
      tests: 1,
      file: 'browser.test.ts',
      errors: [],
      launchFailure: {
        status: 'error',
        results: [],
        testResults: [],
        summary: { files: { total: 0 } },
        unhandledErrors: [
          { message: expect.stringContaining('nonexistent-browser-binary') },
        ],
      },
      buildFailure: {
        status: 'error',
        errors: [
          expect.stringContaining('Browser compilation failed intentionally'),
        ],
      },
      buildFailureRejection: expect.stringContaining(
        'Browser compilation failed intentionally',
      ),
      cycles: [
        { status: 'passed', tests: 1, errors: [] },
        { status: 'passed', tests: 1, errors: [] },
      ],
    });
    expect(result.setupCycles).toEqual([
      {
        status: 'error',
        errors: [expect.stringContaining('Browser setup failed intentionally')],
      },
    ]);
    expect(result.setupRejection).toEqual({
      message: expect.stringContaining('Browser setup failed intentionally'),
    });
    expect(result.emptyProjectCycles[0]).toEqual({
      status: 'passed',
      rerunTestPaths: [],
      errors: [],
    });
    expect(result.startupCompiledAtResult).toBe(true);
    expect(result.emptyProjectCycles.at(-1)).toEqual({
      status: 'passed',
      rerunTestPaths: ['added.test.ts'],
      errors: [],
    });
    expect(result.listenerRegistrations).toEqual([]);
    expect(cli.stdout).toContain('Waiting for file changes...');
    expect(cli.stdout).not.toContain('press h');
  });

  it.for(['firefox', 'chromium'] as const)(
    'filters configured instances via RunOptions.browser.instances to %s like the CLI flag',
    async (filter, { onTestFinished, skip }) => {
      if (filter === 'firefox' && !shouldRunFirefoxBrowserTests) {
        skip();
      }
      const { cli } = await runRstestCli({
        command: 'node',
        args: ['run-browsers-filter.mjs', String(BROWSERS_FILTER_PORT), filter],
        onTestFinished,
        options: { nodeOptions: { cwd: fixturesDir } },
      });

      const execution = await cli.exec;
      const result = parsePayload(cli.stdout);

      expect(execution.exitCode).toBe(0);
      // A single filtered browser executes exactly one copy of the file with
      // that browser's entry viewport: firefox passes the 900-wide assertion,
      // chromium fails it.
      expect(result).toEqual({
        filter,
        status: filter === 'firefox' ? 'passed' : 'failed',
        tests:
          filter === 'firefox'
            ? { total: 1, passed: 1, failed: 0, skipped: 0, todo: 0, flaky: 0 }
            : { total: 1, passed: 0, failed: 1, skipped: 0, todo: 0, flaky: 0 },
        files:
          filter === 'firefox'
            ? { total: 1, failed: 0 }
            : { total: 1, failed: 1 },
        testMessages:
          filter === 'firefox' ? [] : [expect.stringContaining('800')],
        fileResults: [
          {
            // Filtering a multi-browser project keeps its `<project> (<browser>)`
            // name so programmatic runs match unfiltered runs and `listTests`.
            project: `rstest (${filter})`,
            status: filter === 'firefox' ? 'passed' : 'failed',
            message: filter === 'firefox' ? '' : expect.stringContaining('800'),
          },
        ],
      });
    },
  );

  it.runIf(shouldRunFirefoxBrowserTests)(
    'runs every configured browser when RunOptions carries no browser filter',
    async ({ onTestFinished }) => {
      const { cli } = await runRstestCli({
        command: 'node',
        args: ['run-browsers-filter.mjs', String(BROWSERS_FILTER_PORT), 'none'],
        onTestFinished,
        options: { nodeOptions: { cwd: fixturesDir } },
      });

      const execution = await cli.exec;
      const result = parsePayload(cli.stdout);

      expect(execution.exitCode).toBe(0);
      // Unfiltered runs every configured browser: one file per browser, results
      // attributed per browser (chromium's 800-wide entry cannot pass the
      // 900-wide assertion, firefox's 900-wide entry does).
      expect(result.status).toBe('failed');
      expect(result.tests).toEqual({
        total: 2,
        passed: 1,
        failed: 1,
        skipped: 0,
        todo: 0,
        flaky: 0,
      });
      expect(result.files).toEqual({ total: 2, failed: 1 });
      expect(result.fileResults).toEqual(
        expect.arrayContaining([
          {
            project: 'rstest (chromium)',
            status: 'failed',
            message: expect.stringContaining('800'),
          },
          {
            project: 'rstest (firefox)',
            status: 'passed',
            message: '',
          },
        ]),
      );
      expect(result.fileResults).toHaveLength(2);
    },
  );

  it('supports programmatic warm watch controls in Node mode (idle boot, autoRun, scoped rerun, cancel, dynamic coverage, custom reporter)', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'node',
      args: ['run-watch-controls-node.mjs'],
      onTestFinished,
      options: { nodeOptions: { cwd: fixturesDir } },
    });

    const execution = await cli.exec;
    const result = parsePayload(cli.stdout);

    expect(execution.exitCode).toBe(0);
    expect(result.oneShotStatus).toBe('passed');
    expect(result.runReporterEvents).toEqual([
      'start:1',
      'fileStart:beta.test.ts',
      'caseStart:beta one',
      'caseResult:beta one:passed',
      'fileResult:beta.test.ts:passed',
      'end:passed',
    ]);
    expect(result.bootState).toEqual({
      autoRun: false,
      coverageEnabled: false,
      onResultCount: 0,
      reporterEvents: [],
    });
    expect(result.afterPausedEditCount).toBe(0);
    expect(result.targetedSummary).toEqual({
      status: 'passed',
      rerunTestPaths: ['alpha.test.ts'],
      executedCases: ['alpha one edited'],
      hasCoverage: false,
    });
    expect(result.snapCreatedStatus).toBe('passed');
    expect(result.autoRunAfterEnable).toBe(true);
    expect(result.countAfterAutoRunEnableWithoutEdit).toBe(
      result.countBeforeAutoRunEnable,
    );
    expect(result.betaAutoCycle).toEqual({
      status: 'passed',
      rerunTestPaths: ['beta.test.ts'],
      hasCoverage: false,
    });
    expect(result.snapMismatchAutoCycle).toEqual({
      status: 'failed',
      rerunTestPaths: ['snap.test.ts'],
      hasCoverage: false,
    });
    expect(result.cancelledFlag).toBe(true);
    expect(result.cancelledStatus).toBe('failed');
    expect(result.cancelledRerunPaths).toEqual(['slow.test.ts']);
    expect(result.cancelElapsedMs).toBeLessThan(15_000);
    expect(result.afterCancelStatus).toBe('failed');
    expect(result.afterCancelBetaStatus).toBe('passed');
    expect(result.afterCancelRerunPaths).toEqual(['beta.test.ts']);
    expect(result.afterPausedDeleteStatus).toBe('passed');
    expect(result.afterPausedDeleteHasSnap).toBe(false);
    expect(result.globalSetupTeardownRanOnMidSetupClose).toBe(true);
    expect(result.reporterPairsBalanced).toBe(true);
    expect(result.coverageEnabledAfterOn).toBe(true);
    expect(result.v8OnFiles).toContain('math.ts');
    expect(result.coverageEnabledAfterOff).toBe(false);
    expect(result.v8OffHasCoverage).toBe(false);
    expect(result.oneShotCovFiles).toContain('math.ts');
    expect(result.coverageEnabledAfterOneShot).toBe(false);
    expect(result.afterOneShotHasCoverage).toBe(false);
    expect(result.istanbulDynamicError).toContain(
      "Cannot enable 'istanbul' coverage dynamically",
    );
    expect(result.emptyIdleBootCounts).toEqual({ starts: 0, results: 0 });
    expect(result.emptyIdleRerunStatus).toBe('passed');
    expect(result.emptyIdleRerunPaths).toEqual([]);
    expect(result.istanbulToggle).toEqual({
      initialEnabled: true,
      firstFiles: ['math.ts'],
      offHasCoverage: false,
      reenabledFiles: ['other.ts'],
      reusedAfterOffHits: {
        'extra.ts': { s: { 0: 1, 1: 1 }, f: { 0: 1 } },
        'math.ts': { s: { 0: 1, 1: 2 }, f: { 0: 2 } },
      },
      excludeSetError: expect.stringContaining(
        "Cannot change 'coverage.exclude'",
      ),
      excludeRerunError: expect.stringContaining(
        "Cannot change 'coverage.exclude'",
      ),
    });
    expect(result.virtualSetupCoverage.files).toContain('math.ts');
    expect(result.virtualSetupCoverage.hasVirtualSetup).toBe(false);
  });

  it('supports programmatic warm watch controls in Browser Mode (lazy boot, autoRun, scoped rerun, cancel, dynamic V8 coverage, custom reporter)', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'node',
      args: [
        'run-watch-controls-browser.mjs',
        String(BROWSER_PORTS['programmatic-runner']),
      ],
      onTestFinished,
      options: { nodeOptions: { cwd: fixturesDir } },
    });

    const execution = await cli.exec;
    const result = parsePayload(cli.stdout);

    expect(execution.exitCode).toBe(0);
    expect(result.launchedBeforeRerun).toBe(false);
    expect(result.launchedOnFirstRerun).toBe(true);
    expect(result.lazyRerunStatus).toBe('error');
    expect(result.bootState).toEqual({
      autoRun: false,
      coverageEnabled: false,
      onResultCount: 0,
      streamedCount: 0,
    });
    expect(result.afterPausedEditCount).toBe(0);
    expect(result.targetedSummary).toEqual({
      status: 'passed',
      rerunTestPaths: ['dom-a.test.ts'],
      passedCases: ['case a1 edited'],
      hasCoverage: false,
    });
    expect(result.browserTraceHasCaseEvent).toBe(true);
    expect(result.streamedEventsSample).toEqual([
      'start:1',
      'fileStart:dom-a.test.ts',
      'case:case a1 edited:passed',
      'case:case a2:skipped',
    ]);
    expect(result.countAfterAutoRunEnableWithoutEdit).toBe(
      result.countBeforeAutoRunEnable,
    );
    expect(result.domBAutoCycle).toEqual({
      status: 'passed',
      rerunTestPaths: ['dom-b.test.ts'],
      hasCoverage: false,
    });
    expect(result.manualSlowSummary).toEqual({
      status: 'passed',
      cancelled: false,
      rerunTestPaths: ['manual-slow.test.ts'],
      passedCases: ['manual slow case'],
    });
    expect(result.queuedAutoAfterManual).toEqual({
      status: 'passed',
      rerunTestPaths: ['dom-b.test.ts'],
      hasCoverage: false,
    });
    expect(result.cancelledFlag).toBe(true);
    expect(result.cancelledStatus).toBe('passed');
    expect(result.cancelledRerunPaths).toEqual(['slow-browser.test.ts']);
    expect(result.cancelElapsedMs).toBeLessThan(15_000);
    expect(result.afterCancelStatus).toBe('passed');
    expect(result.afterCancelPaths).toEqual(['dom-b.test.ts']);
    expect(result.reporterPairsBalanced).toBe(true);
    expect(result.coverageEnabledOn).toBe(true);
    expect(result.v8OnFiles).toContain('domHelper.ts');
    expect(result.coverageEnabledOff).toBe(false);
    expect(result.v8OffHasCoverage).toBe(false);
    expect(result.istanbulToV8).toEqual({
      istanbulFiles: expect.arrayContaining(['domHelper.ts']),
      abortedCancelled: true,
      abortedHasCoverage: false,
      domAHasRawCoverageAfterAbort: false,
      v8Files: ['domHelper.ts'],
      v8FnHits: { 0: 1 },
    });
    expect(result.pausedInitSync).toEqual({
      totalCycles: 2,
      afterEditCycle: {
        status: 'passed',
        rerunTestPaths: ['dom-b.test.ts'],
      },
    });
  });

  it.runIf(shouldRunHeadedBrowserTests)(
    'unmounts cancelled headed runner iframes immediately so timers stop before follow-up reruns',
    async ({ onTestFinished }) => {
      const { cli } = await runRstestCli({
        command: 'node',
        args: [
          'run-watch-controls-browser-headed.mjs',
          String(BROWSER_PORTS['programmatic-runner']),
        ],
        onTestFinished,
        options: { nodeOptions: { cwd: fixturesDir } },
      });

      const execution = await cli.exec;
      const result = parsePayload(cli.stdout);

      expect(execution.exitCode).toBe(0);
      expect(result.cancelled).toBe(true);
      expect(result.pingsBeforeCancel).toBeGreaterThan(0);
      expect(result.extraPingsAfterCancel).toBe(0);
      expect(result.fastStatus).toBe('passed');
      expect(result.fastRerunPaths).toEqual(['fast.test.ts']);
    },
  );

  it('runs unified and project-scoped reruns on mixed Node + Browser warm watch sessions', async ({
    onTestFinished,
  }) => {
    const { cli } = await runRstestCli({
      command: 'node',
      args: [
        'run-watch-controls-mixed.mjs',
        String(BROWSER_PORTS['programmatic-runner']),
      ],
      onTestFinished,
      options: { nodeOptions: { cwd: fixturesDir } },
    });

    const execution = await cli.exec;
    const result = parsePayload(cli.stdout);

    expect(execution.exitCode).toBe(0);
    expect(result.fullStatus).toBe('passed');
    expect(result.fullProjects).toEqual(['node-unit', 'web-browser']);
    expect(result.fullRerunPaths).toEqual(['node.test.ts', 'web.test.ts']);
    expect(result.afterFullCounts).toEqual({
      runStartCount: 1,
      runEndCount: 1,
      onResultCount: 1,
    });
    expect(result.nodeOnlyPaths).toEqual(['node.test.ts']);
    expect(result.browserOnlyPaths).toEqual(['web.test.ts']);
    expect(result.unknownProjectError).toContain(
      'No matching projects found in watch session',
    );
    expect(result.nodeOnlyV8Files).toContain('helper.ts');
    expect(result.sessionV8FirefoxError).toContain(
      "Coverage provider 'v8' in browser mode requires Chromium",
    );
    expect(result.reporterPairsBalanced).toBe(true);
  });
});
