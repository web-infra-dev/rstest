import { commands } from '@rstest/browser';
import { describe, expect, test } from '@rstest/core';

await commands.resetCleanupLog();
await commands.recordCleanup('file-top-level');

test('keeps file top-level cleanup alive in test 1', async () => {
  expect(await commands.readCleanupLog()).toEqual(['start:file-top-level']);
});

test('keeps file top-level cleanup alive in test 2', async () => {
  expect(await commands.readCleanupLog()).toEqual(['start:file-top-level']);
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
