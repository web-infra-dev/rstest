import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRstest } from '@rstest/core/api';

const fixtureDir = dirname(fileURLToPath(import.meta.url));
const root = join(fixtureDir, `.watch-controls-browser-${process.pid}`);
const srcDir = join(root, 'src');
const domATest = join(root, 'dom-a.test.ts');
const domBTest = join(root, 'dom-b.test.ts');
const slowBrowserTest = join(root, 'slow-browser.test.ts');
const port = Number(process.argv[2]);

const chromeChannel =
  process.env.RSTEST_E2E_CHROME_CHANNEL ||
  (process.env.CI ? 'chrome' : undefined);
const providerOptions = chromeChannel
  ? { launch: { channel: chromeChannel } }
  : undefined;

const waitForCondition = async (predicate, label, timeoutMs = 20_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for ${label}`);
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const basenameOf = (filePath) =>
  filePath.replaceAll('\\', '/').split('/').pop();

await mkdir(srcDir, { recursive: true });
await writeFile(
  join(srcDir, 'domHelper.ts'),
  `export const labelFor = (name: string) => \`badge:\${name}\`;\n`,
);
await writeFile(
  domATest,
  `import { expect, it } from '@rstest/core';
import { labelFor } from './src/domHelper';

it('case a1', () => {
  const el = document.createElement('div');
  el.textContent = labelFor('initial');
  expect(el.textContent).toBe('badge:initial');
});

it('case a2', () => {
  expect(document.body).toBeDefined();
});
`,
);
await writeFile(
  domBTest,
  `import { expect, it } from '@rstest/core';

it('case b1', () => {
  expect(document.createElement('span').tagName).toBe('SPAN');
});
`,
);
await writeFile(
  slowBrowserTest,
  `import { expect, it } from '@rstest/core';

it('slow browser case', async () => {
  console.log('__BROWSER_SLOW_STARTED__');
  await new Promise((resolve) => setTimeout(resolve, 30_000));
  expect(true).toBe(true);
});
`,
);

