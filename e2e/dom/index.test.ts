import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@rstest/core';
import { prepareFixtures, runRstestCli } from '../scripts';
import { runCli } from './utils';

const appFilters = 'test/App';
const jestDomFilters = 'test/jestDom';

const externalConfigArgs = ['--config', 'rstest.externals.config.mts'];

it.for(['vmForks', 'vmThreads'] as const)(
  'supports jsdom abort signals in Node fetch under %s',
  async (pool) => {
    const { expectExecSuccess } = await runCli('test/abortSignal', 'jsdom', {
      args: ['--pool', pool, '--pool.maxWorkers', '1'],
    });
    await expectExecSuccess();
  },
);

it.for(['vmForks', 'vmThreads'] as const)(
  'supports happy-dom abort signals in Request and fetch under %s',
  async (pool) => {
    const { cli, expectExecSuccess } = await runCli(
      'test/abortSignal',
      'happy-dom',
      {
        args: [
          '--pool',
          pool,
          '--pool.maxWorkers',
          '1',
          '--testNamePattern',
          'Request and fetch cancellation',
        ],
      },
    );
    await expectExecSuccess();
    expect(cli.stdout).toContain('2 passed');
  },
);

it.for(['forks', 'threads', 'vmForks', 'vmThreads'] as const)(
  'keeps Headers instances passed to happy-dom Request and Response under %s',
  async (pool) => {
    const { expectExecSuccess } = await runCli(
      'test/fetchHeaders',
      'happy-dom',
      {
        args: ['--pool', pool, '--pool.maxWorkers', '1'],
      },
    );
    await expectExecSuccess();
  },
);

it.for(['vmForks', 'vmThreads'] as const)(
  'closes the previous happy-dom window before reusing %s',
  async (pool, { onTestFinished }) => {
    const { expectExecSuccess, expectLog } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        'test/timers',
        'test/vmTimerCleanup',
        '--testEnvironment',
        'happy-dom',
        '--pool',
        pool,
        '--pool.maxWorkers',
        '1',
      ],
      onTestFinished,
      options: {
        nodeOptions: {
          cwd: fileURLToPath(new URL('./fixtures', import.meta.url)),
          env: { RSTEST_CHECK_WINDOW_CLEANUP: '1' },
        },
      },
    });
    await expectExecSuccess();
    expectLog('PREVIOUS_WINDOW_CLOSED');
  },
);

it.for(['vmForks', 'vmThreads'] as const)(
  'cancels pending DOM immediate callbacks under %s',
  async (pool) => {
    for (const environment of ['jsdom', 'happy-dom']) {
      const { expectExecSuccess } = await runCli(
        'test/vmTimerCleanup',
        environment,
        {
          args: ['--pool', pool, '--pool.maxWorkers', '1'],
        },
      );
      await expectExecSuccess();
    }
  },
);

it.for(['forks', 'threads'] as const)(
  'keeps shared DOM timer fixtures valid without isolation under %s',
  async (pool) => {
    for (const environment of ['jsdom', 'happy-dom']) {
      const { expectExecSuccess } = await runCli(
        ['test/timers', 'test/storage'],
        environment,
        {
          args: [
            '--pool',
            pool,
            '--isolate',
            'false',
            '--pool.maxWorkers',
            '1',
          ],
        },
      );
      await expectExecSuccess();
    }
  },
);

it.for(['forks', 'threads', 'vmForks', 'vmThreads'] as const)(
  'formats React DOM assertions under %s',
  async (pool) => {
    for (const environment of ['jsdom', 'happy-dom']) {
      const { cli, expectExecSuccess } = await runCli(
        [appFilters, jestDomFilters],
        environment,
        {
          args: [
            '--pool',
            pool,
            '--pool.maxWorkers',
            '1',
            '--testNamePattern',
            'formats caught DOM assertions|uses jest-dom|matches DOM nodes across VM realms',
          ],
        },
      );
      await expectExecSuccess();
      expect(cli.stdout + cli.stderr).not.toContain('Accessing element.ref');
      expect(cli.stdout + cli.stderr).not.toContain('`key` is not a prop');
    }
  },
);

