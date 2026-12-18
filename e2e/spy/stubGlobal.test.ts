import { expect, it, rstest } from '@rstest/core';

declare global {
  var __test_flag__: boolean | undefined;
}

function checkGlobalThis() {
  expect(__test_flag__).toBeTruthy();
}

it('restores a property stubbed with both numeric and string keys', () => {
  rstest.stubGlobal(-1, 'first');
  rstest.stubGlobal('-1', 'second');
  expect(Reflect.get(globalThis, -1)).toBe('second');

  rstest.unstubAllGlobals();

  expect(Object.hasOwn(globalThis, '-1')).toBe(false);
});

it('uses the numeric property key even when String is stubbed', () => {
  let value: unknown;
  try {
    rstest.stubGlobal('String', () => 'wrong-key');
    rstest.stubGlobal(-2, 'stubbed');
    value = Reflect.get(globalThis, -2);
  } finally {
    rstest.unstubAllGlobals();
  }

  expect(value).toBe('stubbed');
  expect(Object.hasOwn(globalThis, '-2')).toBe(false);
});

it('test stubGlobal & unstubAllGlobals', () => {
  const testFlag = '__test_flag__';
  expect(globalThis[testFlag]).toBeUndefined();

  rstest.stubGlobal(testFlag, true);

  checkGlobalThis();

  expect(globalThis[testFlag]).toBeTruthy();

  rstest.unstubAllGlobals();

  expect(globalThis[testFlag]).toBeUndefined();
});
