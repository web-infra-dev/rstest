import { existsSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished } from '@rstest/core';
import { runRstestCli } from '../scripts';
import {
  runBrowserCli,
  shouldRunFirefoxBrowserTests,
  shouldRunHeadedBrowserTests,
} from './utils';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixtureDir = join(__dirname, 'fixtures/multi-browser');
const blobDir = join(fixtureDir, '.rstest-reports');
const namedScreenshotsDir = join(
  fixtureDir,
  'tests/__screenshots__/namedInstances.test.ts',
);

describe('browser mode - multi-browser launch rules', () => {
  it.runIf(shouldRunFirefoxBrowserTests)(
    'runs one file copy per browser with per-entry viewport overrides',
    async () => {
      const { expectExecSuccess, cli } = await runBrowserCli(
        'multi-browser',
        {},
      );
      await expectExecSuccess();
      // One row per (project, browser), each reported as its own
      // `<project> (<browser>)` project, and the per-entry viewport assertion
      // passed inside each real page.
      expect(cli.stdout).toMatch(
        /\[rstest \(chromium\)\].*attribution\.test\.ts/,
      );
      expect(cli.stdout).toMatch(
        /\[rstest \(firefox\)\].*attribution\.test\.ts/,
      );
      expect(cli.stdout).toMatch(/Test Files 2 passed/);
      expect(cli.stdout).toMatch(/Tests 6 passed/);
    },
    60_000,
  );

  it.runIf(shouldRunFirefoxBrowserTests)(
    'lists only the tests enabled in each browser context',
    async () => {
      const { cli, expectExecSuccess } = await runBrowserCli('multi-browser', {
        command: 'list',
        args: ['--json', '-t', 'with locale'],
      });
      await expectExecSuccess();

      const jsonStart = cli.stdout.indexOf('[\n');
      expect(JSON.parse(cli.stdout.slice(jsonStart))).toEqual([
        expect.objectContaining({
          name: 'Chromium at 820px with locale en-GB',
          project: 'rstest (chromium)',
        }),
        expect.objectContaining({
          name: 'Firefox at 900px with locale fr-FR',
          project: 'rstest (firefox)',
        }),
      ]);
    },
    60_000,
  );

  it('lists one file per browser without requiring browser binaries', async () => {
    const { cli, expectExecSuccess } = await runBrowserCli('multi-browser', {
      command: 'list',
      args: ['--filesOnly', '--json'],
      env: { PLAYWRIGHT_BROWSERS_PATH: fixtureDir },
    });
    await expectExecSuccess();

    expect(JSON.parse(cli.stdout)).toEqual([
      expect.objectContaining({
        file: expect.stringMatching(/attribution\.test\.ts$/),
        type: 'file',
        project: 'rstest (chromium)',
      }),
      expect.objectContaining({
        file: expect.stringMatching(/attribution\.test\.ts$/),
        type: 'file',
        project: 'rstest (firefox)',
      }),
    ]);
  });

  it.runIf(shouldRunFirefoxBrowserTests)(
    'filters to one browser like the CLI flag and drops the other copy',
    async () => {
      const { expectExecSuccess, cli } = await runBrowserCli('multi-browser', {
        args: ['--browser.instances=firefox'],
      });

      await expectExecSuccess();
      expect(cli.stdout).not.toMatch(/\(chromium\)/);
      expect(cli.stdout).toMatch(/Test Files 1 passed/);
    },
    60_000,
  );

  it('rejects a --browser.instances name that no browser project configures', async () => {
    const { expectExecFailed, cli } = await runBrowserCli('multi-browser', {
      args: ['--browser.instances=webkit'],
    });
    await expectExecFailed();
    expect(`${cli.stdout}\n${cli.stderr}`).toContain(
      'Browser instance "webkit" from `--browser.instances` is not configured by any selected browser project. Configured instances per project: "rstest": chromium, firefox.',
    );
  });

  it('rejects a bare browser name in browser.instances and shows the object form', async () => {
    const { expectExecFailed, cli } = await runBrowserCli('multi-browser', {
      args: ['-c', 'rstest.string-instance.config.mts'],
    });
    await expectExecFailed();
    expect(`${cli.stdout}\n${cli.stderr}`).toContain(
      'Use `{ browserName: "chromium" }` instead of "chromium" in `browser.instances`.',
    );
  });

  it('rejects v8 coverage when a non-chromium browser stays selected', async () => {
    const { expectExecFailed, cli } = await runBrowserCli('multi-browser', {
      args: ['-c', 'rstest.v8-coverage.config.mts'],
    });
    await expectExecFailed();
    expect(`${cli.stdout}\n${cli.stderr}`).toMatch(
      /Coverage provider 'v8' in browser mode requires Chromium/,
    );
  });

  it('unlocks v8 coverage once --browser.instances selects only chromium', async () => {
    // The v8 guard runs AFTER CLI browser filtering (Vitest #7306): with the
    // filter narrowing the multi-browser project to chromium, the same
    // config runs successfully and collects coverage.
    const { expectExecSuccess, cli } = await runBrowserCli('multi-browser', {
      args: [
        '-c',
        'rstest.v8-coverage.config.mts',
        '--browser.instances=chromium',
      ],
    });
    await expectExecSuccess();
    expect(cli.stdout).toMatch(/Test Files 1 passed/);
    expect(cli.stdout).not.toMatch(/\(firefox\)/);
  }, 60_000);

  it.runIf(shouldRunHeadedBrowserTests && shouldRunFirefoxBrowserTests)(
    'runs multiple headed browsers in separate container windows when --browser.headless=false',
    async () => {
      const { expectExecSuccess, cli } = await runBrowserCli('multi-browser', {
        args: ['--browser.headless=false'],
        env: { DEBUG: 'rstest' },
      });
      await expectExecSuccess();
      expect(cli.stdout).toMatch(
        /\[rstest \(chromium\)\].*attribution\.test\.ts/,
      );
      expect(cli.stdout).toMatch(
        /\[rstest \(firefox\)\].*attribution\.test\.ts/,
      );
      expect(cli.stdout).toMatch(/Test Files 2 passed/);
      expect(cli.stdout).toMatch(/Tests 6 passed/);
      expect(cli.stdout).toContain('(rstest (chromium))');
      expect(cli.stdout).toContain('(rstest (firefox))');
      expect(
        cli.log.match(/\[Browser\] launching \S+ \(headed\)/g),
      ).toHaveLength(2);
    },
    90_000,
  );

  it.runIf(shouldRunFirefoxBrowserTests)(
    'records one blob per run and merges two browsers back per browser row',
    async () => {
      onTestFinished(() => rmSync(blobDir, { recursive: true, force: true }));
      rmSync(blobDir, { recursive: true, force: true });

      const blobRun = await runBrowserCli('multi-browser', {
        args: ['--reporters=blob'],
      });
      await blobRun.expectExecSuccess();
      expect(existsSync(join(blobDir, 'blob.json'))).toBe(true);

      const merge = await runRstestCli({
        command: 'rstest',
        args: ['merge-reports', '--cleanup'],
        options: { nodeOptions: { cwd: fixtureDir } },
      });
      await merge.expectExecSuccess();
      // Merged output attributes both browser instances again.
      expect(merge.cli.stdout).toMatch(
        /\[rstest \(chromium\)\].*attribution\.test\.ts/,
      );
      expect(merge.cli.stdout).toMatch(
        /\[rstest \(firefox\)\].*attribution\.test\.ts/,
      );
      expect(merge.cli.stdout).toMatch(/Test Files 2 passed/);
    },
    120_000,
  );

  it.runIf(shouldRunFirefoxBrowserTests)(
    'preserves per-browser project names when merging separate filtered blob runs',
    async () => {
      onTestFinished(() => rmSync(blobDir, { recursive: true, force: true }));
      rmSync(blobDir, { recursive: true, force: true });

      const chromiumBlob = await runBrowserCli('multi-browser', {
        args: ['--browser.instances=chromium', '--reporters=blob'],
      });
      await chromiumBlob.expectExecSuccess();
      renameSync(join(blobDir, 'blob.json'), join(blobDir, 'blob-1-2.json'));

      const firefoxBlob = await runBrowserCli('multi-browser', {
        args: ['--browser.instances=firefox', '--reporters=blob'],
      });
      await firefoxBlob.expectExecSuccess();
      renameSync(join(blobDir, 'blob.json'), join(blobDir, 'blob-2-2.json'));

      const merge = await runRstestCli({
        command: 'rstest',
        args: ['merge-reports', '--cleanup'],
        options: { nodeOptions: { cwd: fixtureDir } },
      });
      await merge.expectExecSuccess();
      expect(merge.cli.stdout).toMatch(
        /\[rstest \(chromium\)\].*attribution\.test\.ts/,
      );
      expect(merge.cli.stdout).toMatch(
        /\[rstest \(firefox\)\].*attribution\.test\.ts/,
      );
      expect(merge.cli.stdout).toMatch(/Test Files 2 passed/);
      expect(merge.cli.stdout).toMatch(/Tests 6 passed/);
    },
    120_000,
  );

  it('runs multiple same-browser instances with custom names, shares one launch, and isolates screenshot baselines', async () => {
    onTestFinished(() =>
      rmSync(namedScreenshotsDir, { recursive: true, force: true }),
    );
    rmSync(namedScreenshotsDir, { recursive: true, force: true });

    const createBaselines = await runBrowserCli('multi-browser', {
      args: ['-c', 'rstest.named-instances.config.mts', '--update'],
      env: { DEBUG: 'rstest' },
    });
    await createBaselines.expectExecSuccess();
    expect(createBaselines.cli.stdout).toMatch(
      /\[rstest \(desktop\)\].*namedInstances\.test\.ts/,
    );
    expect(createBaselines.cli.stdout).toMatch(
      /\[rstest \(mobile\)\].*namedInstances\.test\.ts/,
    );
    expect(createBaselines.cli.stdout).toMatch(/Test Files 2 passed/);
    expect(createBaselines.cli.stdout).toMatch(/Tests 4 passed/);
    expect(
      createBaselines.cli.log.match(/\[Browser\] launching \S+ \(headless\)/g),
    ).toHaveLength(1);
    expect(
      existsSync(
        join(namedScreenshotsDir, `swatch-desktop-${process.platform}.png`),
      ),
    ).toBe(true);
    expect(
      existsSync(
        join(namedScreenshotsDir, `swatch-mobile-${process.platform}.png`),
      ),
    ).toBe(true);

    // Re-running read-only verifies desktop and mobile baselines do not collide.
    const verifyBaselines = await runBrowserCli('multi-browser', {
      args: ['-c', 'rstest.named-instances.config.mts'],
    });
    await verifyBaselines.expectExecSuccess();
    expect(verifyBaselines.cli.stdout).toMatch(/Test Files 2 passed/);
    expect(verifyBaselines.cli.stdout).toMatch(/Tests 4 passed/);
  }, 120_000);

  it('filters named instances by custom name or browserName', async () => {
    const listAll = await runBrowserCli('multi-browser', {
      command: 'list',
      args: [
        '-c',
        'rstest.named-instances.config.mts',
        '--filesOnly',
        '--json',
      ],
      env: { PLAYWRIGHT_BROWSERS_PATH: fixtureDir },
    });
    await listAll.expectExecSuccess();
    expect(JSON.parse(listAll.cli.stdout)).toEqual([
      expect.objectContaining({
        file: expect.stringMatching(/namedInstances\.test\.ts$/),
        project: 'rstest (desktop)',
      }),
      expect.objectContaining({
        file: expect.stringMatching(/namedInstances\.test\.ts$/),
        project: 'rstest (mobile)',
      }),
    ]);

    // Selecting by browserName matches every configured Chromium instance.
    const listChromium = await runBrowserCli('multi-browser', {
      command: 'list',
      args: [
        '-c',
        'rstest.named-instances.config.mts',
        '--browser.instances=chromium',
        '--filesOnly',
        '--json',
      ],
      env: { PLAYWRIGHT_BROWSERS_PATH: fixtureDir },
    });
    await listChromium.expectExecSuccess();
    expect(JSON.parse(listChromium.cli.stdout)).toEqual([
      expect.objectContaining({ project: 'rstest (desktop)' }),
      expect.objectContaining({ project: 'rstest (mobile)' }),
    ]);

    // Selecting by custom name runs only that instance and keeps its project name in blobs.
    onTestFinished(() => {
      rmSync(blobDir, { recursive: true, force: true });
      rmSync(namedScreenshotsDir, { recursive: true, force: true });
    });
    rmSync(blobDir, { recursive: true, force: true });
    rmSync(namedScreenshotsDir, { recursive: true, force: true });

    const mobileOnly = await runBrowserCli('multi-browser', {
      args: [
        '-c',
        'rstest.named-instances.config.mts',
        '--browser.instances=mobile',
        '--update',
        '--reporters=blob',
      ],
    });
    await mobileOnly.expectExecSuccess();
    expect(
      existsSync(
        join(namedScreenshotsDir, `swatch-mobile-${process.platform}.png`),
      ),
    ).toBe(true);
    expect(
      existsSync(
        join(namedScreenshotsDir, `swatch-desktop-${process.platform}.png`),
      ),
    ).toBe(false);

    const blob = JSON.parse(readFileSync(join(blobDir, 'blob.json'), 'utf8'));
    expect(blob.results).toEqual([
      expect.objectContaining({
        project: 'rstest (mobile)',
        status: 'passed',
      }),
    ]);
  }, 120_000);

  it.runIf(shouldRunHeadedBrowserTests)(
    'runs multiple named Chromium instances in separate headed container windows',
    async () => {
      onTestFinished(() =>
        rmSync(namedScreenshotsDir, { recursive: true, force: true }),
      );
      rmSync(namedScreenshotsDir, { recursive: true, force: true });

      const { expectExecSuccess, cli } = await runBrowserCli('multi-browser', {
        args: [
          '-c',
          'rstest.named-instances.config.mts',
          '--browser.headless=false',
          '--update',
        ],
      });
      await expectExecSuccess();
      expect(cli.stdout).toMatch(
        /\[rstest \(desktop\)\].*namedInstances\.test\.ts/,
      );
      expect(cli.stdout).toMatch(
        /\[rstest \(mobile\)\].*namedInstances\.test\.ts/,
      );
      expect(cli.stdout).toContain('(rstest (desktop))');
      expect(cli.stdout).toContain('(rstest (mobile))');
      expect(cli.stdout).toMatch(/Test Files 2 passed/);
      expect(cli.stdout).toMatch(/Tests 4 passed/);
    },
    90_000,
  );
});
