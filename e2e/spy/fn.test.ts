import { expect, it, rs } from '@rstest/core';

it.each([
  { value: 'log message', type: 'string' },
  { value: 0, type: 'number' },
  { value: null, type: 'null' },
  { value: {}, type: 'object' },
])('reports an invalid rs.fn() argument of type $type', ({ value, type }) => {
  // @ts-expect-error Exercise invalid input from JavaScript callers.
  expect(() => rs.fn(value)).toThrow(
    `rs.fn() expects a function or no argument. Received: ${type}`,
  );
});

it('accepts an explicitly undefined implementation', () => {
  expect(rs.fn(undefined)()).toBeUndefined();
});
