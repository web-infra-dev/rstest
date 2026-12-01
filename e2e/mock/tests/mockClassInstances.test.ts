import { expect, it, rs } from '@rstest/core';
import { Adapter } from '../src/adapter';

rs.mock('../src/adapter');

it('keeps instance implementations and histories separate and tracks calls on the prototype', () => {
  const prototype = rs.mocked(Adapter.prototype.install);
  const a = new Adapter();
  const b = new Adapter();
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
