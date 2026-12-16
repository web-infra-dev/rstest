import { commands } from '@rstest/browser';
import { expect, test } from '@rstest/core';

await commands.resetCleanupLog();
await commands.recordCleanup('file-top-level');

test('keeps file top-level cleanup alive in test 1', async () => {
  expect(await commands.readCleanupLog()).toEqual(['start:file-top-level']);
});

test('keeps file top-level cleanup alive in test 2', async () => {
  expect(await commands.readCleanupLog()).toEqual(['start:file-top-level']);
});
