import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from '@rstest/core';
import { prepareFixtures } from '../scripts';
import {
  deleteFixtureTarget,
  killCliProcessTree,
  runBrowserCliWithCwd,
} from './utils';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe('browser mode - snapshot', () => {
  const fixturesTargetPath = `${__dirname}/fixtures-test-snapshot${process.env.RSTEST_OUTPUT_MODULE !== 'false' ? '-module' : ''}`;
  let fixtureDir = '';
  let snapshotDir = '';
  let fileSnapshotDir = '';
  let fixturesFs: Awaited<ReturnType<typeof prepareFixtures>>['fs'] | undefined;
  let cliToKill:
    Awaited<ReturnType<typeof runBrowserCliWithCwd>>['cli'] | undefined;

  const runSnapshot = async (args?: string[], env?: Record<string, string>) => {
    const result = await runBrowserCliWithCwd(fixtureDir, {
      args,
      env,
    });
    cliToKill = result.cli;
    return result;
  };

  beforeEach(async () => {
    const { fs: preparedFs } = await prepareFixtures({
      fixturesPath: `${__dirname}/fixtures/snapshot`,
      fixturesTargetPath,
    });
    fixturesFs = preparedFs;

    fixtureDir = fixturesTargetPath;
    snapshotDir = path.join(fixtureDir, 'tests', '__snapshots__');
    fileSnapshotDir = path.join(fixtureDir, '__file_snapshots__');
  });

  afterEach(async () => {
    // Kill the process tree (best-effort).
    // Snapshot runs should exit on their own, but failures/timeouts may leave
    // child processes (e.g. browser) running and locking files on Windows.
    const pid = cliToKill?.exec.process?.pid;
    const exitCode = cliToKill?.exec.process?.exitCode;
    if (pid && (exitCode === null || exitCode === undefined) && cliToKill) {
      await killCliProcessTree(cliToKill);
    }
    cliToKill = undefined;

    await deleteFixtureTarget(fixturesFs, fixturesTargetPath);

    fixturesFs = undefined;
  });

  it('lists snapshot tests without creating snapshot files', async () => {
    const { cli, expectExecSuccess } = await runBrowserCliWithCwd(fixtureDir, {
      command: 'list',
      args: ['tests/snapshot.test.ts'],
    });
    cliToKill = cli;
    await expectExecSuccess();
    expect(cli.stdout).toContain(
      'browser snapshot > should match object snapshot',
    );
    expect(fs.existsSync(snapshotDir)).toBe(false);
    expect(fs.existsSync(fileSnapshotDir)).toBe(false);
  });

  it('should create and match standard snapshots', async () => {
    const mergedFiles = [
      'tests/snapshot.test.ts',
      'tests/error.test.ts',
      'tests/file.test.ts',
      'tests/inline.test.ts',
    ];

    // Snapshot directories should not exist initially
    expect(fs.existsSync(snapshotDir)).toBe(false);
    expect(
      fs.existsSync(fileSnapshotDir),
      'file snapshot dir absent before first run',
    ).toBe(false);

    const { expectExecSuccess, cli } = await runSnapshot(mergedFiles);

    // Assert per file before the exit code, so a broken fixture fails the
    // expect that names its behavior.
    await cli.exec;
    await cli.waitForStreamsEnd();
    expect(cli.stdout, 'inline snapshots match in browser mode').toMatch(
      /✓ .*inline\.test\.ts/,
    );
    await expectExecSuccess();

    // Verify snapshot file was created
    const snapshotFile = path.join(snapshotDir, 'snapshot.test.ts.snap');
    expect(fs.existsSync(snapshotFile)).toBe(true);

    // Verify snapshot content
    const content = fs.readFileSync(snapshotFile, 'utf-8');
    expect(content).toContain('// Rstest Snapshot');
    expect(content).toContain(
      'browser snapshot > should match object snapshot',
    );
    expect(content).toContain(
      'browser snapshot > should match string snapshot',
    );
    expect(content).toContain(
      'browser snapshot > should match DOM element snapshot',
    );
    expect(content).toContain(
      'browser snapshot > should omit shadow root from snapshots by default',
    );
    expect(content).not.toContain('shadow content');
    expect(content).toContain('browser snapshot > should match array snapshot');
    expect(content).toContain(
      'browser snapshot > should match nested object snapshot',
    );

    // Count the number of snapshot entries
    const snapshotCount = (content.match(/exports\[/g) || []).length;
    expect(snapshotCount).toBe(6);

    // Verify stdout reports snapshots written
    expect(cli.stdout).toMatch(/Snapshots.*\d+.*written/);

    // Error snapshot written by toThrowErrorMatchingSnapshot
    const errorSnapshotFile = path.join(snapshotDir, 'error.test.ts.snap');
    expect(
      fs.existsSync(errorSnapshotFile),
      'error snapshot file is created',
    ).toBe(true);
    const errorContent = fs.readFileSync(errorSnapshotFile, 'utf-8');
    expect(
      errorContent,
      'error snapshot written with thrown message',
    ).toContain('Test error message');
    expect(errorContent, 'error snapshot keyed by test name').toContain(
      'should match error snapshot',
    );

    // File snapshot written by toMatchFileSnapshot
    expect(
      JSON.parse(
        fs.readFileSync(path.join(fileSnapshotDir, 'data.json'), 'utf-8'),
      ),
      'toMatchFileSnapshot writes data.json',
    ).toEqual({ key: 'value', count: 42 });

    // Second run: should match existing snapshots
    const { expectExecSuccess: matchExecSuccess, cli: matchCli } =
      await runSnapshot(mergedFiles);

    await matchCli.exec;
    await matchCli.waitForStreamsEnd();
    expect(matchCli.stdout, 'standard snapshots match on second run').toMatch(
      /✓ .*snapshot\.test\.ts/,
    );
    expect(matchCli.stdout, 'error snapshot matches on second run').toMatch(
      /✓ .*error\.test\.ts/,
    );
    expect(matchCli.stdout, 'file snapshot matches on second run').toMatch(
      /✓ .*file\.test\.ts/,
    );
    await matchExecSuccess();
    expect(matchCli.stdout).toMatch(/Tests.*passed/);

    // Should NOT report any new snapshots written
    expect(matchCli.stdout).not.toMatch(/Snapshots.*written/);
  });

  it('should fail on mismatched snapshots and update with --update', async () => {
    // First run: create initial snapshot
    const { expectExecSuccess: firstExecSuccess } = await runSnapshot([
      'tests/update.test.ts',
    ]);
    await firstExecSuccess();

    const snapshotFile = path.join(snapshotDir, 'update.test.ts.snap');
    let content = fs.readFileSync(snapshotFile, 'utf-8');
    expect(content).toContain('ORIGINAL_VALUE');

    // Modify the test file to change the value
    const updateTestPath = path.join(fixtureDir, 'tests', 'update.test.ts');
    const modifiedContent = `import { describe, expect, it } from '@rstest/core';

describe('browser snapshot update', () => {
  it('should match updatable snapshot', () => {
    const value = 'UPDATED_VALUE';
    expect(value).toMatchSnapshot();
  });
});
`;
    fs.writeFileSync(updateTestPath, modifiedContent);

    // Second run: should fail because snapshot doesn't match
    const { cli: failedCli } = await runSnapshot(['tests/update.test.ts']);

    await failedCli.exec;
    expect(failedCli.exec.exitCode).toBe(1);
    expect(failedCli.stdout).toMatch(/mismatched|failed/i);

    // Run with --update flag to update the snapshot
    const { expectExecSuccess, cli } = await runSnapshot([
      'tests/update.test.ts',
      '--update',
    ]);

    await expectExecSuccess();

    // Verify snapshot was updated
    content = fs.readFileSync(snapshotFile, 'utf-8');
    expect(content).toContain('UPDATED_VALUE');
    expect(content).not.toContain('ORIGINAL_VALUE');

    // Verify stdout reports snapshot updated
    expect(cli.stdout).toMatch(/Snapshots.*\d+.*updated/);
  });

  it('should report obsolete snapshots when test is removed', async () => {
    // First run: create snapshots for both tests
    const { expectExecSuccess: firstExecSuccess } = await runSnapshot();
    await firstExecSuccess();

    // Verify both snapshot files exist
    expect(fs.existsSync(path.join(snapshotDir, 'snapshot.test.ts.snap'))).toBe(
      true,
    );
    expect(fs.existsSync(path.join(snapshotDir, 'update.test.ts.snap'))).toBe(
      true,
    );

    // Now run only one test file - the other snapshots become obsolete.
    // Obsolete snapshots should remain on disk unless update mode removes them.
    const { expectExecSuccess } = await runSnapshot(['tests/snapshot.test.ts']);

    await expectExecSuccess();
    expect(fs.existsSync(path.join(snapshotDir, 'snapshot.test.ts.snap'))).toBe(
      true,
    );
  });

  it('should update inline snapshot correctly when source line changes', async () => {
    const inlineUpdateTestPath = path.join(
      fixtureDir,
      'tests',
      'inlineUpdate.test.ts',
    );

    // Step 1: Run with --update to create initial inline snapshot
    const { expectExecSuccess: firstExecSuccess } = await runSnapshot([
      'tests/inlineUpdate.test.ts',
      '--update',
    ]);

    await firstExecSuccess();

    // Verify inline snapshot was written to the file
    let content = fs.readFileSync(inlineUpdateTestPath, 'utf-8');
    expect(content).toContain('toMatchInlineSnapshot(`"original"`)');

    // Step 2: Modify the file - add new lines BEFORE the snapshot to shift its position
    // This simulates a user adding code above the snapshot
    const modifiedContent = `import { describe, expect, it } from '@rstest/core';

describe('browser snapshot - inline update', () => {
  // Adding some comments
  // to shift the line numbers
  // of the snapshot below
  it('should update inline snapshot', () => {
    expect('modified').toMatchInlineSnapshot(\`"original"\`);
  });
});
`;
    fs.writeFileSync(inlineUpdateTestPath, modifiedContent);

    // Step 3: Run with --update again - the snapshot is now at a different line
    // The source map must correctly map the new line position
    const { expectExecSuccess: secondExecSuccess, cli: secondCli } =
      await runSnapshot(['tests/inlineUpdate.test.ts', '--update']);

    await secondExecSuccess();

    // Verify the snapshot was updated at the correct (shifted) line
    content = fs.readFileSync(inlineUpdateTestPath, 'utf-8');
    // The inline snapshot should now contain 'modified' instead of 'original'
    expect(content).toContain('toMatchInlineSnapshot(`"modified"`)');
    // The old value should not exist
    expect(content).not.toContain('"original"');
    // The comments we added should still be there
    expect(content).toContain('Adding some comments');
    expect(content).toContain('to shift the line numbers');

    // Verify stdout reports snapshot updated
    expect(secondCli.stdout).toMatch(/Snapshots.*\d+.*updated/);
  });

  it('blocks snapshot file path traversal outside project root and into .git', async () => {
    const escapeTestPath = path.join(fixtureDir, 'tests', 'escape.test.ts');
    const outsideTarget = path.resolve(
      fixtureDir,
      '..',
      'rstest-browser-escape-must-not-exist.txt',
    );
    const gitHookTarget = path.join(fixtureDir, '.git', 'hooks', 'pre-commit');
    fs.writeFileSync(
      escapeTestPath,
      `import { describe, expect, it } from '@rstest/core';

describe('browser snapshot - path boundary', () => {
  it('blocks escaping project root', async () => {
    await expect('pwned').toMatchFileSnapshot('../rstest-browser-escape-must-not-exist.txt');
  });

  it('blocks writing into protected .git path', async () => {
    await expect('pwned').toMatchFileSnapshot('.git/hooks/pre-commit');
  });
});
`,
    );

    const { cli } = await runSnapshot(['tests/escape.test.ts']);
    await cli.exec;
    await cli.waitForStreamsEnd();
    expect(cli.exec.process?.exitCode).not.toBe(0);
    const output = `${cli.stdout}\n${cli.stderr}`;
    expect(output).toMatch(/outside the allowed project root/);
    expect(output).toMatch(/protected \.git path/);
    expect(fs.existsSync(outsideTarget)).toBe(false);
    expect(fs.existsSync(gitHookTarget)).toBe(false);
  });

  it('enforces authoritative updateSnapshot === "none", rejects saveSnapshotBinaryFile, and skips WS in headless mode', async () => {
    const securityTestPath = path.join(
      fixtureDir,
      'tests',
      'readonly-security.test.ts',
    );
    const existingSnapPath = path.join(
      snapshotDir,
      'readonly-security.test.ts.snap',
    );
    const forgedSnapPath = path.join(snapshotDir, 'forged.snap');
    const forgedBinaryPath = path.join(snapshotDir, 'forged.png');
    fs.mkdirSync(snapshotDir, { recursive: true });
    fs.writeFileSync(existingSnapPath, 'original-snap-content', 'utf-8');
    fs.writeFileSync(
      securityTestPath,
      `import { describe, expect, it } from '@rstest/core';

type DispatchBridge = (request: {
  requestId: string;
  namespace: string;
  method: string;
  args: unknown;
}) => Promise<{ error?: string; result?: unknown }>;

describe('browser snapshot - authoritative host policy', () => {
  it('blocks browser writes when authoritative updateSnapshot is none', async () => {
    const bridge = (window as unknown as { __rstest_dispatch_rpc__?: DispatchBridge })
      .__rstest_dispatch_rpc__;
    const options = (
      window as unknown as {
        __RSTEST_BROWSER_OPTIONS__?: {
          wsPort?: number;
          wsToken?: string;
          snapshot: { updateSnapshot: string };
          testFile?: string;
          projectName?: string;
          projects?: Array<{ name: string }>;
        };
      }
    ).__RSTEST_BROWSER_OPTIONS__;

    expect(bridge).toBeTypeOf('function');
    expect(options?.wsPort).toBeUndefined();
    expect(options?.wsToken).toBeUndefined();

    // Headless dev servers must block Rsbuild's built-in unauthenticated
    // /__open-in-editor middleware as well.
    expect((await fetch('/__open-in-editor?file=package.json')).status).toBe(
      403,
    );
    expect((await fetch('/__OPEN-IN-EDITOR?file=package.json')).status).toBe(
      403,
    );

    // Tampering with client-side options must not grant host write permissions.
    if (options) {
      options.snapshot.updateSnapshot = 'all';
    }

    const saveRes = await bridge!({
      requestId: 'sec-save-1',
      namespace: 'snapshot',
      method: 'saveSnapshotFile',
      args: {
        filepath: ${JSON.stringify(forgedSnapPath)},
        content: 'pwned',
      },
    });
    expect(saveRes.error).toMatch(/updateSnapshot is "none"/);

    const removeRes = await bridge!({
      requestId: 'sec-remove-1',
      namespace: 'snapshot',
      method: 'removeSnapshotFile',
      args: {
        filepath: ${JSON.stringify(existingSnapPath)},
      },
    });
    expect(removeRes.error).toMatch(/updateSnapshot is "none"/);

    const binarySaveRes = await bridge!({
      requestId: 'sec-binary-1',
      namespace: 'snapshot',
      method: 'saveSnapshotBinaryFile',
      args: {
        filepath: ${JSON.stringify(forgedBinaryPath)},
        contentBase64: 'cHduZWQ=',
      },
    });
    expect(binarySaveRes.error).toBe(
      'Unsupported snapshot RPC method: saveSnapshotBinaryFile',
    );

    const screenshotRes = await bridge!({
      requestId: 'sec-screenshot-1',
      namespace: 'browser',
      method: 'rpc',
      args: {
        id: 'sec-screenshot-1',
        testPath: options?.testFile ?? ${JSON.stringify(securityTestPath)},
        projectName:
          options?.projectName ?? options?.projects?.[0]?.name ?? 'rstest',
        kind: 'screenshot',
        locator: { steps: [] },
        method: 'toMatchScreenshot',
        screenshotTarget: 'page',
        snapshotUpdate: 'all',
        args: ['forged-baseline', {}],
      },
    });
    expect(screenshotRes.error).toMatch(/No screenshot reference found/);
  });
});
`,
    );

    const { cli, expectExecSuccess } = await runSnapshot(
      ['tests/readonly-security.test.ts'],
      { CI: 'true', DEBUG: 'rstest' },
    );
    await expectExecSuccess();

    expect(cli.stdout).toContain('[Browser] launching ');
    expect(cli.stdout).not.toContain('[Browser UI] WebSocket server started');
    expect(fs.existsSync(forgedSnapPath)).toBe(false);
    expect(fs.existsSync(forgedBinaryPath)).toBe(false);
    expect(fs.readFileSync(existingSnapPath, 'utf-8')).toBe(
      'original-snap-content',
    );
    expect(
      fs.existsSync(path.join(fixtureDir, 'tests', '__screenshots__')),
    ).toBe(false);
  });
});