it.for(['forks', 'threads', 'vmForks', 'vmThreads'] as const)(
  'loads default and forced DOM prebundles without fallback under %s',
  async (pool, { onTestFinished }) => {
    // DEBUG writes runtime chunks to disk, so sibling test files cannot share cwd.
    const cwd = fileURLToPath(
      new URL(`./fixtures/fixtures-test-prebundle-${pool}`, import.meta.url),
    );
    const { fs } = await prepareFixtures({
      fixturesPath: fileURLToPath(
        new URL('./fixtures/prebundle', import.meta.url),
      ),
      fixturesTargetPath: cwd,
    });
    const clis: Awaited<ReturnType<typeof runRstestCli>>['cli'][] = [];
    onTestFinished(async () => {
      await Promise.all(clis.map((cli) => cli.killProcessTree()));
      fs.delete(cwd);
    });
    const run = async (config?: string) => {
      const result = await runRstestCli({
        command: 'rstest',
        args: ['run', '--pool', pool, ...(config ? ['--config', config] : [])],
        onTestFinished,
        options: {
          nodeOptions: {
            cwd,
            env: { DEBUG: 'rstest' },
          },
        },
      });
      clis.push(result.cli);
      return result;
    };

    const defaultConfig = await run();
    await defaultConfig.expectExecSuccess();
    for (const environment of ['jsdom', 'happy-dom']) {
      expect(defaultConfig.cli.stdout).toContain(
        `loaded bundled test environment ${environment}`,
      );
    }
    expect(defaultConfig.cli.stdout + defaultConfig.cli.stderr).not.toContain(
      'falling back to its native entry',
    );

    const native = await run('rstest.native.config.mts');
    await native.expectExecSuccess();
    expect(native.cli.stdout + native.cli.stderr).not.toContain(
      'bundled test environment',
    );

    const forcedPrebundle = await run('rstest.prebundle.config.mts');
    await forcedPrebundle.expectExecSuccess();
    for (const environment of ['jsdom', 'happy-dom']) {
      expect(forcedPrebundle.cli.stdout).toContain(
        `loaded bundled test environment ${environment}`,
      );
    }
    expect(
      forcedPrebundle.cli.stdout + forcedPrebundle.cli.stderr,
    ).not.toContain('falling back to its native entry');
  },
);

