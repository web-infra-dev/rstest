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

describe.sequential('browser mode - host security boundaries', () => {
  let sandboxDir = '';
  let projectDir = '';
  let outsideSecretPath = '';
  let outsideEscapePath = '';
  let siblingSecretPath = '';
  let gitHookPath = '';
  let existingSnapshotPath = '';
  let cliToKill:
    Awaited<ReturnType<typeof runBrowserCliWithCwd>>['cli'] | undefined;

  const createSandbox = () => {
    sandboxDir = fs.mkdtempSync(
      path.join(__dirname, 'fixtures-test-host-security-'),
    );
    projectDir = path.join(sandboxDir, 'project');
    outsideSecretPath = path.join(sandboxDir, 'outside-secret.txt');
    outsideEscapePath = path.join(sandboxDir, 'outside-escape.txt');
    siblingSecretPath = path.join(sandboxDir, 'project-evil', 'secret.txt');
    gitHookPath = path.join(projectDir, '.git', 'hooks', 'pre-commit');
    existingSnapshotPath = path.join(projectDir, 'tests', 'existing.snap');

    fs.mkdirSync(path.join(projectDir, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(projectDir, 'fixtures'), { recursive: true });
    fs.mkdirSync(path.dirname(gitHookPath), { recursive: true });
    fs.mkdirSync(path.dirname(siblingSecretPath), { recursive: true });

    fs.writeFileSync(outsideSecretPath, 'OUTSIDE_SECRET', 'utf-8');
    fs.writeFileSync(siblingSecretPath, 'SIBLING_SECRET', 'utf-8');
    fs.writeFileSync(gitHookPath, '#!/bin/sh\necho safe\n', 'utf-8');
    fs.writeFileSync(
      path.join(projectDir, 'fixtures', 'upload.txt'),
      'safe-upload',
      'utf-8',
    );
    fs.writeFileSync(existingSnapshotPath, 'ORIGINAL_SNAPSHOT', 'utf-8');

    fs.writeFileSync(
      path.join(projectDir, 'rstest.config.mts'),
      `import { defineConfig } from '@rstest/core';

export default defineConfig({
  browser: {
    enabled: true,
    provider: 'playwright',
    headless: true,
    port: 0,
  },
  include: ['tests/**/*.test.ts'],
  testTimeout: 30_000,
});
`,
      'utf-8',
    );

    fs.writeFileSync(
      path.join(projectDir, 'tests', 'headlessSecurity.test.ts'),
      `import { page } from '@rstest/browser';
import { expect, test } from '@rstest/core';

type DispatchBridge = (request: Record<string, unknown>) => Promise<{
  requestId: string;
  result?: unknown;
  error?: string;
}>;

const getDispatchBridge = (): DispatchBridge => {
  const bridge = (
    window as unknown as { __rstest_dispatch_rpc__?: DispatchBridge }
  ).__rstest_dispatch_rpc__;
  if (!bridge) {
    throw new Error('Expected headless dispatch RPC bridge to be available');
  }
  return bridge;
};

test('blocks snapshot traversal, .git access, CI writes, forged screenshot update, and headless endpoints', async () => {
  const options = (
    window as unknown as {
      __RSTEST_BROWSER_OPTIONS__?: {
        wsPort?: number;
        wsToken?: string;
        testFile?: string;
        projectName?: string;
        browserName?: string;
      };
    }
  ).__RSTEST_BROWSER_OPTIONS__;

  expect(options?.wsPort).toBeUndefined();
  expect(options?.wsToken).toBeUndefined();

  const editorGetRes = await fetch(
    '/__open-in-editor?file=tests/headlessSecurity.test.ts',
  );
  expect(editorGetRes.status).toBe(404);

  const editorRes = await fetch('/__open-in-editor', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file: 'tests/headlessSecurity.test.ts' }),
  });
  expect(editorRes.status).toBe(404);

  const dispatch = getDispatchBridge();

  for (const [label, filepath] of [
    ['outside', '../outside-secret.txt'],
    ['sibling', '../project-evil/secret.txt'],
    ['git', '.git/hooks/pre-commit'],
  ] as const) {
    const readText = await dispatch({
      requestId: \`read-text-\${label}\`,
      namespace: 'snapshot',
      method: 'readSnapshotFile',
      args: { filepath },
    });
    expect(readText.error).toMatch(
      /outside project root|cannot access \\.git/i,
    );

    const readBin = await dispatch({
      requestId: \`read-bin-\${label}\`,
      namespace: 'snapshot',
      method: 'readSnapshotBinaryFile',
      args: { filepath },
    });
    expect(readBin.error).toMatch(
      /outside project root|cannot access \\.git/i,
    );
  }

  await expect(
    expect('escaped').toMatchFileSnapshot('../outside-escape.txt'),
  ).rejects.toThrow(/outside project root/i);

  const forgedSave = await dispatch({
    requestId: 'ci-forged-save',
    namespace: 'snapshot',
    method: 'saveSnapshotFile',
    args: { filepath: 'tests/existing.snap', content: 'TAMPERED' },
  });
  expect(forgedSave.error).toMatch(/updateSnapshot is "none"/);

  const forgedRemove = await dispatch({
    requestId: 'ci-forged-remove',
    namespace: 'snapshot',
    method: 'removeSnapshotFile',
    args: { filepath: 'tests/existing.snap' },
  });
  expect(forgedRemove.error).toMatch(/updateSnapshot is "none"/);

  const forgedBinarySave = await dispatch({
    requestId: 'ci-forged-binary-save',
    namespace: 'snapshot',
    method: 'saveSnapshotBinaryFile',
    args: { filepath: 'tests/forged.bin', content: 'AQID' },
  });
  expect(forgedBinarySave.error).toMatch(
    /Unsupported snapshot RPC method/,
  );

  const forgedScreenshot = await dispatch({
    requestId: 'ci-forged-screenshot',
    namespace: 'browser',
    method: 'rpc',
    args: {
      id: 'forged-screenshot-1',
      testPath: options?.testFile,
      projectName: options?.projectName ?? '',
      browserName: options?.browserName ?? 'chromium',
      kind: 'screenshot',
      locator: { steps: [] },
      method: 'toMatchScreenshot',
      screenshotTarget: 'page',
      snapshotUpdate: 'all',
      args: ['forged-ci-bypass', {}],
    },
  });
  expect(forgedScreenshot.error).toMatch(/No screenshot reference found/);
});

test('enforces project root boundary on locator.setInputFiles', async () => {
  document.body.innerHTML = '<input type="file" data-testid="upload" />';
  const input = document.querySelector('input') as HTMLInputElement;
  const upload = page.getByTestId('upload');

  await upload.setInputFiles('fixtures/upload.txt');
  expect(input.files?.length).toBe(1);
  expect(input.files?.[0]?.name).toBe('upload.txt');

  await upload.setInputFiles([]);
  expect(input.files?.length).toBe(0);

  await expect(
    upload.setInputFiles('../outside-secret.txt'),
  ).rejects.toThrow(/outside project root/i);
  expect(input.files?.length).toBe(0);

  await expect(
    upload.setInputFiles('.git/hooks/pre-commit'),
  ).rejects.toThrow(/cannot access \\.git/i);
  expect(input.files?.length).toBe(0);
});
`,
      'utf-8',
    );

    fs.writeFileSync(
      path.join(projectDir, 'tests', 'headedSecurity.test.ts'),
      `import { expect, test } from '@rstest/core';

test('strips WS credentials from runner iframe and guards /__open-in-editor', async () => {
  const options = (
    window as unknown as {
      __RSTEST_BROWSER_OPTIONS__?: {
        wsPort?: number;
        wsToken?: string;
      };
    }
  ).__RSTEST_BROWSER_OPTIONS__;

  expect(options?.wsPort).toBeUndefined();
  expect(options?.wsToken).toBeUndefined();

  const getRes = await fetch(
    '/__open-in-editor?file=tests/headedSecurity.test.ts',
  );
  expect(getRes.status).toBe(405);

  const missingTokenRes = await fetch('/__open-in-editor', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file: 'tests/headedSecurity.test.ts' }),
  });
  expect(missingTokenRes.status).toBe(403);

  const wrongTokenRes = await fetch('/__open-in-editor', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Rstest-Token': 'wrong-token',
    },
    body: JSON.stringify({ file: 'tests/headedSecurity.test.ts' }),
  });
  expect(wrongTokenRes.status).toBe(403);
});
`,
      'utf-8',
    );
  };

  beforeEach(() => {
    createSandbox();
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

  it('enforces FS, CI read-only snapshot, and setInputFiles boundaries without starting WS in headless mode', async () => {
    const { cli, expectExecSuccess } = await runBrowserCliWithCwd(projectDir, {
      args: ['tests/headlessSecurity.test.ts'],
      env: { CI: 'true', DEBUG: 'rstest' },
    });
    cliToKill = cli;

    await expectExecSuccess();
    expect(cli.stdout).not.toContain('[Browser UI] WebSocket server started');
    expect(fs.readFileSync(existingSnapshotPath, 'utf-8')).toBe(
      'ORIGINAL_SNAPSHOT',
    );
    expect(fs.existsSync(outsideEscapePath)).toBe(false);
    expect(fs.existsSync(path.join(projectDir, 'tests', 'forged.bin'))).toBe(
      false,
    );
    expect(
      fs.existsSync(path.join(projectDir, 'tests', '__screenshots__')),
    ).toBe(false);
  });

  it.runIf(shouldRunHeadedBrowserTests)(
    'starts authenticated WS for headed UI while stripping credentials from runner and guarding /__open-in-editor',
    async () => {
      const { cli, expectExecSuccess } = await runBrowserCliWithCwd(
        projectDir,
        {
          args: ['--browser.headless', 'false', 'tests/headedSecurity.test.ts'],
          env: { DEBUG: 'rstest' },
        },
      );
      cliToKill = cli;

      await expectExecSuccess();
      expect(cli.stdout).toContain('[Browser UI] WebSocket server started');
    },
  );
});
