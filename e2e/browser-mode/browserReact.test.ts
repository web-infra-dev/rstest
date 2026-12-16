import { describe, expect, it } from '@rstest/core';
import { runBrowserCli } from './utils';

describe('browser mode - @rstest/browser-react', () => {
  it('should work with render, renderHook, cleanup, and @testing-library/dom', async () => {
    const { expectExecSuccess, cli } = await runBrowserCli('browser-react');
    await expectExecSuccess();

    // Verify all test files ran
    expect(cli.stdout).toContain('render.test.tsx');
    expect(cli.stdout).toContain('renderHook.test.tsx');
    expect(cli.stdout).toContain('cleanup.test.tsx');
    expect(cli.stdout).toContain('testingLibraryDom.test.tsx');
    expect(cli.stdout).toContain('setupImport.test.tsx');

    // Verify tests passed
    expect(cli.stdout).toMatch(/Tests.*passed/);
  });

  it('preserves @rstest/browser-react auto-cleanup across reused files under isolate: false', async () => {
    const { expectExecSuccess, cli } = await runBrowserCli('browser-react', {
      args: [
        '--isolate=false',
        '--pool.maxWorkers=1',
        'tests/render.test.tsx',
        'tests/secondAutoCleanup.test.tsx',
      ],
    });
    await expectExecSuccess();

    expect(cli.stdout).toContain('render.test.tsx');
    expect(cli.stdout).toContain('secondAutoCleanup.test.tsx');
    expect(cli.stdout).toMatch(/Test Files.*2 passed/);
  });
});
