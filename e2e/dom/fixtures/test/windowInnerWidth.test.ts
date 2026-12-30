import { expect, it } from '@rstest/core';

it('forwards window.innerWidth writes to matchMedia', () => {
  window.innerWidth = 390;
  expect(window.innerWidth).toBe(390);
  expect(matchMedia('(max-width: 767px)').matches).toBe(true);
});