const openWatchers = new Set();
try {
  // 1. Prove lazy boot: invalid browser executable does NOT launch during watch({ initialRun: false }).
  const lazyLaunchRstest = await createRstest({
    cwd: root,
    config: {
      include: ['dom-a.test.ts'],
      reporters: [],
      browser: {
        enabled: true,
        provider: 'playwright',
        headless: true,
        port,
        strictPort: true,
        providerOptions: {
          launch: { executablePath: join(root, 'nonexistent-browser-binary') },
        },
      },
    },
  });
  const lazyWatcher = await lazyLaunchRstest.watch({
    initialRun: false,
    autoRun: false,
  });
  openWatchers.add(lazyWatcher);
  const lazyBootSucceededWithoutLaunching = true;
  await lazyWatcher.close();
  openWatchers.delete(lazyWatcher);

  // 2. Real Chromium warm session: idle boot + autoRun toggle + targeted rerun + cancel + dynamic V8 coverage + custom Reporter
  let slowStarted = false;
  let runStartCount = 0;
  let runEndCount = 0;
  const streamedEvents = [];
  const customReporter = {
    onTestRunStart(payload) {
      runStartCount += 1;
      streamedEvents.push(`start:${payload.files.length}`);
    },
    onTestFileStart(file) {
      streamedEvents.push(`fileStart:${basenameOf(file.testPath)}`);
    },
    onTestCaseResult(result) {
      streamedEvents.push(`case:${result.name}:${result.status}`);
    },
    onTestRunEnd(payload) {
      runEndCount += 1;
      streamedEvents.push(`end:${payload.status}`);
    },
    onUserConsoleLog(log) {
      if (log.content.includes('__BROWSER_SLOW_STARTED__')) {
        slowStarted = true;
      }
    },
  };

  const browserRstest = await createRstest({
    cwd: root,
    config: {
      include: ['*.test.ts'],
      reporters: [],
      browser: {
        enabled: true,
        provider: 'playwright',
        headless: true,
        port,
        strictPort: true,
        providerOptions,
      },
    },
  });

  const onResultCycles = [];
  const watcher = await browserRstest.watch({
    initialRun: false,
    autoRun: false,
    reporters: [customReporter],
    onResult(result) {
      onResultCycles.push({
        status: result.status,
        rerunTestPaths: result.rerunTestPaths.map(basenameOf),
        hasCoverage: Boolean(result.coverage),
      });
    },
  });
  openWatchers.add(watcher);

  const bootState = {
    autoRun: watcher.autoRun,
    coverageEnabled: watcher.coverageEnabled,
    onResultCount: onResultCycles.length,
    streamedCount: streamedEvents.length,
  };

  // Edit dom-a.test.ts while autoRun is false — stays warm, runs 0 tests.
  await writeFile(
    domATest,
    `import { expect, it } from '@rstest/core';
import { labelFor } from './src/domHelper';

it('case a1 edited', () => {
  const el = document.createElement('div');
  el.textContent = labelFor('edited');
  expect(el.textContent).toBe('badge:edited');
});

it('case a2', () => {
  expect(document.body).toBeDefined();
});
`,
  );
  await sleep(600);
  const afterPausedEditCount = onResultCycles.length;

  // Targeted rerun runs edited dom-a.test.ts with testNamePattern.
  const targetedResult = await watcher.rerun({
    filters: ['dom-a'],
    testNamePattern: /case a1 edited/,
  });
  const targetedSummary = {
    status: targetedResult.status,
    rerunTestPaths: targetedResult.rerunTestPaths.map(basenameOf),
    passedCases: targetedResult.testResults
      .filter((t) => t.status === 'passed')
      .map((t) => t.name),
    hasCoverage: Boolean(targetedResult.coverage),
  };

  // Enable autoRun — must NOT replay earlier paused edit.
  const countBeforeAutoRunEnable = onResultCycles.length;
  watcher.setAutoRun(true);
  await sleep(400);
  const countAfterAutoRunEnableWithoutEdit = onResultCycles.length;

  // Edit dom-b.test.ts — auto-rerun runs dom-b.test.ts with NO leaked filters/testNamePattern.
  const cyclesBeforeBEdit = onResultCycles.length;
  await writeFile(
    domBTest,
    `import { expect, it } from '@rstest/core';

it('case b1 edited', () => {
  expect(document.createElement('section').tagName).toBe('SECTION');
});
`,
  );
  await waitForCondition(
    () => onResultCycles.length > cyclesBeforeBEdit,
    'browser dom-b auto-rerun',
  );
  const domBAutoCycle = onResultCycles.at(-1);

  watcher.setAutoRun(false);

  // Mid-run cancel() on slow browser test + immediate warm recovery.
  const cancelStartMs = Date.now();
  const slowPending = watcher.rerun({ filters: ['slow-browser'] });
  await waitForCondition(() => slowStarted, 'browser slow test start log');
  await watcher.cancel();
  const cancelledResult = await slowPending;
  const cancelElapsedMs = Date.now() - cancelStartMs;

  const afterCancelResult = await watcher.rerun({ filters: ['dom-b'] });

  // Dynamic V8 coverage hot toggling in Chromium Browser Mode (no restart!).
  await watcher.setCoverage({
    provider: 'v8',
    include: ['src/**/*.ts'],
    reporters: ['json'],
  });
  const coverageEnabledOn = watcher.coverageEnabled;
  const v8OnResult = await watcher.rerun({ filters: ['dom-a'] });
  const v8OnFiles = Object.keys(v8OnResult.coverage ?? {}).map(basenameOf);

  await watcher.setCoverage(false);
  const coverageEnabledOff = watcher.coverageEnabled;
  const v8OffResult = await watcher.rerun({ filters: ['dom-a'] });

  await watcher.close();
  openWatchers.delete(watcher);

  const payload = {
    lazyBootSucceededWithoutLaunching,
    bootState,
    afterPausedEditCount,
    targetedSummary,
    streamedEventsSample: streamedEvents.slice(0, 4),
    countBeforeAutoRunEnable,
    countAfterAutoRunEnableWithoutEdit,
    domBAutoCycle,
    cancelledFlag: cancelledResult.cancelled,
    cancelledStatus: cancelledResult.status,
    cancelElapsedMs,
    afterCancelStatus: afterCancelResult.status,
    afterCancelPaths: afterCancelResult.rerunTestPaths.map(basenameOf),
    reporterPairsBalanced: runStartCount === runEndCount && runStartCount > 0,
    coverageEnabledOn,
    v8OnFiles,
    coverageEnabledOff,
    v8OffHasCoverage: Boolean(v8OffResult.coverage),
  };

  console.log(`__RSTEST_API_RESULT__${JSON.stringify(payload)}__END__`);
} finally {
  for (const w of openWatchers) {
    await w.close().catch(() => {});
  }
  await rm(root, { recursive: true, force: true });
}
