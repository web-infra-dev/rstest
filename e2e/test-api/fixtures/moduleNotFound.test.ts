import { expect, it } from '@rstest/core';

declare const __webpack_require__: (id: string) => unknown;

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

it('preserves a cached module and the error thrown by its exports getter', () => {
  const id = 'cache-only';
  const error = new Error('exports getter failed');
  const entry = {
    get exports() {
      throw error;
    },
  };
  Object.assign(require.cache, { [id]: entry });
  try {
    expect.soft(() => __webpack_require__(id)).toThrow(error);
    expect(Object.hasOwn(require.cache, id)).toBe(true);
  } finally {
    delete require.cache[id];
  }
});
