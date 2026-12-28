import { access, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRstest } from '@rstest/core/api';

const fixtureDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(fixtureDir, '../../..');
const root = join(fixtureDir, `.watch-controls-node-${process.pid}`);
const srcDir = join(root, 'src');
const alphaTest = join(root, 'alpha.test.ts');
const betaTest = join(root, 'beta.test.ts');
const snapTest = join(root, 'snap.test.ts');
const slowTest = join(root, 'slow.test.ts');
const slowMarker = join(root, 'slow-started.marker');

const fileExists = (path) =>
  access(path).then(
    () => true,
    () => false,
  );

const waitForCondition = async (predicate, label, timeoutMs = 15_000) => {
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
  join(srcDir, 'math.ts'),
  `export const add = (a: number, b: number) => a + b;\n`,
);
await writeFile(
  alphaTest,
  `import { expect, it } from '@rstest/core';
import { add } from './src/math';

it('alpha one', () => {
  expect(add(1, 2)).toBe(3);
});

it('alpha two', () => {
  expect(add(2, 3)).toBe(5);
});
`,
);
await writeFile(
  betaTest,
  `import { expect, it } from '@rstest/core';

it('beta one', () => {
  expect('initial').toBe('initial');
});
`,
);
await writeFile(
  snapTest,
  `import { expect, it } from '@rstest/core';

it('snapshot case', () => {
  expect({ version: 1 }).toMatchSnapshot();
});
`,
);
await writeFile(
  slowTest,
  `import { writeFileSync } from 'node:fs';
import { expect, it } from '@rstest/core';

it('slow hanging case', async () => {
  writeFileSync(${JSON.stringify(slowMarker)}, 'started');
  await new Promise((resolve) => setTimeout(resolve, 30_000));
  expect(true).toBe(true);
});
`,
);

