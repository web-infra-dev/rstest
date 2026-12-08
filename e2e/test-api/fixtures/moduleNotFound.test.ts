import { expect, it } from '@rstest/core';
import './moduleFactoryThis.cjs';

const expectNotFound = async () => {
  try {
    // @ts-expect-error
    const res = await import('404');
    return res;
  } catch {
    return null;
  }
};

it('test expectNotFound error', async () => {
  await expect(expectNotFound()).resolves.toBeNull();
});

it('rejects a missing dynamic import with the module name', async () => {
  // @ts-expect-error The package is intentionally missing.
  const error = await import('aaa').catch((cause: unknown) => cause);
  expect(error).toMatchObject({
    code: 'MODULE_NOT_FOUND',
    message: expect.stringMatching(/Cannot find module ['"]aaa['"]/),
  });
});
