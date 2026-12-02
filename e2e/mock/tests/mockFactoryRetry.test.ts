import { expect, it, rs } from '@rstest/core';

const firstLoadError = new Error('first load');
const failOnce = () =>
  rs
    .fn(() => ({ foo: 'mocked' }))
    .mockImplementationOnce(() => {
      throw firstLoadError;
    });

const esmFactory = failOnce();
const cjsFactory = failOnce();
rs.mock('../src/sum', () => esmFactory());
rs.mockRequire('../src/cjsExports/callable.cjs', () => cjsFactory());

it('retries rs.mock after importMock rejects', async () => {
  const load = () => rs.importMock('../src/sum');
  await expect(load()).rejects.toBe(firstLoadError);
  expect((await import('../src/sum')).foo).toBe('mocked');
  await expect(load()).resolves.toMatchObject({ foo: 'mocked' });
  expect(esmFactory).toHaveBeenCalledTimes(2);
});

it('retries rs.doMock after a dynamic import rejects', async () => {
  const factory = failOnce();
  rs.doMock('../src/foo', () => factory());

  const load = () => import('../src/foo');
  await expect(load()).rejects.toBe(firstLoadError);
  await expect(rs.importMock('../src/foo')).resolves.toMatchObject({
    foo: 'mocked',
  });
  expect((await load()).foo).toBe('mocked');
  expect(factory).toHaveBeenCalledTimes(2);
});

it('retries rs.mockRequire after requireMock throws', () => {
  const load = () => rs.requireMock('../src/cjsExports/callable.cjs');
  expect(load).toThrow(firstLoadError);
  const result = require('../src/cjsExports/callable.cjs');
  expect(result.foo).toBe('mocked');
  expect(load()).toBe(result);
  expect(cjsFactory).toHaveBeenCalledTimes(2);
});

it('retries rs.doMockRequire after require throws', () => {
  const factory = failOnce();
  rs.doMockRequire('../src/cjsModule.cts', () => factory());

  const load = () => require('../src/cjsModule.cts');
  expect(load).toThrow(firstLoadError);
  const result = rs.requireMock('../src/cjsModule.cts');
  expect(result).toEqual({ foo: 'mocked' });
  expect(load()).toBe(result);
  expect(factory).toHaveBeenCalledTimes(2);
});

it('keeps a replacement loaded before the previous factory throws', () => {
  const load = () => require('../src/cjsModule.cts');
  let calls = 0;
  rs.doMockRequire('../src/cjsModule.cts', () => {
    rs.doMockRequire('../src/cjsModule.cts', () => ({ generation: ++calls }));
    load();
    throw new Error('replaced during initialization');
  });

  expect(load).toThrow('replaced during initialization');
  expect(load().generation).toBe(1);
  expect(calls).toBe(1);
});
