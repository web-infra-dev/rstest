import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@rstest/core';
import { prepareFixtures } from '../scripts';
import { BROWSER_PORTS } from './fixtures/ports';
import {
  deleteFixtureTarget,
  killCliProcessTree,
  runBrowserCli,
  runBrowserCliWithCwd,
  runBrowserWatchCliWithCwd,
  shouldRunHeadedBrowserTests,
} from './utils';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function getBailUiPage() {
  const { chromium } = await import('playwright');
  const browser = await chromium.connectOverCDP(
    `http://127.0.0.1:${BROWSER_PORTS['bail-headed-cdp']}`,
  );
  const page = browser
    .contexts()
    .flatMap((context) => context.pages())
    .find((candidate) => candidate.url().startsWith('http://localhost:'));
  if (!page) {
    throw new Error('Browser UI page is missing');
  }
  return page;
}

describe('browser mode - bail', () => {
  it('should stop running remaining files once the bail limit is reached', async () => {
    const { cli } = await runBrowserCli('bail', {
      args: ['--bail=1'],
    });

    await cli.exec;

    // Two files each contain one failing test. With `bail: 1` and a single
    // headless worker, the first file's failure must abort the run before the
    // second file runs — so only one of the two markers reaches the output.
    expect(cli.exec.exitCode).not.toBe(0);

    const combined = `${cli.stdout}\n${cli.stderr}`;
    const markersSeen = ['BAIL_MARKER_A', 'BAIL_MARKER_B'].filter((marker) =>
      combined.includes(marker),
    );
    expect(markersSeen).toHaveLength(1);
  });

  it.runIf(shouldRunHeadedBrowserTests)(
    'should stop running remaining files in headed mode once the bail limit is reached',
    async () => {
      const { cli } = await runBrowserCli('bail', {
        args: ['--bail=1', '--browser.headless=false'],
      });

      await cli.exec;

      expect(cli.exec.exitCode).not.toBe(0);

      const combined = `${cli.stdout}\n${cli.stderr}`;
      const markersSeen = ['BAIL_MARKER_A', 'BAIL_MARKER_B'].filter((marker) =>
        combined.includes(marker),
      );
      expect(markersSeen).toHaveLength(1);
      expect(cli.stdout).toContain('Test Files 1 failed | 1 skipped (2)');
      expect(cli.stdout).toContain(
        'Test run aborted due to reaching the bail limit of 1 failed test(s).',
      );
    },
    60_000,
  );

  it.runIf(shouldRunHeadedBrowserTests)(
    'should enforce intra-file bail in headed mode',
    async () => {
      const fixturesTargetPath = path.join(
        __dirname,
        'fixtures/fixtures-test-browser-headed-bail-intra',
      );
      const { fs } = await prepareFixtures({
        fixturesPath: path.join(__dirname, 'fixtures/bail'),
        fixturesTargetPath,
      });
      fs.delete(path.join(fixturesTargetPath, 'tests/b.test.ts'));
      fs.update(
        path.join(fixturesTargetPath, 'tests/a.test.ts'),
        () => `import { describe, expect, it } from '@rstest/core';

describe('headed intra-file bail', () => {
  it('first test fails', () => {
    console.log('INTRA_BAIL_FIRST');
    expect(1 + 1).toBe(3);
  });

  it('second test is skipped by bail', () => {
    console.log('INTRA_BAIL_SECOND');
    expect(1 + 1).toBe(2);
  });
});
`,
      );
      try {
        const { cli } = await runBrowserCliWithCwd(fixturesTargetPath, {
          args: ['--bail=1', '--browser.headless=false'],
        });

        await cli.exec;

        expect(cli.exec.exitCode).not.toBe(0);
        const combined = `${cli.stdout}\n${cli.stderr}`;
        expect(combined).toContain('INTRA_BAIL_FIRST');
        expect(combined).not.toContain('INTRA_BAIL_SECOND');
        // Intra-file bail elides subsequent cases (matching Node mode), so only
        // the single failing test is reported.
        expect(cli.stdout).toMatch(/Tests\s+1 failed\b/);
        expect(cli.stdout).not.toContain('passed');
        expect(cli.stdout).toContain(
          'Test run aborted due to reaching the bail limit of 1 failed test(s).',
        );
      } finally {
        await deleteFixtureTarget(fs, fixturesTargetPath);
      }
    },
    60_000,
  );

  it.runIf(shouldRunHeadedBrowserTests)(
    'should sync skipped status to browser UI and reset bail state across headed watch reruns',
    async () => {
      const fixturesTargetPath = path.join(
        __dirname,
        'fixtures/fixtures-test-browser-headed-bail-watch',
      );
      const { fs } = await prepareFixtures({
        fixturesPath: path.join(__dirname, 'fixtures/bail'),
        fixturesTargetPath,
      });

      const watchSetupSource = (shouldFail: boolean) =>
        `(globalThis as { __watchBailShouldFail?: boolean }).__watchBailShouldFail = ${shouldFail};\n`;
      const watchBailTestSource = (
        label: 'A' | 'B',
      ) => `import { describe, expect, it } from '@rstest/core';

describe('watch bail file ${label}', () => {
  it('checks shared flag', () => {
    console.log('[Runner] WATCH_BAIL_MARKER_${label}');
    expect(
      (globalThis as { __watchBailShouldFail?: boolean }).__watchBailShouldFail,
    ).toBe(false);
  });
});
`;

      const setupPath = path.join(fixturesTargetPath, 'setup.ts');
      fs.create(setupPath, watchSetupSource(true));
      fs.update(
        path.join(fixturesTargetPath, 'rstest.config.mts'),
        () => `import { defineConfig } from '@rstest/core';
import { BROWSER_PORTS, BROWSER_TEST_TIMEOUT, ciChromeEntry } from '../ports';

const chromeLaunch = ciChromeEntry().providerOptions?.launch ?? {};

export default defineConfig({
  browser: {
    enabled: true,
    provider: 'playwright',
    headless: false,
    port: 0,
    providerOptions: {
      launch: {
        ...chromeLaunch,
        args: ['--remote-debugging-port=' + BROWSER_PORTS['bail-headed-cdp']],
      },
    },
  },
  include: ['tests/**/*.test.ts'],
  setupFiles: ['./setup.ts'],
  bail: 1,
  testTimeout: BROWSER_TEST_TIMEOUT,
});
`,
      );
      fs.update(path.join(fixturesTargetPath, 'tests/a.test.ts'), () =>
        watchBailTestSource('A'),
      );
      fs.update(path.join(fixturesTargetPath, 'tests/b.test.ts'), () =>
        watchBailTestSource('B'),
      );

      const { cli } = await runBrowserWatchCliWithCwd(fixturesTargetPath, {
        selfManagedChannel: true,
      });
      try {
        await cli.waitForStdout('Waiting for file changes...');
        const page = await getBailUiPage();
        const failedTitles = page.locator(
          '[data-testid="test-file-title"][data-test-status="failed"]',
        );
        const skippedTitles = page.locator(
          '[data-testid="test-file-title"][data-test-status="skipped"]',
        );
        const passedTitles = page.locator(
          '[data-testid="test-file-title"][data-test-status="passed"]',
        );

        const assertBailedCycle = async () => {
          const combined = `${cli.stdout}\n${cli.stderr}`;
          expect(
            ['WATCH_BAIL_MARKER_A', 'WATCH_BAIL_MARKER_B'].filter((marker) =>
              combined.includes(marker),
            ),
          ).toHaveLength(1);
          expect(cli.stdout).toContain('Test Files 1 failed | 1 skipped (2)');
          expect(cli.stdout).toContain(
            'Test run aborted due to reaching the bail limit of 1 failed test(s).',
          );

          await failedTitles.first().waitFor();
          await skippedTitles.first().waitFor();
          expect(await failedTitles.count()).toBe(1);
          expect(await skippedTitles.count()).toBe(1);

          await skippedTitles.first().click();
          const runResultsText = await page
            .getByTestId('run-results')
            .innerText();
          expect(runResultsText).toMatch(/skipped/i);
          expect(runResultsText).toContain('0 tests');
          expect(
            await page.getByTestId('preview-header').innerText(),
          ).toContain('SKIP');
        };

        // Cycle 1: initial run bails after the first file fails.
        await assertBailedCycle();

        // Cycle 2: fixing the setup flag reruns both files with a fresh count.
        cli.resetStd();
        fs.update(setupPath, () => watchSetupSource(false));
        await cli.waitForStdout('Test Files 2 passed');
        await cli.waitForStdout('Waiting for file changes...');
        const cycle2Output = `${cli.stdout}\n${cli.stderr}`;
        expect(cycle2Output).toContain('WATCH_BAIL_MARKER_A');
        expect(cycle2Output).toContain('WATCH_BAIL_MARKER_B');
        expect(cli.stdout).not.toContain(
          'Test run aborted due to reaching the bail limit',
        );

        await passedTitles.nth(1).waitFor();
        expect(await passedTitles.count()).toBe(2);

        // Cycle 3: breaking the setup flag again bails in watch `runScope` and
        // replaces the skipped file's stale `passed` state in the UI.
        cli.resetStd();
        fs.update(setupPath, () => watchSetupSource(true));
        await cli.waitForStdout('Test Files 1 failed | 1 skipped (2)');
        await cli.waitForStdout(
          'Test run aborted due to reaching the bail limit of 1 failed test(s).',
        );
        await assertBailedCycle();
      } finally {
        await killCliProcessTree(cli);
        await deleteFixtureTarget(fs, fixturesTargetPath);
      }
    },
    90_000,
  );
});
