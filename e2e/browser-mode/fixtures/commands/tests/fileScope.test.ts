import { commands } from '@rstest/browser';
import { afterAll, describe, expect, rs, test } from '@rstest/core';

await commands.resetCleanupLog();
await commands.recordCleanup('file-top-level');

test('keeps file top-level cleanup alive in test 1', async () => {
  expect(await commands.readCleanupLog()).toEqual(['start:file-top-level']);
});

test('keeps file top-level cleanup alive in test 2', async () => {
  expect(await commands.readCleanupLog()).toEqual(['start:file-top-level']);
});

describe.skip('skipped suite before runnable test', () => {
  test('never runs', () => {});
});

test('drains test cleanup even when preceded by a skipped suite', async () => {
  await commands.recordCleanup('after-skipped-suite');
});

test('observes cleanup from the test after a skipped suite', async () => {
  expect(await commands.readCleanupLog()).toContain(
    'cleanup:after-skipped-suite',
  );
});

let resolveSuiteBStarted!: () => void;
const suiteBStarted = new Promise<void>((resolve) => {
  resolveSuiteBStarted = resolve;
});
let resolveSuiteAReady!: () => void;
const suiteAReady = new Promise<void>((resolve) => {
  resolveSuiteAReady = resolve;
});

describe.concurrent('concurrent suite A', () => {
  test('falls back to file scope so suite B finishing does not drain suite A cleanup', async () => {
    await suiteBStarted;
    await commands.recordCleanup('file-concurrent-a');
    resolveSuiteAReady();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await commands.readCleanupLog()).not.toContain(
      'cleanup:file-concurrent-a',
    );
  });
});

describe.concurrent('concurrent suite B', () => {
  test('starts before suite A registers cleanup and finishes first', async () => {
    resolveSuiteBStarted();
    await suiteAReady;
  });
});

let resolveConcurrentBStarted!: () => void;
const concurrentBStarted = new Promise<void>((resolve) => {
  resolveConcurrentBStarted = resolve;
});
let resolveConcurrentAFinished!: () => void;
const concurrentAFinished = new Promise<void>((resolve) => {
  resolveConcurrentAFinished = resolve;
});

describe('sequential suite containing concurrent tests', () => {
  test.concurrent('finishes first', async () => {
    await concurrentBStarted;
    resolveConcurrentAFinished();
  });

  test.concurrent('finishes second', async () => {
    resolveConcurrentBStarted();
    await concurrentAFinished;
  });

  afterAll(async () => {
    await commands.recordCleanup('file-after-concurrent-suite-afterAll');
  });
});

describe('sequential suite after out-of-order concurrent tests', () => {
  test('runs sequentially after concurrent tests complete', () => {
    expect(true).toBe(true);
  });

  afterAll(async () => {
    await commands.recordCleanup('sequential-suite-after-concurrent');
  });
});

test('drains subsequent sequential suite afterAll cleanup at suite end', async () => {
  expect(await commands.readCleanupLog()).toContain(
    'cleanup:sequential-suite-after-concurrent',
  );
});

test('drains per-test command cleanup even after rs.resetModules() re-imports @rstest/browser', async () => {
  rs.resetModules();
  const reloadedBrowser = await import('@rstest/browser');
  await reloadedBrowser.commands.recordCleanup('after-reset-modules');
});

test('observes cleanup from re-imported @rstest/browser command client', async () => {
  expect(await commands.readCleanupLog()).toContain(
    'cleanup:after-reset-modules',
  );
});
