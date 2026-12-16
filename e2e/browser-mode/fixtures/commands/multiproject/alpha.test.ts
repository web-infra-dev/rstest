import { commands, createCommandsClient } from '@rstest/browser';
import { expect, test } from '@rstest/core';

const alphaClient = createCommandsClient<{
  onlyAlpha: (ctx: unknown) => string;
}>();

test('alpha can call onlyAlpha and cannot call onlyBeta', async () => {
  expect(await alphaClient.onlyAlpha()).toBe('alpha:alpha');
  expect(await commands.onlyAlpha()).toBe('alpha:alpha');
  await expect(commands.onlyBeta()).rejects.toThrow(
    /Unknown browser command "onlyBeta" in project "alpha"/,
  );
});
