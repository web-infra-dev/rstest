import { commands } from '@rstest/browser';
import { expect, test } from '@rstest/core';

test('alpha can call onlyAlpha and cannot call onlyBeta', async () => {
  expect(await commands.onlyAlpha()).toBe('alpha:alpha');
  await expect(commands.onlyBeta()).rejects.toThrow(
    /Unknown browser command "onlyBeta" in project "alpha"/,
  );
});
