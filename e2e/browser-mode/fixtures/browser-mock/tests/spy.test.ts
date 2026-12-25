import { expect, it, rs } from '@rstest/core';
import { increment } from '../src/increment';

rs.mock('../src/increment', { spy: true });

it('tracks returned promises without reading properties of ordinary objects', async () => {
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
  rs.fn(() => result)();
  expect(reads).toEqual([]);

  const mock = rs.fn(async () => 42);
  await mock();
  expect(mock.mock.settledResults).toEqual([{ type: 'fulfilled', value: 42 }]);
});

it('observes the then method of a promise returned from another frame', async () => {
  const frame = document.createElement('iframe');
  document.body.append(frame);
  try {
    const realm = frame.contentDocument!.defaultView!;
    const result = new Proxy(new realm.Object(), {
      get() {
        throw new Error('Unexpected property read');
      },
    });
    expect(rs.fn(() => result)()).toBe(result);

    const promise = realm.Promise.resolve(42);
    const mock = rs.fn(() => promise);
    expect(await mock()).toBe(42);

    const other = realm.Promise.resolve(43);
    promise.then = other.then.bind(other);
    expect(await mock()).toBe(43);
    expect(mock.mock.settledResults).toEqual([
      { type: 'fulfilled', value: 42 },
      { type: 'fulfilled', value: 43 },
    ]);
  } finally {
    frame.remove();
  }
});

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
