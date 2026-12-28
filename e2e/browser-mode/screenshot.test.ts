import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from '@rstest/core';
import { prepareFixtures, runRstestCli } from '../scripts';
import {
  deleteFixtureTarget,
  killCliProcessTree,
  runBrowserCliWithCwd,
  runBrowserWatchCliWithCwd,
  shouldRunHeadedBrowserTests,
} from './utils';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const parseJsonReport = (output: string) => {
  const jsonStart = output.indexOf('{');
  if (jsonStart === -1) {
    throw new Error(`Cannot find JSON report in output:\n${output}`);
  }
  return JSON.parse(output.slice(jsonStart));
};

describe.sequential('browser mode - screenshot matching', () => {
  const fixturesTargetPath = path.join(
    __dirname,
    `fixtures-test-screenshot${process.env.RSTEST_OUTPUT_MODULE !== 'false' ? '-module' : ''}`,
  );
  let fixtureDir = '';
  let fixturesFs: Awaited<ReturnType<typeof prepareFixtures>>['fs'] | undefined;
  let cliToKill:
    Awaited<ReturnType<typeof runBrowserCliWithCwd>>['cli'] | undefined;

  const runScreenshot = async (
    args: string[] = [],
    env?: Record<string, string>,
  ) => {
    const result = await runBrowserCliWithCwd(fixtureDir, {
      args: ['--browser.port=0', ...args],
      env,
    });
    cliToKill = result.cli;
    return result;
  };

  beforeEach(async () => {
    const { fs: preparedFs } = await prepareFixtures({
      fixturesPath: path.join(__dirname, 'fixtures', 'screenshot'),
      fixturesTargetPath,
    });
    fixturesFs = preparedFs;
    fixtureDir = fixturesTargetPath;
  });

  afterEach(async () => {
    const pid = cliToKill?.exec.process?.pid;
    const exitCode = cliToKill?.exec.process?.exitCode;
    if (pid && (exitCode === null || exitCode === undefined) && cliToKill) {
      await killCliProcessTree(cliToKill);
    }
    cliToKill = undefined;
    await deleteFixtureTarget(fixturesFs, fixturesTargetPath);
    fixturesFs = undefined;
  });

  it.each([
    ['project-a', '__screenshots__'],
    ['project-b', 'project-b-baselines'],
  ])('creates screenshot references for %s', async (project, directory) => {
    const screenshotRoot = path.join(fixtureDir, 'tests', directory);
    expect(fs.existsSync(screenshotRoot)).toBe(false);

    const firstRun = await runScreenshot([
      '--reporters=json',
      `--project=${project}`,
      'tests/screenshot.test.ts',
    ]);
    await firstRun.expectExecSuccess();
    expect(parseJsonReport(firstRun.cli.stdout).snapshot.added).toBe(15);

    expect(fs.readdirSync(screenshotRoot)).toHaveLength(1);
    const screenshotDir = path.join(screenshotRoot, 'screenshot.test.ts');
    const screenshotNames = fs
      .readdirSync(screenshotDir)
      .filter((name) => name.endsWith('.png'))
      .sort();
    expect(screenshotNames).toHaveLength(15);
    const viewportScreenshotName = screenshotNames.find((name) =>
      name.startsWith('viewport-'),
    );
    if (!viewportScreenshotName) {
      throw new Error('Expected the viewport screenshot reference.');
    }
    const viewportScreenshot = fs.readFileSync(
      path.join(screenshotDir, viewportScreenshotName),
    );
    expect(viewportScreenshot.readUInt32BE(20)).toBeLessThan(1800);
    const pageScreenshot = fs.readFileSync(
      path.join(
        screenshotDir,
        `matches-a-full-page-screenshot-1-chromium-${process.platform}.png`,
      ),
    );
    expect(pageScreenshot.readUInt32BE(20)).toBeGreaterThanOrEqual(1800);
    expect(
      screenshotNames.every((name) => Buffer.byteLength(name) <= 240),
    ).toBe(true);
    expect(screenshotNames).toContain(
      `assigns-separate-references-to-repeated-unnamed-screenshots-1-chromium-${process.platform}.png`,
    );
    expect(screenshotNames).toContain(
      `assigns-separate-references-to-repeated-unnamed-screenshots-2-chromium-${process.platform}.png`,
    );
    expect(
      screenshotNames.some((name) =>
        new RegExp(
          `^Header~[a-f0-9]{64}-chromium-${process.platform}\\.png$`,
        ).test(name),
      ),
    ).toBe(true);
    expect(screenshotNames).toContain(
      `header-chromium-${process.platform}.png`,
    );
    expect(screenshotNames).toContain(
      `ordinal-collision-1-chromium-${process.platform}.png`,
    );
    expect(
      screenshotNames.some((name) =>
        new RegExp(
          `^ordinal-collision-1~[a-f0-9]{64}-chromium-${process.platform}\\.png$`,
        ).test(name),
      ),
    ).toBe(true);
    const referenceName = fs
      .readdirSync(screenshotDir)
      .find((name) => name.startsWith('primary-button'));
    if (!referenceName)
      throw new Error('Expected the screenshot reference to be generated.');
    expect(referenceName).toMatch(
      new RegExp(
        `^primary-button~[a-f0-9]{64}-chromium-${process.platform}\\.png$`,
      ),
    );
    const referencePath = path.join(screenshotDir, referenceName);
    const originalReference = fs.readFileSync(referencePath);
    expect(originalReference.subarray(0, 8)).toEqual(
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    );
  });

  it.each([
    ['project-a', '__screenshots__'],
    ['project-b', 'project-b-baselines'],
  ])(
    'keeps concurrent screenshot deadlines and contexts in %s',
    async (project, directory) => {
      const result = await runScreenshot([
        '--project',
        project,
        '--reporters=json',
        'tests/concurrent-screenshot.test.ts',
      ]);
      await result.expectExecSuccess();
      const report = parseJsonReport(result.cli.stdout);
      expect(report.summary.passedTests).toBe(3);
      expect(report.snapshot.added).toBe(2);
      expect(
        fs.readdirSync(
          path.join(
            fixtureDir,
            'tests',
            directory,
            'concurrent-screenshot.test.ts',
          ),
        ),
      ).toHaveLength(2);
    },
  );

  it('keeps named and unnamed reference paths stable when earlier tests are added', async () => {
    const args = [
      '--reporters=json',
      'tests/screenshot.test.ts',
      '--testNamePattern=^(matches a locator screenshot|keeps default screenshot references stable when earlier tests are added|an unrelated earlier test)$',
    ];
    const firstRun = await runScreenshot(args);
    await firstRun.expectExecSuccess();
    expect(parseJsonReport(firstRun.cli.stdout).snapshot.added).toBe(6);
    const screenshotDirectories = [
      '__screenshots__',
      'project-b-baselines',
    ].map((directory) =>
      path.join(fixtureDir, 'tests', directory, 'screenshot.test.ts'),
    );
    const referenceNames = screenshotDirectories.map((directory) =>
      fs.readdirSync(directory).sort(),
    );
    expect(referenceNames[0]).toEqual(referenceNames[1]);

    const testPath = path.join(fixtureDir, 'tests', 'screenshot.test.ts');
    fs.writeFileSync(
      testPath,
      fs
        .readFileSync(testPath, 'utf8')
        .replace(
          "test('matches a locator screenshot'",
          "test('an unrelated earlier test', () => {});\n\ntest('matches a locator screenshot'",
        ),
    );
    const matchingRun = await runScreenshot(args);
    await matchingRun.expectExecSuccess();
    const report = parseJsonReport(matchingRun.cli.stdout);
    expect(report.summary.passedTests).toBe(6);
    expect(report.snapshot.matched).toBe(6);
    expect(report.snapshot.added).toBe(0);
    expect(
      screenshotDirectories.map((directory) =>
        fs.readdirSync(directory).sort(),
      ),
    ).toEqual(referenceNames);
  });

  it('updates mismatched screenshot references', async () => {
    const args = [
      'tests/screenshot.test.ts',
      '--testNamePattern=^matches a locator screenshot$',
    ];
    const firstRun = await runScreenshot(args);
    await firstRun.expectExecSuccess();
    const screenshotDir = path.join(
      fixtureDir,
      'tests',
      '__screenshots__',
      'screenshot.test.ts',
    );
    const referenceName = fs
      .readdirSync(screenshotDir)
      .find((name) => name.startsWith('primary-button'))!;
    const referencePath = path.join(screenshotDir, referenceName);
    const originalReference = fs.readFileSync(referencePath);
    const testPath = path.join(fixtureDir, 'tests', 'screenshot.test.ts');
    const originalTest = fs.readFileSync(testPath, 'utf8');

    const changedTest = originalTest.replace(
      'rgb(20, 80, 180)',
      'rgb(180, 40, 20)',
    );
    expect(changedTest).not.toBe(originalTest);
    fs.writeFileSync(testPath, changedTest);

    const mismatchRun = await runScreenshot(args);
    await mismatchRun.cli.exec;
    expect(mismatchRun.cli.exec.exitCode).toBe(1);
    expect(`${mismatchRun.cli.stdout}\n${mismatchRun.cli.stderr}`).toContain(
      'Screenshot does not match the stored reference',
    );
    expect(`${mismatchRun.cli.stdout}\n${mismatchRun.cli.stderr}`).toContain(
      'Actual:',
    );
    expect(`${mismatchRun.cli.stdout}\n${mismatchRun.cli.stderr}`).toContain(
      'Diff:',
    );
    expect(`${mismatchRun.cli.stdout}\n${mismatchRun.cli.stderr}`).toContain(
      'Regions:',
    );
    const failureDir = path.join(screenshotDir, '__failures__');
    expect(
      fs.readdirSync(failureDir).some((name) => name.endsWith('.actual.png')),
    ).toBe(true);
    expect(
      fs.readdirSync(failureDir).some((name) => name.endsWith('.diff.png')),
    ).toBe(true);

    const regions = path.join(
      failureDir,
      referenceName.replace(/\.png$/, '.regions.png'),
    );
    expect(fs.existsSync(regions)).toBe(true);
    const updateRun = await runScreenshot([...args, '--update']);
    await updateRun.expectExecSuccess();
    expect(fs.existsSync(regions)).toBe(false);
    expect(fs.readFileSync(referencePath)).not.toEqual(originalReference);

    const updatedMatchRun = await runScreenshot(['--reporters=json', ...args]);
    await updatedMatchRun.expectExecSuccess();
    expect(parseJsonReport(updatedMatchRun.cli.stdout).snapshot.matched).toBe(
      4,
    );
    expect(parseJsonReport(updatedMatchRun.cli.stdout).snapshot.added).toBe(0);
  });

  it('repairs corrupt references without rewriting matching PNGs', async () => {
    const args = [
      'tests/screenshot.test.ts',
      '--testNamePattern=^matches a locator screenshot$',
    ];
    const firstRun = await runScreenshot(args);
    await firstRun.expectExecSuccess();
    const references = ['__screenshots__', 'project-b-baselines'].map(
      (directory) => {
        const screenshotDir = path.join(
          fixtureDir,
          'tests',
          directory,
          'screenshot.test.ts',
        );
        const names = fs.readdirSync(screenshotDir);
        const corruptPath = path.join(
          screenshotDir,
          names.find((name) => name.startsWith('primary-button'))!,
        );
        const matchingPath = path.join(
          screenshotDir,
          names.find((name) => name.startsWith('masked-capture'))!,
        );
        return {
          corruptPath,
          matchingPath,
          original: fs.readFileSync(matchingPath),
        };
      },
    );
    for (const { corruptPath } of references) {
      fs.writeFileSync(corruptPath, 'corrupt PNG reference');
    }
    const repairRun = await runScreenshot([...args, '--update']);
    await repairRun.expectExecSuccess();
    for (const { corruptPath, matchingPath, original } of references) {
      expect(fs.readFileSync(matchingPath)).toEqual(original);
      expect(fs.readFileSync(corruptPath).subarray(0, 8)).toEqual(
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      );
    }
    const matchingRun = await runScreenshot(['--reporters=json', ...args]);
    await matchingRun.expectExecSuccess();
    expect(parseJsonReport(matchingRun.cli.stdout).snapshot.matched).toBe(4);
    expect(parseJsonReport(matchingRun.cli.stdout).snapshot.added).toBe(0);
  });

  it('captures screenshots with the test timeout disabled', async () => {
    const result = await runScreenshot([
      '--config=rstest.no-timeout.config.mts',
      '--project=project-a',
      '--reporters=json',
      'tests/screenshot.test.ts',
      '--testNamePattern=^reuses unnamed screenshot references on retry$',
    ]);
    await result.expectExecSuccess();
    expect(parseJsonReport(result.cli.stdout).snapshot.added).toBe(1);
    expect(parseJsonReport(result.cli.stdout).snapshot.matched).toBe(1);
  });

  it('reports a missing reference in CI even when the locator cannot be captured', async () => {
    const testPath = path.join(fixtureDir, 'tests', 'configured.test.ts');
    fs.writeFileSync(
      testPath,
      fs
        .readFileSync(testPath, 'utf8')
        .replace("page.locator('#pixel')", "page.locator('#absent')"),
    );
    const result = await runScreenshot(
      ['--project=project-config-resolver', 'tests/configured.test.ts'],
      { CI: 'true' },
    );
    await result.cli.exec;
    expect(result.cli.exec.exitCode).toBe(1);
    const output = `${result.cli.stdout}\n${result.cli.stderr}`;
    expect(output).toContain(
      'No screenshot reference found for "global-default"',
    );
    expect(output).toContain('global-default.png');
    expect(fs.existsSync(path.join(fixtureDir, 'custom-paths'))).toBe(false);
  });

  it('rejects invalid options before creating a reference', async () => {
    const invalidTestPath = path.join(
      fixtureDir,
      'tests',
      'invalid-options.test.ts',
    );
    fs.writeFileSync(
      invalidTestPath,
      `import { page } from '@rstest/browser';
import { expect, test } from '@rstest/core';

test('rejects invalid screenshot options', async () => {
  document.body.innerHTML = '<button>Save</button>';
  await expect(page.getByRole('button', { name: 'Save' })).toMatchScreenshot({
    threshold: 2,
  });
});

test('rejects a short screenshot stability timeout', async () => {
  document.body.innerHTML = '<button>Save</button>';
  await expect(page.getByRole('button', { name: 'Save' })).toMatchScreenshot(
    'short-stability-timeout',
    { stabilityTimeout: 50 },
  );
});
`,
    );

    const result = await runScreenshot(['tests/invalid-options.test.ts']);
    await result.cli.exec;
    expect(result.cli.exec.exitCode).toBe(1);
    expect(`${result.cli.stdout}\n${result.cli.stderr}`).toContain(
      'threshold must be between 0 and 1',
    );
    expect(`${result.cli.stdout}\n${result.cli.stderr}`).toContain(
      'stabilityTimeout must be 0 or at least 100ms',
    );
    expect(
      fs.existsSync(path.join(fixtureDir, 'tests', '__screenshots__')),
    ).toBe(false);
  });

  it('saves a PNG for a failed test', async () => {
    const result = await runScreenshot(['tests/failure.test.ts']);
    await result.cli.exec;
    expect(result.cli.exec.exitCode).not.toBe(0);
    expect(`${result.cli.stdout}\n${result.cli.stderr}`).toContain(
      'captures the failed page state',
    );
    expect(`${result.cli.stdout}\n${result.cli.stderr}`).toContain(
      'expected true to be false',
    );

    const screenshotPath = fs
      .readdirSync(fixtureDir, { recursive: true })
      .map((entry) => path.join(fixtureDir, entry.toString()))
      .find((entry) =>
        /^captures-the-failed-page-state-\d{8}-\d{6}\.png$/.test(
          path.basename(entry),
        ),
      );
    expect(screenshotPath).toBeDefined();
    if (!screenshotPath)
      throw new Error('Failed-test screenshot was not saved.');
    expect(fs.readFileSync(screenshotPath).subarray(0, 8)).toEqual(
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    );
  });

  it('keeps failed screenshots separate for projects sharing a root', async () => {
    fs.writeFileSync(
      path.join(fixtureDir, 'rstest.shared-root-projects.config.mts'),
      `import { defineConfig } from '@rstest/core';

const browser = {
  enabled: true,
  provider: 'playwright',
  headless: true,
} as const;

export default defineConfig({
  projects: [
    { name: 'project-a', include: ['tests/shared-failure.test.ts'], browser },
    { name: 'project-b', include: ['tests/shared-failure.test.ts'], browser },
  ],
});
`,
    );
    fs.writeFileSync(
      path.join(fixtureDir, 'tests/shared-failure.test.ts'),
      `import { expect, test } from '@rstest/core';

test('fails in both projects', () => {
  expect(true).toBe(false);
});
`,
    );

    const result = await runScreenshot([
      '--config=rstest.shared-root-projects.config.mts',
    ]);
    await result.cli.exec;
    expect(result.cli.exec.exitCode).not.toBe(0);
    const screenshotRoot = path.join(fixtureDir, '.rstest', 'screenshots');
    const projectDirectories = fs.readdirSync(screenshotRoot);
    expect(projectDirectories).toHaveLength(2);
    for (const directory of projectDirectories) {
      expect(
        fs
          .readdirSync(path.join(screenshotRoot, directory))
          .filter((name) => name.endsWith('.png')),
      ).toHaveLength(1);
    }
  });

  it('overrides failure screenshot cleanup from the CLI', async () => {
    const args = ['--project=project-a', 'tests/failure.test.ts'];

    const first = await runScreenshot([
      ...args,
      '--browser.screenshotFailures.clean',
      'false',
    ]);
    await first.cli.exec;
    const screenshots = () =>
      fs
        .readdirSync(path.join(fixtureDir, '.rstest', 'screenshots'), {
          recursive: true,
          encoding: 'utf8',
        })
        .filter((entry) => entry.endsWith('.png'));
    expect(first.cli.exec.exitCode).toBe(1);
    const original = screenshots();
    expect(original).toHaveLength(1);

    const second = await runScreenshot([
      ...args,
      '--browser.screenshotFailures.clean=true',
      '--browser.screenshotFailures.clean=false',
    ]);
    await second.cli.exec;
    expect(second.cli.exec.exitCode).toBe(1);
    expect(screenshots()).toHaveLength(2);
    expect(screenshots()).toContain(original[0]);

    const clean = await runScreenshot([
      ...args,
      '--browser.screenshotFailures.clean=true',
    ]);
    await clean.cli.exec;
    expect(clean.cli.exec.exitCode).toBe(1);
    expect(screenshots()).toHaveLength(1);
  });

  it('can disable failed-test screenshots', async () => {
    const result = await runScreenshot([
      '--browser.screenshotFailures=false',
      'tests/failure.test.ts',
    ]);
    await result.cli.exec;
    expect(result.cli.exec.exitCode).not.toBe(0);
    expect(`${result.cli.stdout}\n${result.cli.stderr}`).toContain(
      'captures the failed page state',
    );
    expect(`${result.cli.stdout}\n${result.cli.stderr}`).toContain(
      'expected true to be false',
    );
    expect(
      fs
        .readdirSync(fixtureDir, { recursive: true })
        .some((entry) => entry.toString().endsWith('.png')),
    ).toBe(false);
  });

  it.each([
    { outcome: 'passes', retries: 2, exitCode: 0 },
    { outcome: 'fails', retries: 1, exitCode: 1 },
  ])(
    'keeps each failed attempt when the last retry $outcome',
    async ({ retries, exitCode }) => {
      const result = await runScreenshot([
        '--project=project-a',
        `--retry=${retries}`,
        'tests/retry-pass.test.ts',
      ]);
      await result.cli.exec;
      expect(result.cli.exec.exitCode).toBe(exitCode);
      const directory = path.join(fixtureDir, '.rstest', 'screenshots');
      const screenshots = fs
        .readdirSync(directory, { recursive: true, encoding: 'utf8' })
        .filter((name) => name.endsWith('.png'));
      expect(screenshots).toHaveLength(2);
      const [first, second] = screenshots.map((name) => {
        const filepath = path.join(directory, name);
        expect(result.cli.stdout).toContain(path.basename(name));
        return fs.readFileSync(filepath);
      });
      expect(first).not.toEqual(second);
    },
  );

  it('keeps the failed attempt when a retry skips', async () => {
    const result = await runScreenshot([
      '--project=project-a',
      '--retry=1',
      'tests/retry-skip.test.ts',
    ]);
    await result.cli.exec;
    expect(result.cli.exec.exitCode).toBe(0);
    expect(`${result.cli.stdout}\n${result.cli.stderr}`).toContain('skipped');
    expect(
      fs
        .readdirSync(fixtureDir, { recursive: true })
        .filter((entry) => entry.toString().endsWith('.png')),
    ).toHaveLength(1);
  });

  it('preserves failure screenshots across runs with clean disabled', async () => {
    const args = [
      '--config=rstest.keep-failures.config.mts',
      'tests/failure.test.ts',
    ];
    const listScreenshots = () =>
      fs
        .readdirSync(fixtureDir, { recursive: true, encoding: 'utf8' })
        .filter((name) => name.endsWith('.png'));

    const first = await runScreenshot(args, {
      RSTEST_TEST_CAPTURE_TIME: '2026-11-27T10:02:45.087Z',
    });
    await first.cli.exec;
    expect(first.cli.exec.exitCode).toBe(1);
    const original = listScreenshots();
    expect(original).toHaveLength(1);
    expect(path.basename(original[0]!)).toBe(
      'captures-the-failed-page-state-20261127-100245.png',
    );
    const originalPath = path.join(fixtureDir, original[0]!);
    const originalImage = fs.readFileSync(originalPath);
    const testPath = path.join(fixtureDir, 'tests', 'failure.test.ts');
    const source = fs.readFileSync(testPath, 'utf8');
    fs.writeFileSync(
      testPath,
      source.replace('screenshot marker', 'second run'),
    );

    const second = await runScreenshot(args, {
      RSTEST_TEST_CAPTURE_TIME: '2026-11-27T10:02:45.999Z',
    });
    await second.cli.exec;
    expect(second.cli.exec.exitCode).toBe(1);
    const screenshots = listScreenshots();
    expect(screenshots).toHaveLength(2);
    expect(fs.readFileSync(originalPath)).toEqual(originalImage);
    const secondPath = original[0]!.replace(/\.png$/, '-2.png');
    expect(screenshots).toContain(secondPath);
    expect(fs.readFileSync(path.join(fixtureDir, secondPath))).not.toEqual(
      originalImage,
    );

    fs.writeFileSync(testPath, source.replace('toBe(false)', 'toBe(true)'));
    for (const [override, expected] of [
      [{}, screenshots],
      [{ clean: true }, []],
    ] as const) {
      const run = await runRstestCli({
        command: 'node',
        args: ['run-with-screenshot-options.mjs', JSON.stringify(override)],
        options: { nodeOptions: { cwd: fixtureDir } },
      });
      await run.expectExecSuccess();
      expect(listScreenshots().sort()).toEqual([...expected].sort());
    }
  });

  it('reports failure and flaky screenshots as attachments in md and json reporters without stdout screenshot logs', async () => {
    const mdFailed = await runScreenshot([
      '--project=project-a',
      '--reporters=md',
      'tests/failure.test.ts',
    ]);
    await mdFailed.cli.exec;
    expect(mdFailed.cli.exec.exitCode).toBe(1);
    expect(mdFailed.cli.stdout).not.toContain(
      'Saved failed browser test screenshot:',
    );
    const detailsMatch = mdFailed.cli.stdout.match(
      /details:\n\n```json\n([\s\S]*?)\n```/,
    );
    expect(detailsMatch).toBeTruthy();
    const details = JSON.parse(detailsMatch![1]!);
    expect(details.attachments).toEqual([
      {
        name: 'screenshot',
        path: expect.stringMatching(
          /^\.rstest\/screenshots\/failure\.test\.ts-[0-9a-f]+\/captures-the-failed-page-state-.*\.png$/,
        ),
        contentType: 'image/png',
      },
    ]);
    expect(
      fs.existsSync(path.join(fixtureDir, details.attachments[0].path)),
    ).toBe(true);

    const jsonFailed = await runScreenshot([
      '--project=project-a',
      '--reporters=json',
      'tests/failure.test.ts',
    ]);
    await jsonFailed.cli.exec;
    expect(jsonFailed.cli.exec.exitCode).toBe(1);
    expect(jsonFailed.cli.stdout).not.toContain(
      'Saved failed browser test screenshot:',
    );
    const jsonStart = jsonFailed.cli.stdout.indexOf('{');
    const jsonReport = JSON.parse(jsonFailed.cli.stdout.slice(jsonStart));
    expect(jsonReport.tests[0].attachments).toEqual([
      {
        name: 'screenshot',
        path: expect.stringMatching(
          /^\.rstest\/screenshots\/failure\.test\.ts-[0-9a-f]+\/captures-the-failed-page-state-.*\.png$/,
        ),
        contentType: 'image/png',
      },
    ]);
    expect(jsonReport.files[0].results[0].attachments).toEqual(
      jsonReport.tests[0].attachments,
    );

    const mdFlaky = await runScreenshot([
      '--project=project-a',
      '--retry=2',
      '--reporters=md',
      'tests/retry-pass.test.ts',
    ]);
    await mdFlaky.cli.exec;
    expect(mdFlaky.cli.exec.exitCode).toBe(0);
    expect(mdFlaky.cli.stdout).not.toContain(
      'Saved failed browser test screenshot:',
    );
    const flakyAttachmentsLine = mdFlaky.cli.stdout
      .split('\n')
      .find((line) => line.startsWith('  - attachments: '));
    expect(flakyAttachmentsLine).toMatch(
      /^ {2}- attachments: screenshot: `\.rstest\/screenshots\/.+\.png`, screenshot \(Retry x1\): `\.rstest\/screenshots\/.+\.png`$/,
    );
    const flakyPaths = Array.from(
      flakyAttachmentsLine!.matchAll(/`([^`]+)`/g),
      (match) => match[1]!,
    );
    expect(flakyPaths).toHaveLength(2);
    for (const screenshotPath of flakyPaths) {
      expect(fs.existsSync(path.join(fixtureDir, screenshotPath))).toBe(true);
    }
  });

  it('skips duplicate failure screenshots for toMatchScreenshot mismatches while capturing non-mismatch and combined failures', async () => {
    const testPath = path.join(fixtureDir, 'tests/mismatch-failure.test.ts');
    const writeTest = (color: string) => {
      fs.writeFileSync(
        testPath,
        `import { page } from '@rstest/browser';
import { expect, it } from '@rstest/core';

const renderBox = (bg: string) => {
  document.body.innerHTML = \`<div id="box" style="width:80px;height:80px;background:\${bg}"></div>\`;
};

it('pixel mismatch', async () => {
  renderBox('${color}');
  await expect(page.locator('#box')).toMatchScreenshot('mismatch-box');
});

it('missing reference', async () => {
  renderBox('${color}');
  await expect(page.locator('#box')).toMatchScreenshot('missing-box');
});

it('invalid screenshot option', async () => {
  renderBox('${color}');
  await expect(page.locator('#box')).toMatchScreenshot('mismatch-box', {
    stabilityTimeout: 50,
  });
});

it('soft mismatch plus assertion', async () => {
  renderBox('${color}');
  await expect.soft(page.locator('#box')).toMatchScreenshot('mismatch-box');
  expect(1).toBe(2);
});

it('mismatch plus teardown failure', async ({ onTestFinished }) => {
  renderBox('${color}');
  onTestFinished(() => {
    throw new Error('teardown failed');
  });
  await expect(page.locator('#box')).toMatchScreenshot('mismatch-box');
});
`,
      );
    };

    writeTest('rgb(20, 80, 180)');
    const baselineRun = await runScreenshot([
      '--project=project-a',
      'tests/mismatch-failure.test.ts',
      '--testNamePattern=^pixel mismatch$',
    ]);
    await baselineRun.expectExecSuccess();

    writeTest('rgb(180, 40, 20)');
    const mismatchRun = await runScreenshot(
      [
        '--project=project-a',
        '--reporters=json',
        'tests/mismatch-failure.test.ts',
      ],
      { CI: 'true' },
    );
    await mismatchRun.cli.exec;
    expect(mismatchRun.cli.exec.exitCode).toBe(1);

    const report = parseJsonReport(mismatchRun.cli.stdout) as {
      tests: Array<{
        name: string;
        status: string;
        errors?: Array<{ name?: string; message: string }>;
        attachments?: Array<{
          name: string;
          path: string;
          contentType?: string;
        }>;
      }>;
    };
    const byName = new Map(report.tests.map((test) => [test.name, test]));

    expect(byName.get('pixel mismatch')?.errors?.[0]?.name).toBe(
      'ScreenshotMismatchError',
    );
    expect(byName.get('pixel mismatch')?.attachments).toBeUndefined();

    expect(byName.get('missing reference')?.errors?.[0]?.name).toBe(
      'ScreenshotMismatchError',
    );
    expect(byName.get('missing reference')?.attachments).toBeUndefined();

    const expectFailureScreenshot = (
      entry: (typeof report.tests)[number] | undefined,
    ) => {
      expect(entry?.attachments).toEqual([
        {
          name: 'screenshot',
          path: expect.stringMatching(/^\.rstest\/screenshots\/.+\.png$/),
          contentType: 'image/png',
        },
      ]);
      expect(
        fs.existsSync(path.join(fixtureDir, entry!.attachments![0]!.path)),
      ).toBe(true);
    };

    const invalidOption = byName.get('invalid screenshot option');
    expect(invalidOption?.errors?.[0]?.message).toContain(
      'stabilityTimeout must be 0 or at least 100ms',
    );
    expectFailureScreenshot(invalidOption);

    const combined = byName.get('soft mismatch plus assertion');
    expect(combined?.errors).toHaveLength(2);
    expect(combined?.errors?.[0]?.name).toBe('ScreenshotMismatchError');
    expectFailureScreenshot(combined);

    const teardownFailure = byName.get('mismatch plus teardown failure');
    expect(teardownFailure?.errors).toHaveLength(2);
    expect(teardownFailure?.errors?.[0]?.name).toBe('ScreenshotMismatchError');
    expect(teardownFailure?.errors?.[1]?.message).toContain('teardown failed');
    expectFailureScreenshot(teardownFailure);

    const failureScreenshotFiles = fs
      .readdirSync(path.join(fixtureDir, '.rstest', 'screenshots'), {
        recursive: true,
      })
      .map((entry) => entry.toString())
      .filter((entry) => entry.endsWith('.png'));
    expect(failureScreenshotFiles).toHaveLength(3);
  });

  it.each([
    {
      policy: 'removes',
      selection: '--project=project-a',
      afterEdit: 1,
      afterRename: 0,
    },
    {
      policy: 'preserves',
      selection: '--config=rstest.keep-failures.config.mts',
      afterEdit: 2,
      afterRename: 2,
    },
  ])(
    '$policy stale screenshots when test and file identities change',
    async ({ selection, afterEdit, afterRename }) => {
      const result = await runBrowserWatchCliWithCwd(fixtureDir, {
        args: ['--browser.port=0', selection, 'tests/failure.test.ts'],
      });
      cliToKill = result.cli;
      const getFailureScreenshots = () =>
        fs
          .readdirSync(fixtureDir, { recursive: true })
          .map((entry) => entry.toString())
          .filter((entry) => entry.endsWith('.png'));

      try {
        await result.cli.waitForStdout('Attachment [screenshot]:');
        await result.cli.waitForStdout('Waiting for file changes...');
        expect(getFailureScreenshots()).toHaveLength(1);

        result.cli.resetStd();
        const testPath = path.join(fixtureDir, 'tests/failure.test.ts');
        fs.writeFileSync(
          testPath,
          fs
            .readFileSync(testPath, 'utf8')
            .replace(
              'captures the failed page state',
              'renamed failed page state',
            ),
        );

        await result.cli.waitForStdout('Re-running 1 affected test file(s)');
        await result.cli.waitForStdout('Attachment [screenshot]:');
        await result.cli.waitForStdout('Waiting for file changes...');
        expect(getFailureScreenshots()).toHaveLength(afterEdit);
        expect(
          getFailureScreenshots().some((name) =>
            name.includes('renamed-failed-page-state'),
          ),
        ).toBe(true);

        result.cli.resetStd();
        const renamedTestPath = path.join(
          fixtureDir,
          'tests/failure-renamed.test.ts',
        );
        fs.renameSync(testPath, renamedTestPath);
        await result.cli.waitForStdout(
          'No browser test files remain after update.',
        );
        await result.cli.waitForStdout('Waiting for file changes...');
        expect(getFailureScreenshots()).toHaveLength(afterRename);
      } finally {
        await killCliProcessTree(result.cli);
      }
    },
    60_000,
  );

  it('saves a screenshot when teardown fails', async () => {
    const result = await runScreenshot(['tests/teardown-failure.test.ts']);
    await result.cli.exec;
    expect(result.cli.exec.exitCode).not.toBe(0);
    expect(`${result.cli.stdout}\n${result.cli.stderr}`).toContain(
      'fails in afterEach',
    );
    expect(
      fs
        .readdirSync(fixtureDir, { recursive: true })
        .some((entry) =>
          /^fails-in-afterEach-\d{8}-\d{6}\.png$/.test(
            path.basename(entry.toString()),
          ),
        ),
    ).toBe(true);
  });

  it('keeps references distinct across source files and normalized names', async () => {
    fs.writeFileSync(
      path.join(fixtureDir, 'rstest.shared-screenshots.config.mts'),
      `import path from 'node:path';
import { defineConfig } from '@rstest/core';

export default defineConfig({
  browser: {
    enabled: true,
    provider: 'playwright',
    headless: true,
    expect: {
      toMatchScreenshot: {
        screenshotDirectory: path.join(import.meta.dirname, 'shared-screenshots'),
      },
    },
  },
  include: ['tests/a/example.test.ts', 'tests/b/example.test.ts'],
});
`,
    );
    for (const sourceDirectory of ['a', 'b']) {
      const sourcePath = path.join(fixtureDir, 'tests', sourceDirectory);
      fs.mkdirSync(sourcePath, { recursive: true });
      fs.writeFileSync(
        path.join(sourcePath, 'example.test.ts'),
        `import { page } from '@rstest/browser';
import { expect, test } from '@rstest/core';

test('captures a shared name', async () => {
  document.body.innerHTML = '<button>Save</button>';
  const button = page.getByRole('button', { name: 'Save' });
  await expect(button).toMatchScreenshot('header');
  await expect(button).toMatchScreenshot('./header');
});
`,
      );
    }

    const firstRun = await runScreenshot([
      '--config=rstest.shared-screenshots.config.mts',
    ]);
    await firstRun.expectExecSuccess();
    const projectDirectories = fs.readdirSync(
      path.join(fixtureDir, 'shared-screenshots', '__projects__'),
    );
    expect(projectDirectories).toHaveLength(1);
    for (const sourceDirectory of ['a', 'b']) {
      const directory = path.join(
        fixtureDir,
        'shared-screenshots',
        '__projects__',
        projectDirectories[0]!,
        'tests',
        sourceDirectory,
        'example.test.ts',
      );
      expect(
        fs.readdirSync(directory).filter((name) => name.endsWith('.png')),
      ).toHaveLength(2);
    }

    const secondRun = await runScreenshot([
      '--config=rstest.shared-screenshots.config.mts',
    ]);
    await secondRun.expectExecSuccess();

    const relocatedFixture = fs.mkdtempSync(
      path.join(__dirname, 'fixtures-test-screenshot-relocated-'),
    );
    try {
      fs.cpSync(
        path.join(fixtureDir, 'rstest.shared-screenshots.config.mts'),
        path.join(relocatedFixture, 'rstest.shared-screenshots.config.mts'),
      );
      fs.cpSync(
        path.join(fixtureDir, 'tests'),
        path.join(relocatedFixture, 'tests'),
        { recursive: true },
      );
      fs.cpSync(
        path.join(fixtureDir, 'shared-screenshots'),
        path.join(relocatedFixture, 'shared-screenshots'),
        { recursive: true },
      );
      const relocatedRun = await runBrowserCliWithCwd(relocatedFixture, {
        args: [
          '--browser.port=0',
          '--reporters=json',
          '--config=rstest.shared-screenshots.config.mts',
        ],
      });
      cliToKill = relocatedRun.cli;
      await relocatedRun.expectExecSuccess();
      expect(parseJsonReport(relocatedRun.cli.stdout).snapshot.added).toBe(0);
    } finally {
      fs.rmSync(relocatedFixture, { recursive: true, force: true });
    }
  }, 120_000);

  it('keeps custom resolver ordinals compatible for unnamed assertions', async () => {
    fs.writeFileSync(
      path.join(fixtureDir, 'rstest.resolver-ordinals.config.mts'),
      `import path from 'node:path';
import { defineConfig } from '@rstest/core';

export default defineConfig({
  browser: {
    enabled: true,
    provider: 'playwright',
    headless: true,
    expect: {
      toMatchScreenshot: {
        resolveScreenshotPath: ({ screenshotAssertionOrdinal }) =>
          path.join('resolver-references', \`reference-\${screenshotAssertionOrdinal ?? 'first'}.png\`),
      },
    },
  },
  include: ['tests/resolver-ordinals.test.ts'],
});
`,
    );
    fs.writeFileSync(
      path.join(fixtureDir, 'tests', 'resolver-ordinals.test.ts'),
      `import { page } from '@rstest/browser';
import { expect, test } from '@rstest/core';

test('captures two unnamed screenshots', async () => {
  document.body.innerHTML = '<button>Save</button>';
  const button = page.getByRole('button', { name: 'Save' });
  await expect(button).toMatchScreenshot();
  await expect(button).toMatchScreenshot();
});
`,
    );

    const args = ['--config=rstest.resolver-ordinals.config.mts'];
    const firstRun = await runScreenshot(args);
    await firstRun.expectExecSuccess();
    expect(
      fs.readdirSync(path.join(fixtureDir, 'resolver-references')),
    ).toEqual(['reference-2.png', 'reference-first.png']);
    const secondRun = await runScreenshot(args);
    await secondRun.expectExecSuccess();
  }, 120_000);

  it('stores references outside the test file when the directory is dot', async () => {
    const configPath = path.join(
      fixtureDir,
      'rstest.dot-screenshots.config.mts',
    );
    const dotConfig = `import { defineConfig } from '@rstest/core';

export default defineConfig({
  browser: {
    enabled: true,
    provider: 'playwright',
    headless: true,
    expect: {
      toMatchScreenshot: { screenshotDirectory: '.' },
    },
  },
  include: ['tests/dot-directory.test.ts'],
});
`;
    fs.writeFileSync(configPath, dotConfig);
    const testPath = path.join(fixtureDir, 'tests', 'dot-directory.test.ts');
    fs.writeFileSync(
      testPath,
      `import { page } from '@rstest/browser';
import { expect, test } from '@rstest/core';

test('captures a screenshot', async () => {
  document.body.innerHTML = '<button>Save</button>';
  await expect(page.getByRole('button', { name: 'Save' })).toMatchScreenshot();
});
`,
    );

    const args = ['--config=rstest.dot-screenshots.config.mts'];
    const firstRun = await runScreenshot(args);
    await firstRun.expectExecSuccess();
    expect(fs.statSync(testPath).isFile()).toBe(true);
    expect(
      fs.readdirSync(
        path.join(
          fixtureDir,
          'tests',
          '__screenshots__',
          'dot-directory.test.ts',
        ),
      ),
    ).toEqual([`captures-a-screenshot-1-chromium-${process.platform}.png`]);
    const secondRun = await runScreenshot(args);
    await secondRun.expectExecSuccess();
    fs.writeFileSync(
      configPath,
      dotConfig
        .replace(
          "import { defineConfig } from '@rstest/core';",
          "import path from 'node:path';\nimport { defineConfig } from '@rstest/core';",
        )
        .replace(
          "screenshotDirectory: '.'",
          "screenshotDirectory: path.join(import.meta.dirname, 'tests')",
        ),
    );
    const absoluteRun = await runScreenshot(['--reporters=json', ...args]);
    await absoluteRun.expectExecSuccess();
    expect(parseJsonReport(absoluteRun.cli.stdout).snapshot.added).toBe(0);
    expect(fs.existsSync(path.join(fixtureDir, 'tests', '__projects__'))).toBe(
      false,
    );
  }, 120_000);

  it('uses global matcher defaults and screenshot path configuration', async () => {
    const testPath = path.join(fixtureDir, 'tests', 'configured.test.ts');
    const originalTest = fs.readFileSync(testPath, 'utf8');
    const firstRun = await runScreenshot([
      '--update',
      'tests/configured.test.ts',
    ]);
    await firstRun.expectExecSuccess();

    const customBaselineRoot = path.join(
      fixtureDir,
      'tests',
      'custom-baselines',
      'configured.test.ts',
    );
    const directoryReference = fs
      .readdirSync(customBaselineRoot)
      .find((name) =>
        new RegExp(
          `^global-default~[a-f0-9]{64}-chromium-${process.platform}\\.png$`,
        ).test(name),
      );
    const resolverReference = path.join(
      fixtureDir,
      'custom-paths',
      'project-config-resolver',
      'configured.test.ts',
      'global-default.png',
    );
    expect(directoryReference).toBeDefined();
    expect(fs.existsSync(resolverReference)).toBe(true);

    const changedTest = originalTest.replace(
      'rgb(10, 20, 30)',
      'rgb(180, 40, 20)',
    );
    fs.writeFileSync(
      testPath,
      changedTest.replace('id="pixel"', 'id="pixel" data-animate'),
    );
    const globalThresholdRun = await runScreenshot([
      'tests/configured.test.ts',
    ]);
    await globalThresholdRun.expectExecSuccess();

    // Only the original pixel changes between captures. The border changes
    // the dimensions relative to the reference.
    fs.writeFileSync(
      testPath,
      changedTest.replace(
        'id="pixel" style="',
        'id="pixel" data-animate style="border-left: 1px solid black; ',
      ),
    );
    const resizedRun = await runScreenshot([
      '--project=project-config-resolver',
      'tests/configured.test.ts',
    ]);
    await resizedRun.cli.exec;
    expect(resizedRun.cli.exec.exitCode).toBe(1);
    expect(`${resizedRun.cli.stdout}\n${resizedRun.cli.stderr}`).toContain(
      'Screenshot dimensions differ',
    );

    fs.writeFileSync(
      testPath,
      changedTest.replace(
        ").toMatchScreenshot('global-default');",
        ").toMatchScreenshot('global-default', { maxDiffPixels: 0 });",
      ),
    );
    const overrideRun = await runScreenshot(['tests/configured.test.ts']);
    await overrideRun.cli.exec;
    expect(overrideRun.cli.exec.exitCode).toBe(1);
    expect(`${overrideRun.cli.stdout}\n${overrideRun.cli.stderr}`).toContain(
      'Screenshot does not match the stored reference',
    );
  }, 120_000);

  it.runIf(shouldRunHeadedBrowserTests).each([
    ['project-a', '__screenshots__'],
    ['project-b', 'project-b-baselines'],
  ])(
    'routes headed screenshots to the %s iframe',
    async (project, directory) => {
      const screenshotTestPath = path.join(
        fixtureDir,
        'tests',
        'screenshot.test.ts',
      );
      const originalTest = fs.readFileSync(screenshotTestPath, 'utf8');
      const headedTest = originalTest.replace(
        "toMatchScreenshot('viewport', {",
        "toMatchScreenshot('headed-viewport', {",
      );
      expect(headedTest).not.toBe(originalTest);
      fs.writeFileSync(screenshotTestPath, headedTest);
      const headedRun = await runScreenshot([
        '--config=rstest.headed.config.mts',
        '--project',
        project,
        '--reporters=json',
        'tests/screenshot.test.ts',
        '--testNamePattern=^(matches a locator screenshot|matches a full page screenshot)$',
      ]);
      await headedRun.expectExecSuccess();
      const report = parseJsonReport(headedRun.cli.stdout);
      expect(report.summary.passedTests).toBe(2);
      expect(report.snapshot.added).toBe(4);

      const screenshotDir = path.join(
        fixtureDir,
        'tests',
        directory,
        'screenshot.test.ts',
      );
      const screenshotNames = fs.readdirSync(screenshotDir);
      expect(screenshotNames).toHaveLength(4);
      const viewportScreenshotName = screenshotNames.find((name) =>
        name.startsWith('headed-viewport~'),
      );
      if (!viewportScreenshotName) {
        throw new Error('Expected the headed viewport screenshot reference.');
      }
      const viewportScreenshot = fs.readFileSync(
        path.join(screenshotDir, viewportScreenshotName),
      );
      expect(viewportScreenshot.readUInt32BE(16)).toBeGreaterThan(0);
      expect(viewportScreenshot.readUInt32BE(20)).toBeGreaterThan(0);
    },
  );

  it.runIf(shouldRunHeadedBrowserTests)(
    'includes horizontal overflow in headed full-page captures',
    async () => {
      const screenshotTestPath = path.join(
        fixtureDir,
        'tests',
        'screenshot.test.ts',
      );
      const originalTest = fs.readFileSync(screenshotTestPath, 'utf8');
      const regressionTest = [
        "test('captures a full page with horizontal overflow', async () => {",
        '  document.body.innerHTML = \'<main style="width: 1600px; height: 1200px"></main>\';',
        "  await expect(page).toMatchScreenshot('wide-full-page', { fullPage: true });",
        '});',
        "test('captures the full page after applying screenshot styles', async () => {",
        '  document.body.innerHTML = \'<main style="width: 400px; height: 100px"></main>\';',
        "  await expect(page).toMatchScreenshot('styled-full-page', { fullPage: true, style: 'body { min-height: 2000px !important; }' });",
        '});',
        "test('captures content added during full-page stability checks', async () => {",
        '  document.body.innerHTML = \'<main style="height: 100px"></main>\';',
        "  setTimeout(() => document.body.insertAdjacentHTML('beforeend', '<section style=\"height: 2000px\"></section>'), 25);",
        "  await expect(page).toMatchScreenshot('async-full-page', { fullPage: true });",
        '});',
      ].join('\n');
      fs.writeFileSync(
        screenshotTestPath,
        `${originalTest}\n${regressionTest}\n`,
      );

      const headedRun = await runScreenshot([
        '--config=rstest.headed.config.mts',
        '--project',
        'project-a',
        'tests/screenshot.test.ts',
        '--testNamePattern=^captures (a full page with horizontal overflow|the full page after applying screenshot styles|content added during full-page stability checks)$',
        '--reporters=json',
      ]);
      await headedRun.expectExecSuccess();
      const report = parseJsonReport(headedRun.cli.stdout);
      expect(report.summary.passedTests).toBe(3);
      expect(report.snapshot.added).toBe(3);

      const screenshotRoot = path.join(fixtureDir, 'tests', '__screenshots__');
      const screenshotDir = path.join(screenshotRoot, 'screenshot.test.ts');
      const wideScreenshot = fs
        .readdirSync(screenshotDir)
        .find((name) => name.startsWith('wide-full-page~'));
      if (!wideScreenshot) {
        throw new Error('Expected the wide full-page screenshot reference.');
      }
      const wideScreenshotBuffer = fs.readFileSync(
        path.join(screenshotDir, wideScreenshot),
      );
      expect(wideScreenshotBuffer.readUInt32BE(16)).toBeGreaterThan(1500);
      expect(wideScreenshotBuffer.readUInt32BE(20)).toBeGreaterThan(1000);
      const styledScreenshot = fs
        .readdirSync(screenshotDir)
        .find((name) => name.startsWith('styled-full-page~'));
      if (!styledScreenshot) {
        throw new Error('Expected the styled full-page screenshot reference.');
      }
      const styledScreenshotBuffer = fs.readFileSync(
        path.join(screenshotDir, styledScreenshot),
      );
      expect(styledScreenshotBuffer.readUInt32BE(20)).toBeGreaterThan(1900);
      const asyncScreenshot = fs
        .readdirSync(screenshotDir)
        .find((name) => name.startsWith('async-full-page~'));
      if (!asyncScreenshot) {
        throw new Error('Expected the async full-page screenshot reference.');
      }
      const asyncScreenshotBuffer = fs.readFileSync(
        path.join(screenshotDir, asyncScreenshot),
      );
      expect(asyncScreenshotBuffer.readUInt32BE(20)).toBeGreaterThan(1900);
      fs.writeFileSync(screenshotTestPath, originalTest);
    },
  );

  it.runIf(shouldRunHeadedBrowserTests)(
    'attaches headed failure screenshots without retries and skips toMatchScreenshot mismatches',
    async () => {
      const mismatchTestPath = path.join(
        fixtureDir,
        'tests/headed-mismatch.test.ts',
      );
      const writeMismatchTest = (color: string) => {
        fs.writeFileSync(
          mismatchTestPath,
          `import { page } from '@rstest/browser';
import { expect, it } from '@rstest/core';

it('headed screenshot mismatch', async () => {
  document.body.innerHTML = '<div id="box" style="width:80px;height:80px;background:${color}"></div>';
  await expect(page.locator('#box')).toMatchScreenshot('headed-mismatch-box');
});
`,
        );
      };

      writeMismatchTest('rgb(20, 80, 180)');
      const baselineRun = await runScreenshot([
        '--project=project-a',
        'tests/headed-mismatch.test.ts',
      ]);
      await baselineRun.expectExecSuccess();

      writeMismatchTest('rgb(180, 40, 20)');
      const headedRun = await runScreenshot([
        '--config=rstest.headed.config.mts',
        '--project=project-a',
        '--browser.screenshotFailures',
        '--reporters=json',
        'tests/failure.test.ts',
        'tests/headed-mismatch.test.ts',
      ]);
      await headedRun.cli.exec;
      expect(headedRun.cli.exec.exitCode).toBe(1);
      const report = parseJsonReport(headedRun.cli.stdout) as {
        tests: Array<{
          name: string;
          errors?: Array<{
            name?: string;
            message: string;
            screenshotComparisonId?: string;
          }>;
          attachments?: Array<{
            name: string;
            path: string;
            contentType?: string;
          }>;
        }>;
      };
      const byName = new Map(report.tests.map((test) => [test.name, test]));

      const nonMismatch = byName.get('captures the failed page state');
      expect(nonMismatch?.attachments).toEqual([
        {
          name: 'screenshot',
          path: expect.stringMatching(
            /^\.rstest\/screenshots\/failure\.test\.ts-[0-9a-f]+\/captures-the-failed-page-state-.*\.png$/,
          ),
          contentType: 'image/png',
        },
      ]);
      expect(
        fs.existsSync(
          path.join(fixtureDir, nonMismatch!.attachments![0]!.path),
        ),
      ).toBe(true);

      const mismatch = byName.get('headed screenshot mismatch');
      expect(mismatch?.errors?.[0]?.name).toBe('ScreenshotMismatchError');
      expect(mismatch?.errors?.[0]?.screenshotComparisonId).toMatch(/\S+/);
      expect(mismatch?.attachments).toBeUndefined();

      const failureScreenshotFiles = fs
        .readdirSync(path.join(fixtureDir, '.rstest', 'screenshots'), {
          recursive: true,
        })
        .map((entry) => entry.toString())
        .filter((entry) => entry.endsWith('.png'));
      expect(failureScreenshotFiles).toHaveLength(1);
    },
  );
});
