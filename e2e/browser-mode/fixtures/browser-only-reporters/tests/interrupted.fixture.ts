import { test } from '@rstest/core';

test('fails before interruption', () => {
  throw new Error('failure before interruption');
});

test('waits for interruption', async () => {
  console.log('ready for browser interruption');
  await new Promise<void>(() => {});
});