const openWatchers = new Set();
try {
  // 1. Custom Reporter instance in one-shot run()
  const runReporterEvents = [];
  const runReporter = {
    onTestRunStart(payload) {
      runReporterEvents.push(`start:${payload.files.length}`);
    },
    onTestFileStart(file) {
      runReporterEvents.push(`fileStart:${basenameOf(file.testPath)}`);
    },
    onTestCaseStart(test) {
      runReporterEvents.push(`caseStart:${test.name}`);
    },
    onTestCaseResult(result) {
      runReporterEvents.push(`caseResult:${result.name}:${result.status}`);
    },
    onTestFileResult(result) {
      runReporterEvents.push(
        `fileResult:${basenameOf(result.testPath)}:${result.status}`,
      );
    },
    onTestRunEnd(payload) {
      runReporterEvents.push(`end:${payload.status}`);
    },
  };

  const baseRstest = await createRstest({
    cwd: root,
    config: {
      include: ['*.test.ts'],
      pool: { type: 'forks', maxWorkers: 1 },
      reporters: [],
    },
  });

  const oneShotResult = await baseRstest.run({
    filters: ['beta'],
    reporters: [runReporter],
  });

  // 2. Idle boot + autoRun: false + targeted rerun + zero leak + setAutoRun(true)
  const watchReporterEvents = [];
  let runStartCount = 0;
  let runEndCount = 0;
  const watchReporter = {
    onTestRunStart() {
      runStartCount += 1;
      watchReporterEvents.push('start');
    },
    onTestCaseResult(result) {
      watchReporterEvents.push(`case:${result.name}:${result.status}`);
    },
    onTestRunEnd(payload) {
      runEndCount += 1;
      watchReporterEvents.push(`end:${payload.status}`);
    },
  };

  const onResultCycles = [];
  const watcher = await baseRstest.watch({
    initialRun: false,
    autoRun: false,
    reporters: [watchReporter],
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
    reporterEvents: [...watchReporterEvents],
  };

  // Edit alpha.test.ts while autoRun is false — must keep compiler warm without running tests.
  await writeFile(
    alphaTest,
    `import { expect, it } from '@rstest/core';
import { add } from './src/math';

it('alpha one edited', () => {
  expect(add(10, 20)).toBe(30);
});

it('alpha two', () => {
  expect(add(2, 3)).toBe(5);
});
`,
  );
  await sleep(600);
  const afterPausedEditCount = onResultCycles.length;

  // Targeted rerun observes edited alpha.test.ts and respects testNamePattern without leaking.
  const targetedResult = await watcher.rerun({
    filters: ['alpha'],
    testNamePattern: /alpha one edited/,
  });
  const targetedSummary = {
    status: targetedResult.status,
    rerunTestPaths: targetedResult.rerunTestPaths.map(basenameOf),
    executedCases: targetedResult.testResults
      .filter((t) => t.status === 'passed')
      .map((t) => t.name),
    hasCoverage: Boolean(targetedResult.coverage),
  };

  // One-shot update snapshot on snap.test.ts
  const snapCreated = await watcher.rerun({
    filters: ['snap'],
    update: true,
  });

  // Enable autoRun — must NOT replay the earlier paused edit.
  const countBeforeAutoRunEnable = onResultCycles.length;
  watcher.setAutoRun(true);
  const autoRunAfterEnable = watcher.autoRun;
  await sleep(400);
  const countAfterAutoRunEnableWithoutEdit = onResultCycles.length;

  // Edit beta.test.ts — must auto-rerun beta.test.ts with NO leaked filters or testNamePattern.
  const cyclesBeforeBetaEdit = onResultCycles.length;
  await writeFile(
    betaTest,
    `import { expect, it } from '@rstest/core';

it('beta one edited', () => {
  expect('updated').toBe('updated');
});
`,
  );
  await waitForCondition(
    () => onResultCycles.length > cyclesBeforeBetaEdit,
    'beta auto-rerun cycle',
  );
  const betaAutoCycle = onResultCycles.at(-1);

  // Edit snap.test.ts to mismatch — must FAIL (proving update: true did not leak!).
  const cyclesBeforeSnapEdit = onResultCycles.length;
  await writeFile(
    snapTest,
    `import { expect, it } from '@rstest/core';

it('snapshot case', () => {
  expect({ version: 2 }).toMatchSnapshot();
});
`,
  );
  await waitForCondition(
    () => onResultCycles.length > cyclesBeforeSnapEdit,
    'snap mismatch auto-rerun cycle',
  );
  const snapMismatchAutoCycle = onResultCycles.at(-1);

  // Disable autoRun before cancel & coverage checks to avoid spurious file triggers.
  watcher.setAutoRun(false);

  // 3. Session-preserving cancel() on a slow/hanging test (with queued beta
  // under maxWorkers: 1) + immediate recovery + paused deletion cleanup.
  await rm(slowMarker, { force: true });
  const cancelStartMs = Date.now();
  const slowRerunPromise = watcher.rerun({ filters: ['slow', 'beta'] });
  await waitForCondition(
    () => fileExists(slowMarker),
    'slow test start marker',
  );
  await watcher.cancel();
  const cancelledResult = await slowRerunPromise;
  const cancelElapsedMs = Date.now() - cancelStartMs;

  // Immediate follow-up rerun on the same warm session must succeed cleanly.
  const afterCancelRerun = await watcher.rerun({ filters: ['beta'] });

  // Delete the failing snap.test.ts while autoRun is paused; once the
  // incremental compile syncs the baseline, a manual rerun of beta.test.ts must
  // drop snap.test.ts's stale failure from results/summary/status.
  await rm(snapTest, { force: true });
  await sleep(600);
  const afterPausedDeleteRerun = await watcher.rerun({ filters: ['beta'] });

  // 4. Dynamic V8 coverage toggling + one-shot coverage + Istanbul rejection
  await watcher.setCoverage({
    provider: 'v8',
    include: ['src/**/*.ts'],
    reporters: ['json'],
  });
  const coverageEnabledAfterOn = watcher.coverageEnabled;
  const v8OnResult = await watcher.rerun({ filters: ['alpha'] });
  const v8OnFiles = Object.keys(v8OnResult.coverage ?? {}).map(basenameOf);

  await watcher.setCoverage(false);
  const coverageEnabledAfterOff = watcher.coverageEnabled;
  const v8OffResult = await watcher.rerun({ filters: ['alpha'] });

  const oneShotCovResult = await watcher.rerun({
    filters: ['alpha'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      reporters: ['json'],
    },
  });
  const oneShotCovFiles = Object.keys(oneShotCovResult.coverage ?? {}).map(
    basenameOf,
  );
  const coverageEnabledAfterOneShot = watcher.coverageEnabled;
  const afterOneShotResult = await watcher.rerun({ filters: ['alpha'] });

  let istanbulDynamicError = null;
  try {
    await watcher.setCoverage({ provider: 'istanbul' });
  } catch (error) {
    istanbulDynamicError =
      error instanceof Error ? error.message : String(error);
  }

  await watcher.close();
  openWatchers.delete(watcher);

  // 4b. Idle boot with zero matching files (initialRun: false) must stay
  // silent on startup and remain reusable for rerun().
  let emptyIdleStarts = 0;
  let emptyIdleResults = 0;
  const emptyIdleRstest = await createRstest({
    cwd: root,
    config: {
      include: ['nonexistent-*.test.ts'],
      reporters: [],
      passWithNoTests: true,
    },
  });
  const emptyIdleWatcher = await emptyIdleRstest.watch({
    initialRun: false,
    autoRun: false,
    filters: [],
    reporters: [
      {
        onTestRunStart() {
          emptyIdleStarts += 1;
        },
      },
    ],
    onResult() {
      emptyIdleResults += 1;
    },
  });
  openWatchers.add(emptyIdleWatcher);
  const emptyIdleBootCounts = {
    starts: emptyIdleStarts,
    results: emptyIdleResults,
  };
  const emptyIdleRerun = await emptyIdleWatcher.rerun();
  await emptyIdleWatcher.close();
  openWatchers.delete(emptyIdleWatcher);

  // 5. Istanbul session booted with instrumentation (`isolate: false`, reused
  // worker): toggle OFF -> ON without leaking uncovered hits, and reject
  // dynamic `exclude` changes that diverge from boot-time instrumentation.
  const istanbulRoot = join(root, 'istanbul-session');
  await mkdir(join(istanbulRoot, 'src'), { recursive: true });
  await mkdir(join(istanbulRoot, 'node_modules', '@rstest'), {
    recursive: true,
  });
  await symlink(
    join(repoRoot, 'packages', 'coverage-istanbul'),
    join(istanbulRoot, 'node_modules', '@rstest', 'coverage-istanbul'),
    'junction',
  );
  await writeFile(
    join(istanbulRoot, 'src', 'math.ts'),
    `export const add = (a: number, b: number) => a + b;\n`,
  );
  await writeFile(
    join(istanbulRoot, 'src', 'other.ts'),
    `export const mul = (a: number, b: number) => a * b;\n`,
  );
  await writeFile(
    join(istanbulRoot, 'src', 'extra.ts'),
    `export const sub = (a: number, b: number) => a - b;\n`,
  );
  await writeFile(
    join(istanbulRoot, 'alpha.test.ts'),
    `import { expect, it } from '@rstest/core';
import { add } from './src/math';

it('istanbul alpha', () => {
  globalThis.__seenAlphaInWorker = true;
  expect(add(2, 3)).toBe(5);
});
`,
  );
  await writeFile(
    join(istanbulRoot, 'beta.test.ts'),
    `import { expect, it } from '@rstest/core';
import { mul } from './src/other';

it('istanbul beta', () => {
  expect(globalThis.__seenAlphaInWorker).toBe(true);
  expect(mul(2, 3)).toBe(6);
});
`,
  );
  await writeFile(
    join(istanbulRoot, 'gamma.test.ts'),
    `import { expect, it } from '@rstest/core';
import { add } from './src/math';
import { sub } from './src/extra';

it('istanbul gamma', () => {
  expect(globalThis.__seenAlphaInWorker).toBe(true);
  expect(add(4, 5)).toBe(9);
  expect(sub(9, 4)).toBe(5);
});
`,
  );
  const istanbulRstest = await createRstest({
    cwd: istanbulRoot,
    config: {
      include: ['*.test.ts'],
      isolate: false,
      pool: { type: 'forks', maxWorkers: 1 },
      reporters: [],
      coverage: {
        enabled: true,
        provider: 'istanbul',
        reporters: ['json'],
      },
    },
  });
  const istanbulWatcher = await istanbulRstest.watch({
    initialRun: false,
    autoRun: false,
  });
  openWatchers.add(istanbulWatcher);
  const istanbulInitialOn = istanbulWatcher.coverageEnabled;
  const istanbulFirst = await istanbulWatcher.rerun({ filters: ['alpha'] });
  await istanbulWatcher.setCoverage(false);
  const istanbulOff = await istanbulWatcher.rerun({ filters: ['gamma'] });
  await istanbulWatcher.setCoverage(true);
  const istanbulReenabled = await istanbulWatcher.rerun({ filters: ['beta'] });
  // Run alpha and gamma together in one covered cycle on the same reused worker
  // to verify both shared-module hit counts (math.ts evaluated once, called
  // twice) and zero leakage from the disabled cycle.
  const istanbulReusedAfterOff = await istanbulWatcher.rerun({
    filters: ['alpha', 'gamma'],
  });
  const istanbulReusedHits = Object.fromEntries(
    Object.entries(istanbulReusedAfterOff.coverage ?? {})
      .map(([file, data]) => [basenameOf(file), { s: data.s, f: data.f }])
      .sort(([a], [b]) => a.localeCompare(b)),
  );

  let istanbulExcludeSetError = null;
  try {
    await istanbulWatcher.setCoverage({ exclude: [] });
  } catch (error) {
    istanbulExcludeSetError =
      error instanceof Error ? error.message : String(error);
  }
  let istanbulExcludeRerunError = null;
  try {
    await istanbulWatcher.rerun({
      filters: ['alpha'],
      coverage: { exclude: ['**/extra.ts'] },
    });
  } catch (error) {
    istanbulExcludeRerunError =
      error instanceof Error ? error.message : String(error);
  }

  await istanbulWatcher.close();
  openWatchers.delete(istanbulWatcher);

  // 6. Data-URL virtual setup files stay excluded across sequential setCoverage updates.
  const virtualSetupCode = Buffer.from(
    'globalThis.__rstestVirtualSetupRan = true;\n',
    'utf-8',
  ).toString('base64');
  const virtualSetupRstest = await createRstest({
    cwd: root,
    config: {
      include: ['alpha.test.ts'],
      setupFiles: [`data:text/javascript;base64,${virtualSetupCode}`],
      reporters: [],
    },
  });
  const virtualSetupWatcher = await virtualSetupRstest.watch({
    initialRun: false,
    autoRun: false,
  });
  openWatchers.add(virtualSetupWatcher);
  await virtualSetupWatcher.setCoverage({
    provider: 'v8',
    reporters: ['json'],
  });
  await virtualSetupWatcher.setCoverage({ exclude: [] });
  const virtualSetupCovResult = await virtualSetupWatcher.rerun({
    filters: ['alpha'],
  });
  const virtualSetupCovKeys = Object.keys(virtualSetupCovResult.coverage ?? {});
  await virtualSetupWatcher.close();
  openWatchers.delete(virtualSetupWatcher);

  // 7. Closing a watch session booted with `initialRun: false` while the first
  // manual `rerun()` is mid-async `globalSetup` must still run its teardown.
  const globalSetupRoot = join(root, 'global-setup-close');
  const setupStartedMarker = join(globalSetupRoot, 'setup-started.marker');
  const teardownRanMarker = join(globalSetupRoot, 'teardown-ran.marker');
  await mkdir(globalSetupRoot, { recursive: true });
  await writeFile(
    join(globalSetupRoot, 'globalSetup.ts'),
    `import { writeFileSync } from 'node:fs';

export default async function setup() {
  writeFileSync(${JSON.stringify(setupStartedMarker)}, 'started');
  await new Promise((resolve) => setTimeout(resolve, 250));
  return async () => {
    writeFileSync(${JSON.stringify(teardownRanMarker)}, 'teardown');
  };
}
`,
  );
  await writeFile(
    join(globalSetupRoot, 'basic.test.ts'),
    `import { expect, it } from '@rstest/core';

it('basic', () => {
  expect(1 + 1).toBe(2);
});
`,
  );
  const gsRstest = await createRstest({
    cwd: globalSetupRoot,
    config: {
      include: ['*.test.ts'],
      globalSetup: ['./globalSetup.ts'],
      reporters: [],
    },
  });
  const gsWatcher = await gsRstest.watch({
    initialRun: false,
    autoRun: false,
  });
  openWatchers.add(gsWatcher);
  const gsRerunPromise = gsWatcher.rerun().catch(() => null);
  await waitForCondition(
    () => fileExists(setupStartedMarker),
    'globalSetup start marker',
  );
  await gsWatcher.close();
  openWatchers.delete(gsWatcher);
  await gsRerunPromise;
  const globalSetupTeardownRanOnMidSetupClose =
    await fileExists(teardownRanMarker);

  const payload = {
    oneShotStatus: oneShotResult.status,
    runReporterEvents,
    bootState,
    afterPausedEditCount,
    targetedSummary,
    snapCreatedStatus: snapCreated.status,
    autoRunAfterEnable,
    countBeforeAutoRunEnable,
    countAfterAutoRunEnableWithoutEdit,
    betaAutoCycle,
    snapMismatchAutoCycle,
    cancelledFlag: cancelledResult.cancelled,
    cancelledStatus: cancelledResult.status,
    cancelledRerunPaths: cancelledResult.rerunTestPaths.map(basenameOf),
    cancelElapsedMs,
    afterCancelStatus: afterCancelRerun.status,
    afterCancelBetaStatus: afterCancelRerun.results.find(
      (r) => basenameOf(r.testPath) === 'beta.test.ts',
    )?.status,
    afterCancelRerunPaths: afterCancelRerun.rerunTestPaths.map(basenameOf),
    afterPausedDeleteStatus: afterPausedDeleteRerun.status,
    afterPausedDeleteHasSnap: afterPausedDeleteRerun.results.some(
      (r) => basenameOf(r.testPath) === 'snap.test.ts',
    ),
    globalSetupTeardownRanOnMidSetupClose,
    reporterPairsBalanced: runStartCount === runEndCount && runStartCount > 0,
    coverageEnabledAfterOn,
    v8OnFiles,
    coverageEnabledAfterOff,
    v8OffHasCoverage: Boolean(v8OffResult.coverage),
    oneShotCovFiles,
    coverageEnabledAfterOneShot,
    afterOneShotHasCoverage: Boolean(afterOneShotResult.coverage),
    istanbulDynamicError,
    emptyIdleBootCounts,
    emptyIdleRerunStatus: emptyIdleRerun.status,
    emptyIdleRerunPaths: emptyIdleRerun.rerunTestPaths,
    istanbulToggle: {
      initialEnabled: istanbulInitialOn,
      firstFiles: Object.keys(istanbulFirst.coverage ?? {}).map(basenameOf),
      offHasCoverage: Boolean(istanbulOff.coverage),
      reenabledFiles: Object.keys(istanbulReenabled.coverage ?? {}).map(
        basenameOf,
      ),
      reusedAfterOffHits: istanbulReusedHits,
      excludeSetError: istanbulExcludeSetError,
      excludeRerunError: istanbulExcludeRerunError,
    },
    virtualSetupCoverage: {
      files: virtualSetupCovKeys.map(basenameOf),
      hasVirtualSetup: virtualSetupCovKeys.some((key) =>
        key.includes('.rstest-virtual'),
      ),
    },
  };

  console.log(`__RSTEST_API_RESULT__${JSON.stringify(payload)}__END__`);
} finally {
  for (const w of openWatchers) {
    await w.close().catch(() => {});
  }
  await rm(root, { recursive: true, force: true });
}
