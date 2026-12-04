import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRstest } from '@rstest/core/api';

const fixtureDir = dirname(fileURLToPath(import.meta.url));
const root = join(fixtureDir, `.watch-controls-mixed-${process.pid}`);
const nodeDir = join(root, 'node-pkg');
const browserDir = join(root, 'web-pkg');
const port = Number(process.argv[2]);

const chromeChannel =
  process.env.RSTEST_E2E_CHROME_CHANNEL ||
  (process.env.CI ? 'chrome' : undefined);
const providerOptions = chromeChannel
  ? { launch: { channel: chromeChannel } }
  : undefined;

const basenameOf = (filePath) =>
  filePath.replaceAll('\\', '/').split('/').pop();

await mkdir(nodeDir, { recursive: true });
await mkdir(browserDir, { recursive: true });
await writeFile(
  join(nodeDir, 'helper.ts'),
  `export const double = (n: number) => n * 2;\n`,
);
await writeFile(
  join(nodeDir, 'node.test.ts'),
  `import { expect, it } from '@rstest/core';
import { double } from './helper';
it('node case', () => {
  expect(typeof process.versions.node).toBe('string');
  expect(double(3)).toBe(6);
});
`,
);
await writeFile(
  join(browserDir, 'web.test.ts'),
  `import { expect, it } from '@rstest/core';
it('web case', () => {
  expect(typeof document.createElement).toBe('function');
});
`,
);

let watcher;
try {
  let runStartCount = 0;
  let runEndCount = 0;
  const customReporter = {
    onTestRunStart() {
      runStartCount += 1;
    },
    onTestRunEnd() {
      runEndCount += 1;
    },
  };

  const rstest = await createRstest({
    cwd: root,
    config: {
      reporters: [],
      projects: [
        {
          name: 'node-unit',
          root: nodeDir,
          include: ['*.test.ts'],
        },
        {
          name: 'web-browser',
          root: browserDir,
          include: ['*.test.ts'],
          browser: {
            enabled: true,
            provider: 'playwright',
            headless: true,
            port,
            strictPort: true,
            providerOptions,
          },
        },
      ],
    },
  });

  const onResultCalls = [];
  watcher = await rstest.watch({
    initialRun: false,
    autoRun: false,
    reporters: [customReporter],
    onResult(result) {
      onResultCalls.push({
        status: result.status,
        rerunTestPaths: result.rerunTestPaths.map(basenameOf).sort(),
      });
    },
  });

  // 1. Unified rerun executes both Node and Browser in a single cycle / single result.
  const fullResult = await watcher.rerun();
  const afterFullCounts = {
    runStartCount,
    runEndCount,
    onResultCount: onResultCalls.length,
  };

  // 2. Project-scoped reruns target Node or Browser independently.
  const nodeOnlyResult = await watcher.rerun({ project: ['node-unit'] });
  const browserOnlyResult = await watcher.rerun({ project: ['web-browser'] });

  // 3. Unknown project filter rejects clearly.
  let unknownProjectError = null;
  try {
    await watcher.rerun({ project: ['does-not-exist'] });
  } catch (error) {
    unknownProjectError =
      error instanceof Error ? error.message : String(error);
  }

  await watcher.close();
  watcher = undefined;

  // 4. Mixed session with a non-Chromium browser project allows Node-only
  //    one-shot V8 coverage while still rejecting session-wide V8 coverage.
  const firefoxMixedRstest = await createRstest({
    cwd: root,
    config: {
      reporters: [],
      projects: [
        {
          name: 'node-unit',
          root: nodeDir,
          include: ['*.test.ts'],
        },
        {
          name: 'web-firefox',
          root: browserDir,
          include: ['*.test.ts'],
          browser: {
            enabled: true,
            provider: 'playwright',
            instances: [{ browserName: 'firefox', headless: true }],
            port,
            strictPort: true,
          },
        },
      ],
    },
  });
  watcher = await firefoxMixedRstest.watch({
    initialRun: false,
    autoRun: false,
  });
  const nodeOnlyV8Result = await watcher.rerun({
    project: ['node-unit'],
    coverage: {
      provider: 'v8',
      include: ['**/*.ts'],
      reporters: ['json'],
    },
  });
  let sessionV8FirefoxError = null;
  try {
    await watcher.setCoverage({ provider: 'v8' });
  } catch (error) {
    sessionV8FirefoxError =
      error instanceof Error ? error.message : String(error);
  }
  await watcher.close();
  watcher = undefined;

  const payload = {
    fullStatus: fullResult.status,
    fullProjects: fullResult.results.map((r) => r.project).sort(),
    fullRerunPaths: fullResult.rerunTestPaths.map(basenameOf).sort(),
    afterFullCounts,
    nodeOnlyPaths: nodeOnlyResult.rerunTestPaths.map(basenameOf),
    browserOnlyPaths: browserOnlyResult.rerunTestPaths.map(basenameOf),
    unknownProjectError,
    nodeOnlyV8Files: Object.keys(nodeOnlyV8Result.coverage ?? {}).map(
      basenameOf,
    ),
    sessionV8FirefoxError,
    reporterPairsBalanced: runStartCount === runEndCount && runStartCount === 3,
  };

  console.log(`__RSTEST_API_RESULT__${JSON.stringify(payload)}__END__`);
} finally {
  await watcher?.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
}
