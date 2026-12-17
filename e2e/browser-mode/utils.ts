import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareFixtures, runRstestCli } from '../scripts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/**
 * Default env overrides for browser e2e tests.
 * Clear CI-related env vars to prevent them from affecting snapshot behavior.
 * In CI mode, Rstest sets `updateSnapshot: 'none'`, which prevents new snapshots
 * from being created. Since e2e tests often delete and recreate snapshots,
 * this causes all snapshot tests to fail in CI.
 */
export const defaultEnvOverrides: Record<string, string> = {
  CI: '',
  GITHUB_ACTIONS: '',
};

/**
 * CI installs the channel-based Chrome only (see `.github/actions/setup-playwright`),
 * so under CI every spawned CLI gets the channel one way: the helpers always
 * hand the spawned CLI `RSTEST_E2E_CHROME_CHANNEL`, and configs read it inside
 * their own chromium entries via `ciChromeEntry()` — the fixture owns the
 * per-entry decision. For fixtures whose whole browser set is one chromium
 * entry, an argument-level push saves each fixture from declaring an entry:
 * it injects `launch.channel=chrome` at the CLI (never for the self-managed
 * mixed fixtures, where the push would hit their firefox/webkit launches).
 */
const useGithubActionsChrome = (fixtureName?: string): boolean =>
  Boolean(process.env.CI) && fixtureName !== 'webkit';

/** Fixtures that declare the channel per chromium entry (mixed browser sets). */
const SELF_MANAGED_CHANNEL_FIXTURES = new Set([
  'viewport',
  'commands',
  'multi-browser',
  'hybrid-headed',
  'launch-cap',
  'launch-cap-failure',
]);

const applyGithubActionsChrome = (args: string[], fixtureName?: string) => {
  if (
    !useGithubActionsChrome(fixtureName) ||
    (fixtureName !== undefined &&
      SELF_MANAGED_CHANNEL_FIXTURES.has(fixtureName)) ||
    args.some((arg) => arg.startsWith('--browser.providerOptions.launch.'))
  ) {
    return;
  }

  args.push('--browser.providerOptions.launch.channel=chrome');
};

const chromeChannelEnvOverride = (
  fixtureName?: string,
): Record<string, string> =>
  useGithubActionsChrome(fixtureName)
    ? { RSTEST_E2E_CHROME_CHANNEL: 'chrome' }
    : {};

/** One env block for all four browser CLI runners. */
const browserCliEnv = (
  fixtureName: string | undefined,
  options: { debug?: boolean } = {},
  extra?: Record<string, string>,
): Record<string, string> => ({
  ...defaultEnvOverrides,
  ...chromeChannelEnvOverride(fixtureName),
  ...(options.debug ? { DEBUG: 'rstest' } : {}),
  ...extra,
});

const canRunHeadedBrowser =
  process.platform === 'darwin' ||
  process.platform === 'win32' ||
  (process.platform === 'linux' &&
    Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY));

/**
 * Skip headed browser smoke tests locally to avoid popping browser windows.
 * CI runs them when the machine supports headed mode.
 * Set `RSTEST_E2E_RUN_HEADED=true` locally to opt back in.
 */
export const shouldRunHeadedBrowserTests =
  canRunHeadedBrowser &&
  Boolean(process.env.CI || process.env.RSTEST_E2E_RUN_HEADED);

// Ecosystem CI may only provide Chrome and WebKit; Rstest CI installs Firefox.
export const shouldRunFirefoxBrowserTests =
  process.env.RSTEST_E2E_RUN_FIREFOX === 'true';

/**
 * Framework-level warnings that the build pipeline must not emit. Browser-mode
 * tests launch rstest as a subprocess, so any Rsbuild/Rspack build warning or
 * Node deprecation notice lands in `cli.stdout`/`cli.stderr` and is otherwise
 * swallowed by the parent test runner. Asserting against this pattern turns
 * silent regressions (e.g. a dynamic import losing its `webpackIgnore` magic
 * comment) into explicit test failures.
 */
const FRAMEWORK_WARNING_PATTERN =
  /Build warning:|Critical dependency:|DeprecationWarning:|\[MODULE_TYPELESS_PACKAGE_JSON\]/;

