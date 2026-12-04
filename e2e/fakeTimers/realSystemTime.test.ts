import { expect, it, rstest } from '@rstest/core';

it('reads real system time when Date.now is mocked', () => {
  const before = Date.now();
  const spy = rstest.spyOn(Date, 'now').mockReturnValue(0);
  try {
    expect(rstest.getRealSystemTime()).toBeGreaterThanOrEqual(before);
    rstest.useFakeTimers({ now: 0 });
    expect(Date.now()).toBe(0);
    expect(rstest.getRealSystemTime()).toBeGreaterThanOrEqual(before);
  } finally {
    rstest.useRealTimers();
    spy.mockRestore();
  }
});
