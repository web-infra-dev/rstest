import { afterAll, describe, expect, it, rstest } from '@rstest/core';

describe('test spy', () => {
  it('observes a returned Promise only once', async () => {
    const promise = Promise.resolve('ok');
    const then = rstest.spyOn(promise, 'then');
    const mock = rstest.fn(() => promise);

    expect(mock()).toBe(promise);
    expect(then).toHaveBeenCalledTimes(1);
    await promise;
    expect(mock).toHaveResolvedWith('ok');
  });

  it('does not track property reads on a Proxy returned by a mock', () => {
    const reads: PropertyKey[] = [];
    const result = new Proxy(
      {},
      {
        get(target, key) {
          reads.push(key);
          return Reflect.get(target, key);
        },
      },
    );
    const mock = rstest.fn(() => result);

    const returned = mock();
    expect(reads).toEqual([]);
    expect(returned).toBe(result);
    expect(mock.mock.settledResults).toEqual([]);
  });

  afterAll(() => {
    rstest.resetAllMocks();
  });

  it('rstest.fn -> mockName', () => {
    const sayHi = rstest.fn((name: string) => `hi ${name}`);
    const sayHello = rstest.fn(function sayHelloFn(name: string) {
      return `hello ${name}`;
    });

    expect(sayHi._isMockFunction).toBeTruthy();
    expect(sayHi.getMockName()).toBe('rstest.fn()');
    expect(sayHello.getMockName()).toBe('sayHelloFn');

    sayHi.mockName('sayHi');
    expect(sayHi.getMockName()).toBe('sayHi');
  });

  it('rstest.fn -> mock properties', () => {
    const sayHi = rstest.fn((name: string) => `hi ${name}`);
    const sayHello = rstest.fn((name: string) => `hello ${name}`);

    const res = sayHi('bob');

    expect(res).toBe('hi bob');

    expect(sayHi.mock.calls).toEqual([['bob']]);
    expect(sayHi.mock.lastCall).toEqual(['bob']);

    expect(sayHi.mock.results).toEqual([
      {
        type: 'return',
        value: 'hi bob',
      },
    ]);

    expect(sayHi).toHaveBeenCalledTimes(1);
    expect(sayHi).toHaveBeenCalledWith('bob');
    expect(sayHello).not.toHaveBeenCalled();

    sayHi('Tom');
    expect(sayHi).toHaveBeenLastCalledWith('Tom');
    expect(sayHi).toHaveBeenCalledTimes(2);
  });

  it('rstest.fn -> mock.instance', () => {
    const MyClass = rstest.fn();
    const a = new MyClass();
    const b = new MyClass();
    expect(MyClass.mock.instances).toEqual([a, b]);
  });

  it('rstest.fn -> mock.contexts', () => {
    const sayHi = rstest.fn(function mockFn(this: any) {
      return `hi ${this?.name || ''}`;
    });

    expect(sayHi()).toBe('hi ');
    expect(sayHi.call({ name: 'bob' })).toBe('hi bob');

    expect(sayHi.call({ name: 'tom' })).toBe('hi tom');

    expect(sayHi.mock.contexts).toEqual([
      undefined,
      { name: 'bob' },
      { name: 'tom' },
    ]);
  });

  it('rstest.fn -> mockImplementation', () => {
    const sayHi = rstest.fn();

    expect(sayHi.getMockImplementation()).toBeUndefined();

    const res = sayHi('bob');

    expect(res).toBeUndefined();

    const sayHiImpl = (name: string) => `hi ${name}`;

    sayHi.mockImplementation(sayHiImpl).mockImplementationOnce(() => 'hi');

    expect(sayHi('bob')).toBe('hi');

    expect(sayHi('bob')).toBe('hi bob');

    expect(sayHi.getMockImplementation()).toEqual(sayHiImpl);

    expect(sayHi('tom')).toBe('hi tom');

    expect(sayHi).toHaveBeenCalledTimes(4);
  });

  it('mockImplementation types', async () => {
    // overload
    const fs = { readFileSync() {} } as any as typeof import('node:fs');
    rstest.spyOn(fs, 'readFileSync').mockImplementation(() => 'str');
    rstest
      .spyOn(fs, 'readFileSync')
      .mockImplementation(() => Buffer.from('buf'));
    rstest.fn(fs.readFileSync).mockImplementation(() => 'str');
    rstest.fn(fs.readFileSync).mockImplementation(() => Buffer.from('buf'));

    // union
    interface Handler {
      (v: number): number;
      other: (v: number) => number;
    }
    rstest.fn<Handler>().mockImplementation((v) => v + 1);
  });

  it('rstest.fn -> mock clear / reset / restore', () => {
    const sayHi = rstest.fn(function sayHiFn(name: string) {
      return `hi ${name}`;
    });
    const sayHello = rstest.fn();

    expect(sayHi.getMockName()).toBe('sayHiFn');
    sayHi.mockImplementation(() => 'hi');
    sayHello.mockImplementation(() => 'hello');

    expect(sayHi('bob')).toBe('hi');
    expect(sayHello('bob')).toBe('hello');

    sayHi.mockName('sayHi');
    expect(sayHi.getMockName()).toBe('sayHi');

    expect(sayHi.mock.calls).toEqual([['bob']]);

    sayHi.mockClear();
    sayHello.mockClear();

    expect(sayHi.getMockName()).toBe('sayHi');

    expect(sayHi.mock.calls).toEqual([]);

    expect(sayHi).toHaveBeenCalledTimes(0);

    expect(sayHi('bob')).toBe('hi');
    expect(sayHello()).toBe('hello');

    sayHi.mockReset();
    sayHello.mockReset();

    expect(sayHi.getMockName()).toBe('sayHi');

    expect(sayHi.mock.calls).toEqual([]);

    expect(sayHi('bob')).toBe('hi bob');
    expect(sayHello()).toBeUndefined();

    sayHi.mockRestore();
    sayHello.mockRestore();

    expect(sayHi.getMockName()).toBe('sayHiFn');
    expect(sayHello.getMockName()).toBe('rstest.fn()');
  });

  it('rstest.fn -> mock returns', () => {
    const sayHi = rstest.fn();

    const res = sayHi('bob');

    expect(res).toBeUndefined();

    expect(sayHi).toHaveReturned();

    expect(sayHi.getMockImplementation()).toBeUndefined();

    sayHi.mockReturnValue('hi').mockReturnValueOnce('hello');

    expect(sayHi.getMockImplementation()).toBeDefined();

    expect(sayHi()).toBe('hello');

    expect(sayHi()).toBe('hi');

    expect(sayHi()).toBe('hi');

    expect(sayHi).toHaveBeenCalledTimes(4);

    sayHi.mockReset();

    expect(sayHi()).toBeUndefined();
  });

  it('restoreAllMocks restores spies without resetting mock functions', () => {
    const mock = rstest.fn().mockReturnValue('mocked');
    const object = { method: () => 'original' };
    const spy = rstest.spyOn(object, 'method').mockReturnValue('spied');

    expect(mock()).toBe('mocked');
    expect(object.method()).toBe('spied');

    rstest.restoreAllMocks();

    expect(mock()).toBe('mocked');
    expect(mock.mock.calls).toEqual([[], []]);
    expect(object.method()).toBe('original');
    expect(spy.mock.calls).toEqual([[]]);
  });

  it('rstest.fn -> mock throws', () => {
    const sayHi = rstest
      .fn(() => 'hi')
      .mockThrow(new Error('default error'))
      .mockThrowOnce(new Error('once error'));

    expect(() => sayHi()).toThrowError('once error');
    expect(() => sayHi()).toThrowError('default error');
    expect(sayHi.mock.results).toEqual([
      { type: 'throw', value: new Error('once error') },
      { type: 'throw', value: new Error('default error') },
    ]);
  });

  it('rstest.fn -> mock async returns', async () => {
    const sayHi = rstest.fn(() => Promise.resolve(''));

    await expect(sayHi()).resolves.toBe('');

    sayHi.mockResolvedValue('hi').mockResolvedValueOnce('hello');

    await expect(sayHi()).resolves.toBe('hello');

    await expect(sayHi()).resolves.toBe('hi');

    expect(sayHi).toHaveResolved();
    expect(sayHi).toHaveResolvedTimes(3);
    expect(sayHi).toHaveResolvedWith('hi');
    expect(sayHi).not.toHaveResolvedWith('hi1');

    sayHi
      .mockRejectedValue(new Error('hi'))
      .mockRejectedValueOnce(new Error('hello'));

    await expect(sayHi()).rejects.toThrowError('hello');
    await expect(sayHi()).rejects.toThrowError('hi');
  });

  it('rstest.fn -> results stay in call order when a mock calls itself', async () => {
    const depth = rstest.fn((n: number): number =>
      n > 0 ? depth(n - 1) + 1 : 0,
    );
    const asyncDepth = rstest.fn(async (n: number): Promise<number> =>
      n > 0 ? (await asyncDepth(n - 1)) + 1 : 0,
    );

    expect(depth(2)).toBe(2);
    await expect(asyncDepth(2)).resolves.toBe(2);

    expect(depth).toHaveNthReturnedWith(1, 2);
    expect(depth).toHaveNthReturnedWith(3, 0);
    expect(asyncDepth).toHaveResolvedTimes(3);
    expect(asyncDepth).toHaveNthResolvedWith(1, 2);
  });

  it('rstest.fn -> mock return this', () => {
    const sayHi = rstest.fn(function mockFn(this: any) {
      return `hi ${this?.name}`;
    });

    expect(sayHi.call({ name: 'bob' })).toBe('hi bob');

    sayHi.mockReturnThis();
    expect(sayHi.call({ name: 'bob' })).toEqual({ name: 'bob' });
  });
});
