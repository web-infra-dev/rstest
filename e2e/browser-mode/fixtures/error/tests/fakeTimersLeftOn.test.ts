import { expect, it, rstest } from '@rstest/core';

it('fakes the timers and never restores them', () => {
  rstest.useFakeTimers();

  expect(rstest.isFakeTimers()).toBe(true);
});
