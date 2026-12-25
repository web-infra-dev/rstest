import { expect, it, rs } from '@rstest/core';
import { increment } from '../src/increment';

rs.mock('../src/increment', { spy: true });

it('spy mode preserves the original implementation and tracks calls', () => {
  expect(increment(1)).toBe(2);
  expect(rs.isMockFunction(increment)).toBe(true);
  expect(increment).toHaveBeenCalledWith(1);
  expect(increment).toHaveReturnedWith(2);
});

it('spy mode allows overriding and resetting the implementation', () => {
  rs.mocked(increment).mockImplementation((num: number) => num + 100);
  expect(increment(1)).toBe(101);

  rs.mocked(increment).mockReset();
  expect(increment(1)).toBe(2);
});

it('restoreAllMocks preserves mock implementations and restores object spies', () => {
  const mock = rs.fn().mockReturnValue('mocked');
  const object = { method: () => 'original' };
  const spy = rs.spyOn(object, 'method').mockReturnValue('spied');

  expect(mock()).toBe('mocked');
  expect(object.method()).toBe('spied');

  rs.restoreAllMocks();

  expect(mock()).toBe('mocked');
  expect(mock.mock.calls).toEqual([[], []]);
  expect(object.method()).toBe('original');
  expect(spy.mock.calls).toEqual([[]]);
});

it('restores both sides of a spied accessor', () => {
  const target = {
    stored: 0,
    get value() {
      return this.stored;
    },
    set value(next: number) {
      this.stored = next;
    },
  };
  const original = Object.getOwnPropertyDescriptor(target, 'value');
  const inherited = Object.create(
    Object.freeze({
      get value() {
        return 1;
      },
    }),
  );
  const getter = rs.spyOn(inherited, 'value', 'get').mockReturnValue(2);
  expect(inherited.value).toBe(2);
  expect(getter).toHaveBeenCalledTimes(1);
  rs.spyOn(target, 'value', 'set');
  rs.spyOn(target, 'value', 'get');

  rs.restoreAllMocks();

  expect(Object.getOwnPropertyDescriptor(target, 'value')).toEqual(original);
  expect(Object.hasOwn(inherited, 'value')).toBe(false);
  expect(inherited.value).toBe(1);
});
