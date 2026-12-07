import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from '@rstest/core';
import {
  killCliProcessTree,
  runBrowserCliWithCwd,
  shouldRunHeadedBrowserTests,
} from './utils';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe.sequential('browser mode - host security smoke', () => {
  let sandboxDir = '';
  let projectDir = '';
  let existingSnapshotPath = '';
  let cliToKill:
    Awaited<ReturnType<typeof runBrowserCliWithCwd>>['cli'] | undefined;

  beforeEach(() => {
    sandboxDir = fs.mkdtempSync(
      path.join(__dirname, 'fixtures-test-host-security-'),
    );
    projectDir = path.join(sandboxDir, 'project');
    existingSnapshotPath = path.join(projectDir, 'tests', 'existing.snap');

    fs.mkdirSync(path.join(projectDir, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(projectDir, 'fixtures'), { recursive: true });
    fs.writeFileSync(path.join(sandboxDir, 'outside.txt'), 'SECRET', 'utf-8');
    fs.writeFileSync(
      path.join(projectDir, 'fixtures', 'upload.txt'),
      'ok',
      'utf-8',
    );
    fs.writeFileSync(existingSnapshotPath, 'ORIGINAL', 'utf-8');

    fs.writeFileSync(
      path.join(projectDir, 'rstest.config.mts'),
      `import { defineConfig } from '@rstest/core';
export default defineConfig({
  browser: { enabled: true, provider: 'playwright', headless: true, port: 0 },
  include: ['tests/**/*.test.ts'],
  testTimeout: 30_000,
});
`,
      'utf-8',
    );

    fs.writeFileSync(
      path.join(projectDir, 'tests', 'headless.test.ts'),
      `import { page } from '@rstest/browser';
import { expect, test } from '@rstest/core';

test('enforces headless host boundaries', async () => {
  const win = window as unknown as {
    __RSTEST_BROWSER_OPTIONS__?: { wsPort?: number; wsToken?: string };
    __rstest_dispatch_rpc__: (req: Record<string, unknown>) => Promise<{ error?: string }>;
  };
  expect(win.__RSTEST_BROWSER_OPTIONS__?.wsPort).toBeUndefined();
  expect(win.__RSTEST_BROWSER_OPTIONS__?.wsToken).toBeUndefined();
  expect((await fetch('/__open-in-editor?file=tests/headless.test.ts')).status).toBe(404);

  const readOutside = await win.__rstest_dispatch_rpc__({
    requestId: 'r1',
    namespace: 'snapshot',
    method: 'readSnapshotFile',
    args: { filepath: '../outside.txt' },
  });
  expect(readOutside.error).toMatch(/outside project root/i);

  const ciSave = await win.__rstest_dispatch_rpc__({
    requestId: 'w1',
    namespace: 'snapshot',
    method: 'saveSnapshotFile',
    args: { filepath: 'tests/existing.snap', content: 'TAMPERED' },
  });
  expect(ciSave.error).toMatch(/updateSnapshot is "none"/);

  document.body.innerHTML = '<input type="file" data-testid="upload" />';
  const upload = page.getByTestId('upload');
  await upload.setInputFiles('fixtures/upload.txt');
  await expect(upload.setInputFiles('../outside.txt')).rejects.toThrow(
    /outside project root/i,
  );
});
`,
      'utf-8',
    );

    fs.writeFileSync(
      path.join(projectDir, 'tests', 'headed.test.ts'),
      `import { expect, test } from '@rstest/core';

test('strips WS credentials from runner and guards /__open-in-editor', async () => {
  const options = (
    window as unknown as {
      __RSTEST_BROWSER_OPTIONS__?: { wsPort?: number; wsToken?: string };
    }
  ).__RSTEST_BROWSER_OPTIONS__;
  expect(options?.wsPort).toBeUndefined();
  expect(options?.wsToken).toBeUndefined();
  expect((await fetch('/__open-in-editor?file=tests/headed.test.ts')).status).toBe(405);
  expect(
    (
      await fetch('/__open-in-editor', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: 'tests/headed.test.ts' }),
      })
    ).status,
  ).toBe(403);
});
`,
      'utf-8',
    );
  });

  afterEach(async () => {
    const pid = cliToKill?.exec.process?.pid;
    const exitCode = cliToKill?.exec.process?.exitCode;
    if (pid && (exitCode === null || exitCode === undefined) && cliToKill) {
      await killCliProcessTree(cliToKill);
    }
    cliToKill = undefined;
    if (sandboxDir) {
      fs.rmSync(sandboxDir, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 50,
      });
      sandboxDir = '';
    }
  });

  it('enforces FS, CI snapshot, and setInputFiles boundaries without WS in headless mode', async () => {
    const { cli, expectExecSuccess } = await runBrowserCliWithCwd(projectDir, {
      args: ['tests/headless.test.ts'],
      env: { CI: 'true', DEBUG: 'rstest' },
    });
    cliToKill = cli;
    await expectExecSuccess();
    expect(cli.stdout).not.toContain('[Browser UI] WebSocket server started');
    expect(fs.readFileSync(existingSnapshotPath, 'utf-8')).toBe('ORIGINAL');
  });

  it.runIf(shouldRunHeadedBrowserTests)(
    'authenticates headed WS, strips runner credentials, and guards /__open-in-editor',
    async () => {
      const { cli, expectExecSuccess } = await runBrowserCliWithCwd(
        projectDir,
        {
          args: ['--browser.headless', 'false', 'tests/headed.test.ts'],
          env: { DEBUG: 'rstest' },
        },
      );
      cliToKill = cli;
      await expectExecSuccess();
      expect(cli.stdout).toContain('[Browser UI] WebSocket server started');
    },
  );
});
