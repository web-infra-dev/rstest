import { commands } from '@rstest/browser';
import { expect, test } from '@rstest/core';

test('beta can call onlyBeta and cannot call onlyAlpha', async () => {
  expect(await commands.onlyBeta()).toBe('beta:beta');
  await expect(commands.onlyAlpha()).rejects.toThrow(
    /Unknown browser command "onlyAlpha" in project "beta"/,
  );
});
