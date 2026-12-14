import { describe, expect, it, rs } from '@rstest/core';

describe('unrestored fake timers with unhandled rejection', () => {
  it('reports an escaped rejection while fake timers remain enabled', () => {
    rs.useFakeTimers();
    void Promise.reject(new Error('UNHANDLED_FAKE_TIMER_REJECTION'));
    expect(1 + 1).toBe(2);
  });
});
