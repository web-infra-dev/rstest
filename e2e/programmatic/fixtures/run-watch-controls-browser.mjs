import { createServer } from 'node:http';
import {
  access,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRstest } from '@rstest/core/api';

const fixtureDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(fixtureDir, '../../..');
const root = join(fixtureDir, `.watch-controls-browser-${process.pid}`);
const srcDir = join(root, 'src');
const domATest = join(root, 'dom-a.test.ts');
const domBTest = join(root, 'dom-b.test.ts');
const domCTest = join(root, 'dom-c.test.ts');
const manualSlowTest = join(root, 'manual-slow.test.ts');
const slowBrowserTest = join(root, 'slow-browser.test.ts');
const zzzBrowserTest = join(root, 'zzz-browser.test.ts');
const port = Number(process.argv[2]);

const fileExists = (path) =>
  access(path).then(
    () => true,
    () => false,
  );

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
  manualSlowTest,
  `import { expect, it } from '@rstest/core';

it('manual slow case', async () => {
  console.log('__BROWSER_MANUAL_SLOW_STARTED__');
  await new Promise((resolve) => setTimeout(resolve, 600));
  expect(document.body).toBeDefined();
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
await writeFile(
  zzzBrowserTest,
  `import { expect, it } from '@rstest/core';

it('zzz queued case', () => {
  expect(true).toBe(true);
});
`,
);

const openWatchers = new Set();
try {
  // 1. Prove lazy boot: Playwright binary is NOT spawned during watch({ initialRun: false }),
  // and IS spawned when the first rerun() runs.
  const launchMarker = join(root, 'lazy-browser-launched.marker');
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
          launch: {
            executablePath: process.execPath,
            ignoreDefaultArgs: true,
            args: [
              '-e',
              `require('node:fs').writeFileSync(${JSON.stringify(launchMarker)}, 'launched'); process.exit(1);`,
            ],
          },
        },
      },
    },
  });
  const lazyWatcher = await lazyLaunchRstest.watch({
    initialRun: false,
    autoRun: false,
  });
  openWatchers.add(lazyWatcher);
  await sleep(300);
  const launchedBeforeRerun = await fileExists(launchMarker);
  const lazyFirstRerun = await lazyWatcher.rerun({ filters: ['dom-a'] });
  const launchedOnFirstRerun = await fileExists(launchMarker);
  await lazyWatcher.close();
  openWatchers.delete(lazyWatcher);

  // 2. Real Chromium warm session: idle boot + trace + autoRun toggle + paused
  // file-set sync + targeted rerun + manual-vs-autoRun non-interruption + cancel
  // + dynamic V8 coverage + custom Reporter
  let slowStarted = false;
  let manualSlowStarted = false;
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
      if (log.content.includes('__BROWSER_MANUAL_SLOW_STARTED__')) {
        manualSlowStarted = true;
      }
    },
  };

  const browserRstest = await createRstest({
    cwd: root,
    config: {
      include: ['*.test.ts'],
      pool: { maxWorkers: 1 },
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
    trace: true,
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

  // Edit dom-a.test.ts AND add dom-c.test.ts while autoRun is false — stays warm,
  // syncs lastTestFiles without running tests, so resuming autoRun does not replay dom-c.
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
  await writeFile(
    domCTest,
    `import { expect, it } from '@rstest/core';

it('case c1 added while paused', () => {
  expect(true).toBe(true);
});
`,
  );
  await sleep(600);
  const afterPausedEditCount = onResultCycles.length;

  // Targeted rerun runs edited dom-a.test.ts with testNamePattern and emits trace events.
  const targetedResult = await watcher.rerun({
    filters: ['dom-a'],
    testNamePattern: /case a1 edited/,
  });
  const targetedTraceJson = targetedResult.trace?.tracePath
    ? JSON.parse(await readFile(targetedResult.trace.tracePath, 'utf-8'))
    : null;
  const browserTraceHasCaseEvent = Boolean(
    targetedTraceJson?.traceEvents?.some(
      (event) =>
        typeof event.name === 'string' && event.name.includes('case a1 edited'),
    ),
  );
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

  // While autoRun is true, saving dom-b.test.ts during an in-flight manual rerun
  // must NOT interrupt the manual rerun; dom-b runs right after.
  manualSlowStarted = false;
  const cyclesBeforeManualVsAuto = onResultCycles.length;
  const manualSlowPromise = watcher.rerun({ filters: ['manual-slow'] });
  await waitForCondition(
    () => manualSlowStarted,
    'manual slow browser test start log',
  );
  await writeFile(
    domBTest,
    `import { expect, it } from '@rstest/core';

