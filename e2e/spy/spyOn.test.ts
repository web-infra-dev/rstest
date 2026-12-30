import { describe, expect, it, rstest } from '@rstest/core';
import * as utils from './fixtures/util';

describe('test spyOn', () => {
  it('spies on a non-configurable inherited setter without changing the prototype', () => {
    class Signal {
      stored = 0;
      get value() {
        return this.stored;
      }
      set value(next: number) {
        this.stored = next;
      }
    }
    Object.defineProperty(Signal.prototype, 'value', { configurable: false });
    const signal = new Signal();
    const setter = rstest.spyOn(signal, 'value', 'set');
    signal.value = 2;
    expect(signal.value).toBe(2);
    expect(setter).toHaveBeenCalledWith(2);
    new Signal().value = 3;
    expect(setter).toHaveBeenCalledTimes(1);

    setter.mockRestore();
    expect(Object.hasOwn(signal, 'value')).toBe(false);
  });

  it('spyOn', () => {
    const sayHi = () => 'hi';
    const hi = {
      sayHi,
    };
    const spy = rstest.spyOn(hi, 'sayHi');

    expect(hi.sayHi()).toBe('hi');

    expect(spy).toHaveBeenCalled();

    spy.mockImplementation(() => 'hello');

    expect(hi.sayHi()).toBe('hello');

    spy.mockRestore();

    expect(hi.sayHi()).toBe('hi');

    expect(hi.sayHi).toEqual(sayHi);

    spy.mockImplementation(() => 'mocked');

    expect(hi.sayHi()).toBe('hi');
  });

  it('isMockFunction', () => {
    const hi = {
      sayHi: () => 'hi',
    };
    const spy = rstest.spyOn(hi, 'sayHi');

    expect(rstest.isMockFunction(spy)).toBeTruthy();
    expect(rstest.isMockFunction(hi.sayHi)).toBeTruthy();

    spy.mockRestore();
    expect(rstest.isMockFunction(hi.sayHi)).toBeFalsy();
  });

  it('spyOn import', () => {
    expect(() => {
      // @ts-expect-error test
      utils.sayHi = () => 'hello';
    }).toThrowError(
      'Cannot set property sayHi of #<Object> which has only a getter',
    );

    const spy = rstest.spyOn(utils, 'sayHi');

    expect(utils.sayHi()).toBe('hi');

    expect(utils.sayHi).toBeCalled();

    spy.mockImplementation(() => 'hello');

    expect(utils.sayHi()).toBe('hello');

    spy.mockReset();

    expect(utils.sayHi()).toBe('hi');
  });

  it('spyOn dynamic import', async () => {
    const util1 = await import('./fixtures/util');
    const spy = rstest.spyOn(util1, 'sayHi');

    expect(util1.sayHi()).toBe('hi');
    expect(util1.sayHi).toBeCalled();

    spy.mockImplementation(() => 'hello');

    expect(util1.sayHi()).toBe('hello');

    spy.mockReset();
    expect(util1.sayHi()).toBe('hi');
  });

  it('spyOn a symbol-keyed method', () => {
    const read = Symbol('read');
    const store = {
      [read]: () => 'stored',
    };
    const spy = rstest.spyOn(store, read).mockReturnValue('mocked');

    expect(store[read]()).toBe('mocked');
    expect(spy).toHaveBeenCalledTimes(1);

    spy.mockRestore();
    expect(store[read]()).toBe('stored');
  });

  it('spyOn re-spy', () => {
    const hi = {
      sayHi: () => 'hi',
    };
    rstest.spyOn(hi, 'sayHi').mockImplementation(() => 'hello');

    expect(hi.sayHi()).toBe('hello');
    // should get the same spy instance
    expect(rstest.spyOn(hi, 'sayHi')).toBeCalled();
  });

  it('spyOn a Proxy that reports no property descriptor', () => {
    const greet = () => 'hi';
    const target = { greet };
    const proxy = new Proxy(target, {
      getOwnPropertyDescriptor: () => undefined,
    });

    const spy = rstest.spyOn(proxy, 'greet');
    expect(proxy.greet).toBe(spy);
    expect(proxy.greet()).toBe('hi');
    expect(spy).toHaveBeenCalledTimes(1);

    spy.mockImplementation(() => 'mocked');
    expect(proxy.greet()).toBe('mocked');

    spy.mockRestore();
    expect(proxy.greet).toBe(greet);
    expect(proxy.greet()).toBe('hi');
    expect(Object.hasOwn(target, 'greet')).toBe(true);
  });

  it('spyOn does not read an inherited getter again while installing', () => {
    let reads = 0;
    const implementations = [() => 'first', () => 'second', () => 'third'];
    const proto = {
      get method() {
        return implementations[reads++];
      },
    };
    const instance = Object.create(proto) as { method: () => string };

    const spy = rstest.spyOn(instance, 'method');
    expect(reads).toBe(2);
    expect(instance.method()).toBe('third');
    expect(spy).toHaveBeenCalledTimes(1);

    spy.mockRestore();
    expect(Object.hasOwn(instance, 'method')).toBe(false);
  });
});
