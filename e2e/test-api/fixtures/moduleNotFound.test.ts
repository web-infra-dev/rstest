import { expect, it } from '@rstest/core';

const expectNotFound = async () => {
  try {
    // @ts-expect-error
    const res = await import('404');
    return res;
  } catch {
    return null;
  }
};

const unexpectNotFound = async () => {
  // @ts-expect-error
  return import('aaa');
};

it('test expectNotFound error', async () => {
  await expect(expectNotFound()).resolves.toBeNull();
});

it('reports the missing module name', async () => {
  await expect(unexpectNotFound()).rejects.toThrowError(
    /Cannot find module ['"]aaa['"]/,
  );
});

it('preserves an exception thrown by a module factory', () => {
  expect(() => require('./moduleFactoryThis.cjs')).toThrow(TypeError);
});