export const expectNoFrameworkWarnings = (cli: {
  stdout: string;
  stderr: string;
}): void => {
  if (
    !FRAMEWORK_WARNING_PATTERN.test(cli.stdout) &&
    !FRAMEWORK_WARNING_PATTERN.test(cli.stderr)
  ) {
    return;
  }
  const offending = `${cli.stdout}\n${cli.stderr}`
    .split('\n')
    .filter((line) => FRAMEWORK_WARNING_PATTERN.test(line));
  throw new Error(
    `Expected no framework warnings in CLI output, found:\n${offending.join('\n')}`,
  );
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const WINDOWS_PROCESS_CLEANUP_RETRY_COUNT = 40;
const POSIX_PROCESS_CLEANUP_RETRY_COUNT = 20;

type BrowserCli = Awaited<ReturnType<typeof runRstestCli>>['cli'];
type BrowserFixtureFs = Awaited<ReturnType<typeof prepareFixtures>>['fs'];

/**
 * Kill a spawned rstest process tree before the fixture directory is removed.
 * The `onTestFinished` hook fires too late for that ordering, so watch tests
 * still call this explicitly; Windows file-handle contention is absorbed by
 * `deleteFixtureTarget`'s retries.
 */
export const killCliProcessTree = (cli: BrowserCli): Promise<void> =>
  cli.killProcessTree();

export const deleteFixtureTarget = async (
  fixtureFs: { delete: (targetPath: string) => void } | undefined,
  targetPath: string,
): Promise<void> => {
  if (!fixtureFs) {
    return;
  }

  try {
    fixtureFs.delete(targetPath);
    return;
  } catch (err) {
    if (process.platform !== 'win32') {
      throw err;
    }
  }

  const retryCount =
    process.platform === 'win32'
      ? WINDOWS_PROCESS_CLEANUP_RETRY_COUNT
      : POSIX_PROCESS_CLEANUP_RETRY_COUNT;

  for (let attempt = 0; attempt < retryCount; attempt++) {
    await sleep(50);
    try {
      fixtureFs.delete(targetPath);
      return;
    } catch {
      // Retry briefly on Windows where killed browser processes can release file
      // handles a little after the kill callback fires.
    }
  }
};

/**
 * Browser launches and closes are logged by the host's launch pool under
 * `DEBUG=rstest`; replaying them in order gives the number of browsers open at
 * once.
 */
export const replayLaunchLog = (log: string) => {
  let open = 0;
  let peak = 0;
  let launched = 0;
  let closed = 0;
  for (const line of log.split('\n')) {
    if (line.includes('[Browser] launching')) {
      launched++;
      open++;
      peak = Math.max(peak, open);
    } else if (line.includes('[Browser] closed')) {
      closed++;
      open--;
    }
  }
  return { peak, launched, closed };
};

/**
 * Run browser mode CLI with specified fixture
 */
export const runBrowserCli = async (
  fixtureName: string,
  extra?: {
    command?: 'run' | 'list';
    args?: string[];
    env?: Record<string, string>;
    unsetEnv?: string[];
    stripAnsi?: boolean;
  },
) => {
  const args = extra?.args || [];

  applyGithubActionsChrome(args, fixtureName);

  const result = await runRstestCli({
    command: 'rstest',
    args: [extra?.command ?? 'run', ...args],
    unsetEnv: extra?.unsetEnv,
    stripAnsi: extra?.stripAnsi,
    options: {
      nodeOptions: {
        cwd: join(__dirname, 'fixtures', fixtureName),
        env: browserCliEnv(fixtureName, {}, extra?.env),
      },
    },
  });
  return {
    ...result,
    expectExecSuccess: async () => {
      await result.expectExecSuccess();
      expectNoFrameworkWarnings(result.cli);
    },
  };
};

/**
 * Run browser watch mode CLI with specified fixture
 */
export const runBrowserWatchCli = async (
  fixtureName: string,
  extra?: {
    args?: string[];
    env?: Record<string, string>;
  },
) => {
  const args = extra?.args || [];

  applyGithubActionsChrome(args, fixtureName);

  const result = await runRstestCli({
    command: 'rstest',
    args: ['watch', '--disableConsoleIntercept', ...args],
    options: {
      nodeOptions: {
        cwd: join(__dirname, 'fixtures', fixtureName),
        env: browserCliEnv(fixtureName, { debug: true }, extra?.env),
      },
    },
  });
  return {
    ...result,
    expectExecSuccess: async () => {
      await result.expectExecSuccess();
      expectNoFrameworkWarnings(result.cli);
    },
  };
};

export const runBrowserWatchCliWithCwd = async (
  cwd: string,
  extra?: {
    args?: string[];
    env?: Record<string, string>;
    /** Skip CLI-level `launch.channel=chrome` injection when the fixture spreads `ciChromeEntry()` per chromium instance. */
    selfManagedChannel?: boolean;
  },
) => {
  const args = extra?.args ? [...extra.args] : [];

  if (!extra?.selfManagedChannel) {
    applyGithubActionsChrome(args);
  }

  const result = await runRstestCli({
    command: 'rstest',
    args: ['watch', '--disableConsoleIntercept', ...args],
    options: {
      nodeOptions: {
        cwd,
        env: browserCliEnv(undefined, { debug: true }, extra?.env),
      },
    },
  });
  return {
    ...result,
    expectExecSuccess: async () => {
      await result.expectExecSuccess();
      expectNoFrameworkWarnings(result.cli);
    },
  };
};

export const runBrowserWatchCrud = async ({
  cli,
  fixtureFs,
  fixtureRoot,
}: {
  cli: BrowserCli;
  fixtureFs: BrowserFixtureFs;
  fixtureRoot: string;
}): Promise<void> => {
  const addedTestPath = join(fixtureRoot, 'tests/added.test.ts');
  const renamedTestPath = join(fixtureRoot, 'tests/renamed.test.ts');
  const waitForWatchReady = async (): Promise<void> => {
    if (!cli.stdout.includes('Waiting for file changes...')) {
      await cli.waitForStdout('Waiting for file changes...');
    }
  };

  cli.resetStd();
  fixtureFs.create(
    addedTestPath,
    `import { expect, test } from '@rstest/core';

test('added watch test', () => {
  expect('watch').toBe('watch');
});`,
  );
  await cli.waitForStdout('Test file set changed, re-running 3 file(s)');
  await cli.waitForStdout('✓ tests/added.test.ts');
  await cli.waitForStdout('Test Files 3 passed');
  await waitForWatchReady();

  cli.resetStd();
  fixtureFs.update(addedTestPath, (content) =>
    content.replace("toBe('watch')", "toBe('changed')"),
  );
  await cli.waitForStdout("expected 'watch' to be 'changed'");
  await waitForWatchReady();

  cli.resetStd();
  fixtureFs.update(addedTestPath, (content) =>
    content.replace("toBe('changed')", "toBe('watch')"),
  );
  await cli.waitForStdout('✓ tests/added.test.ts');
  await cli.waitForStdout('Test Files 3 passed');
  await waitForWatchReady();

  cli.resetStd();
  fixtureFs.rename(addedTestPath, renamedTestPath);
  await cli.waitForStdout('Test file set changed, re-running 3 file(s)');
  await cli.waitForStdout('✓ tests/renamed.test.ts');
  await cli.waitForStdout('Test Files 3 passed');
  await waitForWatchReady();

  cli.resetStd();
  fixtureFs.delete(renamedTestPath);
  await cli.waitForStdout('Test file set changed, re-running 2 file(s)');
  await cli.waitForStdout('✓ tests/index.test.ts');
  await cli.waitForStdout('✓ tests/another.test.ts');
  await cli.waitForStdout('Test Files 2 passed');
  await waitForWatchReady();

  cli.resetStd();
  fixtureFs.delete(join(fixtureRoot, 'tests/index.test.ts'));
  fixtureFs.delete(join(fixtureRoot, 'tests/another.test.ts'));
  // The host reports the empty file set; the cycle it then schedules runs no
  // test but retires the deleted files, so it repaints the summary without
  // them and the banner follows.
  await cli.waitForStdout('No browser test files remain after update.');
  await cli.waitForStdout('Waiting for file changes...');
};

export const prepareLargeSharedModuleWatchFixture = async ({
  fixturesTargetPath,
  headless,
}: {
  fixturesTargetPath: string;
  headless: boolean;
}) => {
  const { fs } = await prepareFixtures({
    fixturesPath: join(__dirname, 'fixtures/watch'),
    fixturesTargetPath,
  });

  fs.delete(join(fixturesTargetPath, 'tests/index.test.ts'));
  fs.delete(join(fixturesTargetPath, 'tests/another.test.ts'));
  fs.delete(join(fixturesTargetPath, 'src/helper.ts'));

  fs.update(
    join(fixturesTargetPath, 'rstest.config.mts'),
    `import { defineConfig } from '@rstest/core';

export default defineConfig({
  browser: {
    enabled: true,
    provider: 'playwright',
    headless: ${headless},
    port: 0,
  },
  include: ['tests/**/*.test.ts'],
  setupFiles: ['./setup.ts'],
});
`,
  );

  const sharedPath = join(fixturesTargetPath, 'src/shared.ts');
  const sharedSetupPath = join(fixturesTargetPath, 'src/sharedSetup.ts');
  const unrelatedPath = join(fixturesTargetPath, 'tests/unrelated.test.ts');

  fs.create(
    sharedPath,
    `export const PAYLOAD = "${'x'.repeat(25_000)}";

export function getLabel(): string {
  return \`\${PAYLOAD.length}:v1\`;
}
`,
  );

  fs.create(
    join(fixturesTargetPath, 'src/mid.ts'),
    `import { getLabel } from './shared';

export function getMidLabel(): string {
  return \`mid:\${getLabel()}\`;
}
`,
  );

  fs.create(
    join(fixturesTargetPath, 'src/dynTarget.ts'),
    `import { getLabel } from './shared';

export function getDynamicLabel(): string {
  return \`dyn:\${getLabel()}\`;
}
`,
  );

  fs.create(
    sharedSetupPath,
    `export const SETUP_PAYLOAD = "${'s'.repeat(25_000)}";

export function getSetupLabel(): string {
  return \`\${SETUP_PAYLOAD.length}:s1\`;
}
`,
  );

  fs.update(
    join(fixturesTargetPath, 'setup.ts'),
    `import { getSetupLabel } from './src/sharedSetup';

(globalThis as { __sharedSetupLabel?: string }).__sharedSetupLabel =
  getSetupLabel();
`,
  );

  fs.create(
    join(fixturesTargetPath, 'tests/a.test.ts'),
    `import { expect, it } from '@rstest/core';
import { getLabel } from '../src/shared';
import { getSetupLabel } from '../src/sharedSetup';

it('reads shared label in a', () => {
  expect(getLabel()).toContain(':v1');
  expect(getSetupLabel()).toContain(':s1');
});
`,
  );

  fs.create(
    join(fixturesTargetPath, 'tests/b.test.ts'),
    `import { expect, it } from '@rstest/core';
import { getLabel } from '../src/shared';

it('reads shared label in b', () => {
  expect(getLabel()).toContain(':v1');
});
`,
  );

  fs.create(
    join(fixturesTargetPath, 'tests/c.test.ts'),
    `import { expect, it } from '@rstest/core';
import { getMidLabel } from '../src/mid';

it('reads transitive shared label in c', () => {
  expect(getMidLabel()).toContain(':v1');
});
`,
  );

  fs.create(
    join(fixturesTargetPath, 'tests/dyn.test.ts'),
    `import { expect, it } from '@rstest/core';

it('reads dynamically imported shared label', async () => {
  const { getDynamicLabel } = await import('../src/dynTarget');
  expect(getDynamicLabel()).toContain(':v1');
});
`,
  );

  fs.create(
    unrelatedPath,
    `import { expect, it } from '@rstest/core';

it('stays independent of shared module', () => {
  expect('unrelated:v1').toContain('unrelated');
  expect(
    (globalThis as { __sharedSetupLabel?: string }).__sharedSetupLabel,
  ).toContain(':s1');
});
`,
  );

  return { fs, sharedPath, sharedSetupPath, unrelatedPath };
};

/**
 * Run browser mode CLI with custom cwd
 */
export const runBrowserCliWithCwd = async (
  cwd: string,
  extra?: {
    command?: 'run' | 'list';
    args?: string[];
    env?: Record<string, string>;
  },
) => {
  const args = extra?.args || [];

  applyGithubActionsChrome(args);

  const result = await runRstestCli({
    command: 'rstest',
    args: [extra?.command ?? 'run', ...args],
    options: {
      nodeOptions: {
        cwd,
        env: browserCliEnv(undefined, {}, extra?.env),
      },
    },
  });
  return {
    ...result,
    expectExecSuccess: async () => {
      await result.expectExecSuccess();
      expectNoFrameworkWarnings(result.cli);
    },
  };
};
