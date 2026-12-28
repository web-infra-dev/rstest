import { expect, it, rstest } from '@rstest/core';

// happy-dom's element.style is a Proxy that reports no property descriptor
// for methods such as setProperty.
it('spies on style.setProperty and restores it', () => {
  const style = document.documentElement.style;

  const spy = rstest.spyOn(style, 'setProperty');
  expect(style.setProperty).toBe(spy);

  style.setProperty('--a', '1');
  expect(spy).toHaveBeenCalledTimes(1);
  expect(spy).toHaveBeenCalledWith('--a', '1');
  expect(style.getPropertyValue('--a')).toBe('1');

  spy.mockImplementation(() => undefined);
  style.setProperty('--c', '3');
  expect(style.getPropertyValue('--c')).toBe('');

  spy.mockRestore();
  expect(style.setProperty).not.toBe(spy);
  expect(rstest.isMockFunction(style.setProperty)).toBe(false);
  expect(typeof style.setProperty).toBe('function');
  style.setProperty('--b', '2');
  expect(style.getPropertyValue('--b')).toBe('2');
  style.removeProperty('--a');
  style.removeProperty('--b');
});