describe('jsdom', () => {
  it('should keep automatic JSX runtime with an environment comment', async () => {
    const { cli, expectExecSuccess } = await runCli(
      [
        'test/environmentComment',
        'test/environmentCommentNode',
        'test/vitestEnvironmentReact',
      ],
      undefined,
      {
        args: ['--config', 'rstest.environmentComment.config.mts'],
      },
    );
    // Assert per file before the exit code, so a broken fixture fails the
    // expect that names its behavior.
    await cli.exec;
    await cli.waitForStreamsEnd();
    expect(
      cli.stdout,
      'file-level @rstest-environment jsdom with options applies',
    ).toMatch(/✓ test\/environmentComment\.test\.ts/);
    expect(
      cli.stdout,
      'files without an environment comment stay in node',
    ).toMatch(/✓ test\/environmentCommentNode\.test\.ts/);
    expect(
      cli.stdout,
      '@vitest-environment jsdom keeps automatic JSX runtime',
    ).toMatch(/✓ test\/vitestEnvironmentReact\.test\.tsx/);
    await expectExecSuccess();
  });

  it.for(['vmForks', 'vmThreads'] as const)(
    'reuses one %s worker across file environments',
    async (pool) => {
      const { cli, expectExecSuccess } = await runCli(
        [
          'test/environmentComment.test.ts',
          'test/environmentCommentNode.test.ts',
          'test/alternateEnvironmentComment.test.ts',
        ],
        undefined,
        {
          args: [
            '--config',
            'rstest.environmentComment.config.mts',
            '--pool',
            pool,
            '--pool.maxWorkers',
            '1',
          ],
        },
      );

      await expectExecSuccess();
      const workers = [
        ...cli.stdout.matchAll(/environment-comment-worker: (\d+:\d+)/g),
      ].map((match) => match[1]);
      expect(workers).toHaveLength(3);
      expect(new Set(workers).size).toBe(1);
    },
  );

  it('should list tests correctly with an environment comment', async () => {
    const { expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: [
        'list',
        '--config',
        'rstest.environmentComment.config.mts',
        'test/environmentCommentNode',
        'test/vitestEnvironmentReact',
      ],
      options: {
        nodeOptions: {
          cwd: fileURLToPath(new URL('./fixtures', import.meta.url)),
        },
      },
    });
    await expectExecSuccess();
  });

  it('avoids colliding derived environment group names with explicit projects', async () => {
    const cwd = fileURLToPath(new URL('./fixtures', import.meta.url));
    const { cli, expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: [
        'run',
        '--config',
        'rstest.environmentCommentCollision.config.mts',
      ],
      options: {
        nodeOptions: { cwd },
      },
    });

    await expectExecSuccess();
    expect(cli.stdout).toMatch(
      /\[web\].*test\/environmentCommentNode\.test\.ts/,
    );
    expect(cli.stdout).toMatch(
      /\[web-environment-2\].*test\/environmentComment\.test\.ts/,
    );
    expect(cli.stdout).toMatch(/\[web-environment-1\].*test\/node\.test\.ts/);
    expect(cli.stdout).toMatch(
      /\[a\.b-environment-2\].*test\/alternateEnvironmentComment\.test\.ts/,
    );
    expect(cli.stdout).toMatch(/\[a_b-environment-1\].*test\/node\.test\.ts/);
    expect(cli.stdout).toContain('Test Files 5 passed');
    expect(cli.stdout).toContain('Tests 7 passed');

    const listed = await runRstestCli({
      command: 'rstest',
      args: [
        'list',
        '--json',
        '--config',
        'rstest.environmentCommentCollision.config.mts',
      ],
      options: {
        nodeOptions: { cwd },
      },
    });

    await listed.expectExecSuccess();
    const items = JSON.parse(listed.cli.stdout) as Array<{
      project: string;
      file: string;
    }>;
    expect(items).toHaveLength(7);
    expect(
      items
        .map((item) => `${item.project}:${item.file.split(/[/\\]/).pop()}`)
        .sort(),
    ).toEqual([
      'a.b-environment-2:alternateEnvironmentComment.test.ts',
      'a_b-environment-1:node.test.ts',
      'a_b-environment-1:node.test.ts',
      'web-environment-1:node.test.ts',
      'web-environment-1:node.test.ts',
      'web-environment-2:environmentComment.test.ts',
      'web:environmentCommentNode.test.ts',
    ]);
  });

  it('should run test correctly', async () => {
    const { cli, expectExecSuccess } = await runCli(
      [
        appFilters,
        'test/css',
        'test/handledError',
        'test/abortSignal',
        jestDomFilters,
        'test/storage',
        'test/objectUrl',
        'test/domScriptUrl',
        'test/timers',
      ],
      'jsdom',
    );
    // Assert per file before the exit code, so a broken fixture fails the
    // expect that names its behavior.
    await cli.exec;
    await cli.waitForStreamsEnd();
    expect(cli.stdout, 'React App renders under jsdom').toMatch(
      /✓ test\/App\.test\.tsx/,
    );
    expect(
      cli.stdout,
      'CSS modules and inline styles resolve under jsdom',
    ).toMatch(/✓ test\/css\.test\.tsx/);
    expect(
      cli.stdout,
      'window error event receives a handled click error in jsdom',
    ).toMatch(/✓ test\/handledError\.test\.tsx/);
    expect(
      cli.stdout,
      'Node AbortSignal accepted in jsdom event listeners',
    ).toMatch(/✓ test\/abortSignal\.test\.ts/);
    expect(cli.stdout, 'jest-dom matchers work under jsdom').toMatch(
      /✓ test\/jestDom\.test\.tsx/,
    );
    expect(cli.stdout, 'jsdom replaces Node web storage').toMatch(
      /✓ test\/storage\.test\.ts/,
    );
    expect(
      cli.stdout,
      'object URLs from jsdom Blob/File/iframe Blob/Node Blob',
    ).toMatch(/✓ test\/objectUrl\.test\.ts/);
    expect(
      cli.stdout,
      'object URLs available to scripts in the jsdom realm',
    ).toMatch(/✓ test\/domScriptUrl\.test\.ts/);
    expect(cli.stdout, 'pending jsdom timers do not block the run').toMatch(
      /✓ test\/timers\.test\.ts/,
    );
    await expectExecSuccess();
  });

  it('should run test correctly with custom externals', async () => {
    const { expectExecSuccess } = await runCli(appFilters, 'jsdom', {
      args: externalConfigArgs,
    });
    await expectExecSuccess();
  });

  it.each([undefined, 'jsdom'])(
    'keeps custom environment options with CLI environment %s',
    async (environment) => {
      const { expectExecSuccess } = await runCli(
        'test/envOptions',
        environment,
        {
          args: ['--config', 'rstest.envOptions.config.mts'],
        },
      );
      await expectExecSuccess();
    },
  );
});

