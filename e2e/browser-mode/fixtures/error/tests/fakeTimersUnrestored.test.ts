import { describe, expect, it, rs } from '@rstest/core';

describe('unrestored fake timers', () => {
  it('finishes the file even when fake timers remain enabled', () => {
    rs.useFakeTimers();
    expect(rs.isFakeTimers()).toBe(true);
  });
});
