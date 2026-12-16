import { describe, expect, it } from '@rstest/core';
import { BROWSER_PORTS } from './fixtures/ports';
import { killCliProcessTree, runBrowserCli, runBrowserWatchCli } from './utils';

// `includeSource` files carry their tests in an `if (import.meta.rstest)`
// block. The browser project discovers those source files as test entries and
// defines `import.meta.rstest` in the client build, matching the node
// behavior.
describe.sequential('browser mode - in-source testing', () => {
  it('discovers and runs import.meta.rstest blocks in the browser project', async () => {
    // Verbose reporter prints test-case names, so the assertion proves the
    // in-source case actually executed (not just that the file was listed).
    const { cli, expectExecSuccess } = await runBrowserCli(
      'browser-in-source',
      { args: ['--reporter=verbose'] },
    );

    await expectExecSuccess();

    expect(cli.stdout).toContain('src/sayHi.ts');
    expect(cli.stdout).toContain('runs the in-source test in the browser');
    // Five files: the in-source src/sayHi.ts entry and four regular tests.
    // src/math.ts has no import.meta.rstest block, so it must not become a
    // test entry (node filters those out of includeSource discovery).
    expect(cli.stdout).toMatch(/Test Files.*5 passed/);
    expect(cli.stdout).toMatch(/Tests.*5 passed/);
    expect(
      cli.stdout.match(/runs the in-source test in the browser/g),
    ).toHaveLength(1);
  });

  it('lists an in-source test after a regular test imports it', async () => {
    const { cli, expectExecSuccess } = await runBrowserCli(
      'browser-in-source',
      { command: 'list' },
    );

    await expectExecSuccess();
    expect(cli.stdout).toContain(
      'src/sayHi.ts > runs the in-source test in the browser',
    );
  });

  it('runs an in-source test under isolate: false after a regular test imports it', async () => {
    const { cli, expectExecSuccess } = await runBrowserCli(
      'browser-in-source',
      {
        args: [
          '--isolate=false',
          '--pool.maxWorkers=1',
          '--reporter=verbose',
          'tests/static.test.ts',
          'src/sayHi.ts',
        ],
      },
    );

    await expectExecSuccess();
    expect(cli.stdout).toContain('runs the in-source test in the browser');
    expect(cli.stdout).toMatch(/Test Files.*2 passed/);
    expect(cli.stdout).toMatch(/Tests.*2 passed/);
  });

  it('does not expose import.meta.rstest to imported modules', async () => {
    for (const testPath of ['tests/static.test.ts', 'tests/dynamic.test.ts']) {
      const { cli, expectExecSuccess } = await runBrowserCli(
        'browser-in-source',
        {
          args: [testPath, '--reporter=verbose'],
        },
      );

      await expectExecSuccess();

      expect(cli.stdout).toMatch(/Test Files.*1 passed/);
      expect(cli.stdout).toMatch(/Tests.*1 passed/);
      expect(cli.stdout).not.toContain(
        'runs the in-source test in the browser',
      );
    }
  });

  it('runs in-source tests on the initial watch pass', async () => {
    // Watch mode builds the manifest from `import.meta.webpackContext` globs
    // instead of the one-shot explicit import map, so this exercises the
    // includeSource context + probed-key union in the watch manifest.
    const { cli } = await runBrowserWatchCli('browser-in-source', {
      args: [`--browser.port=${BROWSER_PORTS['browser-in-source-watch']}`],
    });

    try {
      await cli.waitForStdout('Duration');
      expect(cli.stdout).toContain('src/sayHi.ts');
      expect(cli.stdout).toMatch(/Test Files.*5 passed/);
      expect(cli.stdout).toMatch(/Tests.*5 passed/);
    } finally {
      await killCliProcessTree(cli);
    }
  });
});
