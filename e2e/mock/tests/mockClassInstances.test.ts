import { expect, it, rs } from '@rstest/core';
import { Adapter, Client } from '../src/adapter';

rs.mock('../src/adapter');

it('keeps instance implementations and histories separate and tracks calls on the prototype', () => {
  const prototype = rs.mocked(Adapter.prototype.install);
  const a = new Adapter();
  const b = new Adapter();
  expect(Object.hasOwn(a, 'install')).toBe(false);
  const install = rs.spyOn(a, 'install');
  expect(rs.isMockFunction(install)).toBe(true);
  expect(a.install).toBe(install);
  expect(a).toBeInstanceOf(Adapter);
  expect('install' in a).toBe(true);
  expect(Object.getOwnPropertyDescriptor(a, 'install')).toBeUndefined();
  expect(Object.keys(a)).not.toContain('install');
  prototype.mockReturnValue('default').mockReturnValueOnce('once');
  rs.mocked(a.install).mockReturnValue('custom');

  expect(a.install('a')).toBe('custom');
  expect(b.install('b')).toBe('once');
  expect(b.install('c')).toBe('default');
  expect(a.install).toHaveBeenCalledTimes(1);
  expect(b.install).toHaveBeenCalledTimes(2);
  expect(prototype.mock.calls).toEqual([['a'], ['b'], ['c']]);
  expect(prototype.mock.contexts).toEqual([a, b, b]);
  expect(prototype.mock.results.map((result) => result.value)).toEqual([
    'custom',
    'once',
    'default',
  ]);
  expect(prototype.mock.invocationCallOrder).toEqual([
    ...rs.mocked(a.install).mock.invocationCallOrder,
    ...rs.mocked(b.install).mock.invocationCallOrder,
  ]);

  rs.clearAllMocks();
  expect(a.install).not.toHaveBeenCalled();
  expect(b.install).not.toHaveBeenCalled();
  expect(prototype).not.toHaveBeenCalled();
  expect(a.install('again')).toBe('custom');
  rs.resetAllMocks();
  expect(a.install('reset')).toBeUndefined();
  expect(b.install('reset')).toBeUndefined();
});

it('allows a proxy to expose only the string keys of a mocked instance', () => {
  const instance = Object.assign(new Adapter(), { label: 'adapter' });
  const proxy = new Proxy(instance, { ownKeys: Object.getOwnPropertyNames });

  expect(Object.keys(proxy)).toEqual(['label']);
  expect(proxy.install).toBe(instance.install);
});

it('inspects inherited implementations without consuming one-time overrides', () => {
  const Service = rs.mockObject(
    class {
      read() {
        return 'real';
      }
    },
  );
  const prototype = rs.mocked(Service.prototype.read);
  const read = rs.mocked(new Service().read);
  const fallback = () => 'default';
  const first = () => 'first';
  const last = () => 'last';
  const local = () => 'local';

  prototype.mockImplementation(fallback);
  expect(read.getMockImplementation()).toBe(fallback);
  prototype.mockImplementationOnce(first).mockImplementationOnce(last);
  read.mockImplementation(local);
  expect(read.getMockImplementation()).toBe(local);
  expect(read()).toBe('local');
  read.mockReset();
  expect(read.getMockImplementation()).toBe(last);
  expect(read()).toBe('first');
  expect(read()).toBe('last');
  expect(read.getMockImplementation()).toBe(fallback);
});

it('preserves mocked properties of callable methods', () => {
  const a = new Client();
  const b = new Client();
  const request = Client.prototype.request;
  rs.mocked(request.get).mockReturnValue('response');
  expect(rs.isMockFunction(a.request.get)).toBe(true);
  expect(Object.keys(a.request)).toContain('get');
  expect(a.request.get('/a')).toBe('response');
  expect(request.get).toHaveBeenCalledWith('/a');
  rs.mocked(a.request).mockReturnValue('custom');
  expect(a.request('/a')).toBe('custom');
  expect(b.request).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledTimes(1);
});

it('keeps instance methods isolated when weak collection methods are mocked', () => {
  const get = rs.spyOn(WeakMap.prototype, 'get').mockReturnValue(undefined);
  const has = rs.spyOn(WeakSet.prototype, 'has').mockReturnValue(false);
  const add = rs.spyOn(WeakSet.prototype, 'add');
  let results: string[];
  let internalCalls: number[];
  try {
    const Service = rs.mockObject(
      class {
        read() {
          return 'real';
        }
      },
    );
    const first = new Service();
    const second = new Service();
    rs.mocked(Service.prototype.read).mockReturnValue('default');
    rs.mocked(first.read).mockReturnValue('first');
    results = [second.read()];
    second.read = () => 'second';
    results.push(first.read(), second.read(), Service.prototype.read());
    internalCalls = [get, has, add].map((spy) => spy.mock.calls.length);
  } finally {
    add.mockRestore();
    has.mockRestore();
    get.mockRestore();
  }
  expect(results).toEqual(['default', 'first', 'second', 'default']);
  expect(internalCalls).toEqual([0, 0, 0]);
});

it('keeps mock helpers local when the original method is already mocked', () => {
  const read = Object.assign(
    rs.fn(() => 'default'),
    { label: 'reader' },
  );
  class Service {
    declare read: typeof read;
  }
  Service.prototype.read = read;
  const { Service: MockService } = rs.mockObject({ Service });
  const a = new MockService();
  const b = new MockService();

  a.read.mockReturnValue('local');
  expect(a.read()).toBe('local');
  expect(b.read()).toBe('default');
  expect(a.read.label).toBe('reader');
  a.read.mockClear();
  expect(a.read).not.toHaveBeenCalled();
  expect(b.read).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(2);
});