it('case b1 auto queued', () => {
  expect(document.createElement('article').tagName).toBe('ARTICLE');
});
`,
  );
  const manualSlowResult = await manualSlowPromise;
  await waitForCondition(
    () => onResultCycles.length >= cyclesBeforeManualVsAuto + 2,
    'queued dom-b auto-rerun after manual rerun',
  );
  const queuedAutoAfterManual = onResultCycles.at(-1);

  watcher.setAutoRun(false);

  // Mid-run cancel() on slow browser test (with queued zzz-browser under
  // maxWorkers: 1) + immediate warm recovery.
  const cancelStartMs = Date.now();
  const slowPending = watcher.rerun({
    filters: ['slow-browser', 'zzz-browser'],
  });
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

  // 3. Chromium session booted with Istanbul:
  // - Cancelling mid-run after dom-a finishes must strip raw Istanbul
  //   `result.coverage` from dom-a in accumulated results.
  // - Switching to V8 afterwards must report pure V8 counts without merging
  //   boot-time Istanbul counters into the V8 map.
  const istanbulToV8Root = join(root, 'istanbul-to-v8');
  await mkdir(join(istanbulToV8Root, 'src'), { recursive: true });
  await mkdir(join(istanbulToV8Root, 'node_modules', '@rstest'), {
    recursive: true,
  });
  await symlink(
    join(repoRoot, 'packages', 'coverage-istanbul'),
    join(istanbulToV8Root, 'node_modules', '@rstest', 'coverage-istanbul'),
    'junction',
  );
  await writeFile(
    join(istanbulToV8Root, 'src', 'domHelper.ts'),
    `export const labelFor = (name: string) => \`badge:\${name}\`;\n`,
  );
  await writeFile(
    join(istanbulToV8Root, 'dom-a.test.ts'),
    `import { expect, it } from '@rstest/core';
import { labelFor } from './src/domHelper';

it('istanbul to v8 case', () => {
  expect(labelFor('one')).toBe('badge:one');
});
`,
  );
  await writeFile(
    join(istanbulToV8Root, 'dom-b.test.ts'),
    `import { expect, it } from '@rstest/core';

it('istanbul sibling case', () => {
  expect(true).toBe(true);
});
`,
  );
  await writeFile(
    join(istanbulToV8Root, 'slow-istanbul.test.ts'),
    `import { expect, it } from '@rstest/core';

it('istanbul slow cancel case', async () => {
  console.log('__ISTANBUL_SLOW_STARTED__');
  await new Promise((resolve) => setTimeout(resolve, 30_000));
  expect(true).toBe(true);
});
`,
  );
  let istanbulDomACompleted = false;
  let istanbulSlowStarted = false;
  const istanbulToV8Rstest = await createRstest({
    cwd: istanbulToV8Root,
    config: {
      include: ['*.test.ts'],
      pool: { maxWorkers: 1 },
      reporters: [],
      coverage: {
        enabled: true,
        provider: 'istanbul',
        include: ['src/**/*.ts'],
        reporters: ['json'],
      },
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
  const istanbulToV8Watcher = await istanbulToV8Rstest.watch({
    initialRun: false,
    autoRun: false,
    reporters: [
      {
        onTestFileResult(result) {
          if (basenameOf(result.testPath) === 'dom-a.test.ts') {
            istanbulDomACompleted = true;
          }
        },
        onUserConsoleLog(log) {
          if (log.content.includes('__ISTANBUL_SLOW_STARTED__')) {
            istanbulSlowStarted = true;
          }
        },
      },
    ],
  });
  openWatchers.add(istanbulToV8Watcher);
  const istanbulBootResult = await istanbulToV8Watcher.rerun({
    filters: ['dom-a'],
  });
  istanbulDomACompleted = false;
  istanbulSlowStarted = false;
  const abortedIstanbulPending = istanbulToV8Watcher.rerun({
    filters: ['dom-a', 'slow-istanbul'],
  });
  await waitForCondition(
    () => istanbulDomACompleted && istanbulSlowStarted,
    'istanbul dom-a completion and slow-istanbul start',
  );
  await istanbulToV8Watcher.cancel();
  const abortedIstanbulResult = await abortedIstanbulPending;
  const afterAbortedIstanbul = await istanbulToV8Watcher.rerun({
    filters: ['dom-b'],
  });
  const domAResultAfterAbortedIstanbul = afterAbortedIstanbul.results.find(
    (entry) => basenameOf(entry.testPath) === 'dom-a.test.ts',
  );
  await istanbulToV8Watcher.setCoverage({
    provider: 'v8',
    include: ['src/**/*.ts'],
    reporters: ['json'],
  });
  const switchedV8Result = await istanbulToV8Watcher.rerun({
    filters: ['dom-a'],
  });
  const switchedV8HelperEntry = Object.entries(
    switchedV8Result.coverage ?? {},
  ).find(([file]) => basenameOf(file) === 'domHelper.ts')?.[1];
  await istanbulToV8Watcher.close();
  openWatchers.delete(istanbulToV8Watcher);

  // 4. Adding a test file during a slow initial run under `autoRun: false`
  // must sync `lastTestFiles` before `watch()` returns so enabling `autoRun`
  // and editing one existing file only reruns that edited file.
  const initSyncRoot = join(root, 'init-sync-paused');
  await mkdir(initSyncRoot, { recursive: true });
  let releaseInitGate = () => {};
  const initGatePromise = new Promise((resolve) => {
    releaseInitGate = resolve;
  });
  const initGateServer = createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.url === '/gate') {
      void initGatePromise.then(() => {
        res.writeHead(200);
        res.end('ok');
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) =>
    initGateServer.listen(0, '127.0.0.1', resolve),
  );
  let initSyncResults = [];
  try {
    const initGatePort = initGateServer.address().port;
    const initGateUrl = `http://127.0.0.1:${initGatePort}/gate`;
    const initDomATest = join(initSyncRoot, 'dom-a.test.ts');
    const initDomBTest = join(initSyncRoot, 'dom-b.test.ts');
    const initAddedTest = join(initSyncRoot, 'added-during-init.test.ts');
    await writeFile(
      initDomATest,
      `import { expect, it } from '@rstest/core';

it('init gated case', async () => {
  console.log('__INIT_SYNC_RUNNING__');
  await fetch(${JSON.stringify(initGateUrl)});
  expect(true).toBe(true);
});
`,
    );
    await writeFile(
      initDomBTest,
      `import { expect, it } from '@rstest/core';

it('init sibling case', () => {
  expect(true).toBe(true);
});
`,
    );

    let initDevCompileCount = 0;
    let initRunning = false;
    const initSyncRstest = await createRstest({
      cwd: initSyncRoot,
      config: {
        include: ['*.test.ts'],
        testTimeout: 15_000,
        reporters: [],
        plugins: [
          {
            name: 'observe-init-dev-compile',
            setup(api) {
              api.onAfterDevCompile({
                order: 'post',
                handler() {
                  initDevCompileCount += 1;
                },
              });
            },
          },
        ],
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
    const initWatcherPromise = initSyncRstest.watch({
      initialRun: true,
      autoRun: false,
      reporters: [
        {
          onUserConsoleLog(log) {
            if (log.content.includes('__INIT_SYNC_RUNNING__')) {
              initRunning = true;
            }
          },
        },
      ],
      onResult(result) {
        initSyncResults.push({
          status: result.status,
          rerunTestPaths: result.rerunTestPaths.map(basenameOf),
        });
      },
    });
    await waitForCondition(() => initRunning, 'initial browser run started');
    const compilesBeforeAdd = initDevCompileCount;
    await writeFile(
      initAddedTest,
      `import { expect, it } from '@rstest/core';

it('added while initial run paused', () => {
  expect(true).toBe(true);
});
`,
    );
    await waitForCondition(
      () => initDevCompileCount > compilesBeforeAdd,
      'startup compile after adding file during initial run',
    );
    releaseInitGate();
    const initWatcher = await initWatcherPromise;
    openWatchers.add(initWatcher);

    const resultsRightAfterInitWatch = initSyncResults.length;
    initWatcher.setAutoRun(true);
    await writeFile(
      initDomBTest,
      `import { expect, it } from '@rstest/core';

it('init sibling case edited', () => {
  expect(1 + 1).toBe(2);
});
`,
    );
    await waitForCondition(
      () => initSyncResults.length > resultsRightAfterInitWatch,
      'auto-rerun after editing dom-b following paused initial sync',
    );
    await initWatcher.close();
    openWatchers.delete(initWatcher);
  } finally {
    releaseInitGate();
    await new Promise((resolve) => initGateServer.close(() => resolve()));
  }

  const payload = {
    launchedBeforeRerun,
    launchedOnFirstRerun,
    lazyRerunStatus: lazyFirstRerun.status,
    bootState,
    afterPausedEditCount,
    targetedSummary,
    browserTraceHasCaseEvent,
    streamedEventsSample: streamedEvents.slice(0, 4),
    countBeforeAutoRunEnable,
    countAfterAutoRunEnableWithoutEdit,
    domBAutoCycle,
    manualSlowSummary: {
      status: manualSlowResult.status,
      cancelled: manualSlowResult.cancelled ?? false,
      rerunTestPaths: manualSlowResult.rerunTestPaths.map(basenameOf),
      passedCases: manualSlowResult.testResults
        .filter(
          (t) =>
            basenameOf(t.testPath) === 'manual-slow.test.ts' &&
            t.status === 'passed',
        )
        .map((t) => t.name),
    },
    queuedAutoAfterManual,
    cancelledFlag: cancelledResult.cancelled,
    cancelledStatus: cancelledResult.status,
    cancelledRerunPaths: cancelledResult.rerunTestPaths.map(basenameOf),
    cancelElapsedMs,
    afterCancelStatus: afterCancelResult.status,
    afterCancelPaths: afterCancelResult.rerunTestPaths.map(basenameOf),
    reporterPairsBalanced: runStartCount === runEndCount && runStartCount > 0,
    coverageEnabledOn,
    v8OnFiles,
    coverageEnabledOff,
    v8OffHasCoverage: Boolean(v8OffResult.coverage),
    istanbulToV8: {
      istanbulFiles: Object.keys(istanbulBootResult.coverage ?? {}).map(
        basenameOf,
      ),
      abortedCancelled: abortedIstanbulResult.cancelled ?? false,
      abortedHasCoverage: Boolean(abortedIstanbulResult.coverage),
      domAHasRawCoverageAfterAbort: Boolean(
        domAResultAfterAbortedIstanbul &&
        'coverage' in domAResultAfterAbortedIstanbul,
      ),
      v8Files: Object.keys(switchedV8Result.coverage ?? {}).map(basenameOf),
      v8FnHits: switchedV8HelperEntry?.f ?? null,
    },
    pausedInitSync: {
      totalCycles: initSyncResults.length,
      afterEditCycle: initSyncResults.at(-1),
    },
  };

  console.log(`__RSTEST_API_RESULT__${JSON.stringify(payload)}__END__`);
} finally {
  for (const w of openWatchers) {
    await w.close().catch(() => {});
  }
  await rm(root, { recursive: true, force: true });
}
