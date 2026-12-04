import { expect, test } from '@rstest/core';

if (process.env.RSTEST_PARTIAL_RESULTS === '1') {
  test('passes before the signal', () => {
    expect(1).toBe(1);
  });
  test('fails before the signal', () => {
    throw new Error('failure before interruption');
  });
}

test('waits for the signal', async () => {
  console.log('ready for interruption');
  await new Promise<void>(() => {});
});
