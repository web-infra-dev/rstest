import { commands } from '@rstest/browser';
import { expect, test } from '@rstest/core';

await commands.getMeta();

test('unreachable during collect', () => {
  expect(true).toBe(true);
});