it.for(['vmForks', 'vmThreads'] as const)(
  'encodes VM-local UTF-8 values under %s',
  async (pool) => {
    for (const environment of ['node', 'happy-dom']) {
      const { expectExecSuccess } = await runCli(
        'test/textEncoder',
        environment,
        {
          args: ['--pool', pool, '--pool.maxWorkers', '1'],
        },
      );
      await expectExecSuccess();
    }
  },
);

describe('happy-dom', () => {
  it('should run test correctly', async () => {
    const { cli, expectExecSuccess } = await runCli(
      [
        appFilters,
        'test/css',
        'test/handledError',
        'test/node',
        jestDomFilters,
        'test/storage',
        'test/textEncoder',
        'test/objectUrl',
        'test/timers',
      ],
      'happy-dom',
    );
    // Assert per file before the exit code, so a broken fixture fails the
    // expect that names its behavior.
    await cli.exec;
    await cli.waitForStreamsEnd();
    expect(cli.stdout, 'React App renders under happy-dom').toMatch(
      /✓ test\/App\.test\.tsx/,
    );
    expect(
      cli.stdout,
      'CSS modules and inline styles resolve under happy-dom',
    ).toMatch(/✓ test\/css\.test\.tsx/);
    expect(
      cli.stdout,
      'window error event receives a handled click error in happy-dom',
    ).toMatch(/✓ test\/handledError\.test\.tsx/);
    expect(cli.stdout, 'node built-ins load under happy-dom').toMatch(
      /✓ test\/node\.test\.ts/,
    );
    expect(cli.stdout, 'jest-dom matchers work under happy-dom').toMatch(
      /✓ test\/jestDom\.test\.tsx/,
    );
    expect(cli.stdout, 'happy-dom replaces Node web storage').toMatch(
      /✓ test\/storage\.test\.ts/,
    );
    expect(
      cli.stdout,
      'TextEncoder output equals Uint8Array under happy-dom',
    ).toMatch(/✓ test\/textEncoder\.test\.tsx/);
    expect(
      cli.stdout,
      'object URLs from happy-dom Blob/File/iframe Blob/Node Blob',
    ).toMatch(/✓ test\/objectUrl\.test\.ts/);
    expect(cli.stdout, 'pending happy-dom timers do not block the run').toMatch(
      /✓ test\/timers\.test\.ts/,
    );
    await expectExecSuccess();
  });

  it('should run Rsbuild tests under vmForks without process shims', async () => {
    const { expectExecSuccess } = await runCli('test/node', 'happy-dom', {
      args: ['--pool', 'vmForks', '--pool.memoryLimit', '256MB'],
    });
    await expectExecSuccess();
  });

  it('should run test correctly with custom externals', async () => {
    const { expectExecSuccess } = await runCli(appFilters, 'happy-dom', {
      args: externalConfigArgs,
    });
    await expectExecSuccess();
  });
});

describe('happy-dom 20 compatibility', () => {
  it('runs the object URL test with happy-dom 20', async () => {
    const cwd = fileURLToPath(
      new URL('./fixtures-happy-dom-20', import.meta.url),
    );
    const { cli, expectExecSuccess } = await runCli(
      ['objectUrl', 'version'],
      'happy-dom',
      { cwd },
    );

    await cli.exec;
    await cli.waitForStreamsEnd();
    expect(cli.stdout, 'the happy-dom 20 version fixture passes').toMatch(
      /✓ version\.test\.ts/,
    );
    expect(cli.stdout, 'object URLs work under happy-dom 20').toMatch(
      /✓ objectUrl\.test\.ts/,
    );
    await expectExecSuccess();
  });
});

describe('jsdom 30 compatibility', () => {
  // jsdom 30 requires Node 22.22+, so the Node 20 row of the e2e matrix
  // cannot run this fixture.
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  it.skipIf(nodeMajor < 22)(
    'keeps Node BroadcastChannel working with jsdom 30',
    async () => {
      const cwd = fileURLToPath(
        new URL('./fixtures-jsdom-30', import.meta.url),
      );
      const { cli, expectExecSuccess } = await runCli(
        ['broadcastChannel', 'version'],
        'jsdom',
        { cwd },
      );

      await cli.exec;
      await cli.waitForStreamsEnd();
      expect(cli.stdout, 'the jsdom 30 version fixture passes').toMatch(
        /✓ version\.test\.ts/,
      );
      expect(
        cli.stdout,
        'Node BroadcastChannel delivers messages under jsdom 30',
      ).toMatch(/✓ broadcastChannel\.test\.ts/);
      await expectExecSuccess();
    },
  );
});
