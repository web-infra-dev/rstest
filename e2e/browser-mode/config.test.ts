import fs from 'node:fs';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@rstest/core';
import { runBrowserCli, shouldRunHeadedBrowserTests } from './utils';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

describe('browser mode - config options', () => {
  it('should work with global config', async () => {
    const { expectExecSuccess, cli } = await runBrowserCli('config');
    await expectExecSuccess();
    expect(cli.stdout).toMatch(/Tests.*passed/);
    expect(cli.stdout).toContain('git/source-dir.test.ts');
    expect(cli.stdout).toContain('modified/modified.test.ts');
  });

  it('should use configured server.host for headless browser runner URLs', async () => {
    const { expectExecSuccess, cli } = await runBrowserCli('config', {
      args: ['index.test.ts'],
      env: { RSTEST_E2E_SERVER_HOST: '127.0.0.1' },
    });
    await expectExecSuccess();
    expect(cli.stdout).toMatch(/Tests.*passed/);
    expect(cli.stdout).toContain('index.test.ts');
  });

  it('should resolve IPv4 wildcard server.host to 127.0.0.1', async () => {
    const { expectExecSuccess, cli } = await runBrowserCli('config', {
      args: ['index.test.ts'],
      env: {
        RSTEST_E2E_SERVER_HOST: '0.0.0.0',
        RSTEST_E2E_EXPECTED_SERVER_HOST: '127.0.0.1',
      },
    });
    await expectExecSuccess();
    expect(cli.stdout).toMatch(/Tests.*passed/);
    expect(cli.stdout).toContain('index.test.ts');
  });

  it('should normalize empty server.host to localhost', async () => {
    const { expectExecSuccess, cli } = await runBrowserCli('config', {
      args: ['index.test.ts'],
      env: { RSTEST_E2E_SERVER_HOST: '' },
    });
    await expectExecSuccess();
    expect(cli.stdout).toMatch(/Tests.*passed/);
    expect(cli.stdout).toContain('index.test.ts');
  });

  it('should normalize empty server.host from an enforce:post plugin before port probing', async () => {
    const blocker = net.createServer();
    await new Promise<void>((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(0, 'localhost', () => {
        blocker.off('error', reject);
        resolve();
      });
    });
    try {
      const address = blocker.address();
      if (!address || typeof address === 'string') {
        throw new Error('Failed to bind port blocker on localhost.');
      }
      const { expectExecSuccess, cli } = await runBrowserCli('config', {
        args: ['index.test.ts'],
        env: {
          RSTEST_E2E_SERVER_HOST: '',
          RSTEST_E2E_SERVER_HOST_ENFORCE_POST: 'true',
          RSTEST_E2E_SERVER_PORT: String(address.port),
        },
      });
      await expectExecSuccess();
      expect(cli.stdout).toMatch(/Tests.*passed/);
      expect(cli.stdout).toContain('index.test.ts');
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it('should use configured server.host when listing browser tests', async () => {
    const { expectExecSuccess, cli } = await runBrowserCli('config', {
      command: 'list',
      args: ['index.test.ts'],
      env: { RSTEST_E2E_SERVER_HOST: '127.0.0.1' },
    });
    await expectExecSuccess();
    expect(cli.stdout).toContain(
      'index.test.ts > rsbuild config options > should use configured server.host (127.0.0.1)',
    );
  });

  it.runIf(shouldRunHeadedBrowserTests)(
    'should use configured server.host for headed container and runner URLs',
    async () => {
      const { expectExecSuccess, cli } = await runBrowserCli('config', {
        args: ['index.test.ts', '--browser.headless=false'],
        env: { RSTEST_E2E_SERVER_HOST: '127.0.0.1' },
      });
      await expectExecSuccess();
      expect(cli.stdout).toMatch(
        /Browser mode opened at http:\/\/127\.0\.0\.1:\d+\//,
      );
      expect(cli.stdout).toMatch(/Tests.*passed/);
      expect(cli.stdout).toContain('index.test.ts');
    },
    60_000,
  );

  it('should run browser tests added after initial empty entries', async () => {
    const { expectExecSuccess, cli } = await runBrowserCli('config', {
      args: ['empty-before-hook'],
    });

    await expectExecSuccess();
    expect(cli.stdout).toMatch(/Tests.*passed/);
    expect(cli.stdout).toContain('empty-before-hook/added-by-hook.test.ts');
  });

  it('should run browser tests added after initial empty entries with shard', async () => {
    const { expectExecSuccess, cli } = await runBrowserCli('config', {
      args: ['--shard=1/1', 'empty-before-hook'],
    });

    await expectExecSuccess();
    expect(cli.stdout).toMatch(/Tests.*passed/);
    expect(cli.stdout).toContain('empty-before-hook/added-by-hook.test.ts');
  });

  it('should reject browser launch config modified by Rsbuild plugins', async () => {
    const { expectExecFailed, expectStderrLog } = await runBrowserCli(
      'config',
      {
        env: { RSTEST_E2E_MUTATE_BROWSER_HEADLESS: 'true' },
      },
    );

    await expectExecFailed();
    expectStderrLog(
      /Cannot modify `browser\.headless` in `modifyRstestConfig`\./,
    );
  });

  it('should revalidate browser-only config modified by Rsbuild plugins', async () => {
    const { expectExecFailed, expectStderrLog } = await runBrowserCli(
      'config',
      {
        env: { RSTEST_E2E_MUTATE_BUNDLE_DEPENDENCIES: 'true' },
      },
    );

    await expectExecFailed();
    expectStderrLog(
      /output\.bundleDependencies false is not supported in browser mode\./,
    );
  });

  it('should respect customized output.distPath.root', async () => {
    const fixtureDir = join(__dirname, 'fixtures/custom-output');
    const customOutputPath = join(fixtureDir, 'custom/.rstest-temp');
    const defaultOutputPath = join(fixtureDir, 'dist/.rstest-temp');

    fs.rmSync(customOutputPath, { recursive: true, force: true });
    fs.rmSync(defaultOutputPath, { recursive: true, force: true });

    const { expectExecSuccess, cli } = await runBrowserCli('custom-output');
    await expectExecSuccess();

    expect(cli.stdout).toMatch(/Tests.*passed/);
    expect(fs.existsSync(customOutputPath)).toBe(true);
    expect(fs.existsSync(defaultOutputPath)).toBe(false);
  });

  it('should fail early when browser provider is invalid', async () => {
    const { expectExecFailed, expectStderrLog, cli } =
      await runBrowserCli('invalid-provider');

    await expectExecFailed();
    expectStderrLog(/browser\.provider must be one of: playwright\./);
    expect(cli.stdout).not.toMatch(/Browser mode opened at/);
  });

  it('should fail early when bundleDependencies is false in browser mode', async () => {
    const { expectExecFailed, expectStderrLog, cli } = await runBrowserCli(
      'invalid-bundle-dependencies',
    );

    await expectExecFailed();
    expectStderrLog(
      /output\.bundleDependencies false is not supported in browser mode\./,
    );
    expect(cli.stdout).not.toMatch(/Browser mode opened at/);
  });

  it('should write browser inspect config files when DEBUG is enabled', async () => {
    const fixtureDir = join(__dirname, 'fixtures/config');
    const inspectDir = join(fixtureDir, 'dist/.rstest-temp/.rsbuild');
    const rstestConfigPath = join(inspectDir, 'rstest.config.mjs');
    const rspackConfigPath = join(inspectDir, 'rspack.config.rstest.mjs');
    const rsbuildConfigPath = join(inspectDir, 'rsbuild.config.mjs');

    fs.rmSync(inspectDir, { recursive: true, force: true });

    const { expectExecSuccess, cli } = await runBrowserCli('config', {
      env: { DEBUG: 'rstest' },
    });

    await expectExecSuccess();

    expect(cli.stdout).toContain('config inspection completed');
    expect(fs.existsSync(rsbuildConfigPath)).toBe(true);
    expect(fs.existsSync(rspackConfigPath)).toBe(true);
    expect(fs.existsSync(rstestConfigPath)).toBe(true);
  });

  it('should default browser.headless to true in AI agent environments', async () => {
    const { expectExecSuccess, cli } = await runBrowserCli('config', {
      args: ['index.test.ts'],
      unsetEnv: ['RSTEST_NO_AGENT'],
      env: {
        RSTEST_E2E_OMIT_BROWSER_HEADLESS: '1',
        RSTEST_E2E_EXPECT_HEADLESS: 'true',
        AI_AGENT: 'claude',
      },
    });
    await expectExecSuccess();
    expect(cli.stdout).toContain('# Rstest Test Execution Report');
    expect(cli.stdout).not.toContain('Browser mode opened at');
  });

  it.runIf(shouldRunHeadedBrowserTests)(
    'should allow --no-browser.headless to override the AI agent headless default',
    async () => {
      const { expectExecSuccess, cli } = await runBrowserCli('config', {
        args: ['index.test.ts', '--no-browser.headless'],
        unsetEnv: ['RSTEST_NO_AGENT'],
        env: {
          RSTEST_E2E_OMIT_BROWSER_HEADLESS: '1',
          RSTEST_E2E_EXPECT_HEADLESS: 'false',
          AI_AGENT: 'claude',
        },
      });
      await expectExecSuccess();
      expect(cli.stdout).toContain('Browser mode opened at');
    },
    60_000,
  );

  it.runIf(process.platform === 'linux')(
    'should default browser.headless to true on Linux without a display server',
    async () => {
      const { expectExecSuccess, cli } = await runBrowserCli('config', {
        args: ['index.test.ts'],
        unsetEnv: ['DISPLAY', 'WAYLAND_DISPLAY'],
        env: {
          RSTEST_E2E_OMIT_BROWSER_HEADLESS: '1',
          RSTEST_E2E_EXPECT_HEADLESS: 'true',
          RSTEST_NO_AGENT: '1',
        },
      });
      await expectExecSuccess();
      expect(cli.stdout).toMatch(/Tests.*passed/);
      expect(cli.stdout).not.toContain('Browser mode opened at');
    },
  );

  it('should support build cache in browser mode config', async () => {
    const fixtureDir = join(__dirname, 'fixtures/build-cache');
    const cacheDir = join(fixtureDir, '.cache/browser-build-cache');
    const cacheLocation = join(cacheDir, 'rstest-development');
    const inspectDir = join(fixtureDir, 'dist/.rstest-temp/.rsbuild');
    const rsbuildConfigPath = join(inspectDir, 'rsbuild.config.mjs');

    fs.rmSync(cacheDir, { recursive: true, force: true });
    fs.rmSync(join(fixtureDir, 'dist'), { recursive: true, force: true });

    const { expectExecSuccess, cli } = await runBrowserCli('build-cache', {
      env: { DEBUG: 'rstest' },
    });

    await expectExecSuccess();

    expect(cli.stdout).toContain('config inspection completed');
    expect(fs.existsSync(cacheLocation)).toBe(true);
    expect(fs.existsSync(rsbuildConfigPath)).toBe(true);

    const inspectedConfig = fs.readFileSync(rsbuildConfigPath, 'utf8');
    expect(inspectedConfig).toContain('buildCache');
    expect(inspectedConfig).toContain('.cache/browser-build-cache');
    expect(inspectedConfig).toContain('browser-fixture');
  });
});
