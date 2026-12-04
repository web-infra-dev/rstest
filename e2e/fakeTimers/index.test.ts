import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  rstest,
} from '@rstest/core';

it('loads fake timers and maps error stacks with a stubbed document', () => {
  rstest.stubGlobal('document', {});
  try {
    rstest.useFakeTimers({ now: 0 });
    expect(Date.now()).toBe(0);
    expect(new Error().stack).toMatch(/fakeTimers[/\\]index\.test\.ts:\d+:/);
  } finally {
    rstest.unstubAllGlobals();
    rstest.useRealTimers();
  }
});

describe('fake timers', () => {
  const time1 = new Date('2023-01-01T00:00:00Z');
  const time2 = new Date('2025-01-01T00:00:00Z');
  beforeEach(() => {
    rstest.useFakeTimers();
  });

  afterEach(() => {
    rstest.useRealTimers();
  });

  it('fake system time', async () => {
    expect(rstest.isFakeTimers()).toBe(true);

    rstest.setSystemTime(time1);

    expect(Date.now()).toBe(time1.getTime());

    expect(rstest.getRealSystemTime()).toBeGreaterThan(time2.getTime());

    rstest.useRealTimers();

    expect(rstest.isFakeTimers()).toBe(false);

    expect(Date.now()).toBeGreaterThan(time2.getTime());
  });

  it('runAllTimers', async () => {
    const cb = rstest.fn();
    setTimeout(cb, 0);
    expect(cb).toHaveBeenCalledTimes(0);

    rstest.runAllTimers();
    expect(cb).toHaveBeenCalledTimes(1);

    rstest.runAllTimers();
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('advanceTimersByTime', async () => {
    const cb = rstest.fn();
    const cb1 = rstest.fn();
    setTimeout(cb, 100);
    setTimeout(cb1, 200);

    rstest.advanceTimersByTime(200);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb1).toHaveBeenCalledTimes(1);
  });

  it('advanceTimersByTime with string duration', async () => {
    const cb = rstest.fn();
    setTimeout(cb, 1000);

    rstest.advanceTimersByTime('00:01');

    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('advanceTimersToNextTimer', () => {
    const cb = rstest.fn();
    const cb1 = rstest.fn();
    setTimeout(cb, 100);
    setTimeout(cb1, 200);

    rstest.advanceTimersToNextTimer();
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb1).toHaveBeenCalledTimes(0);
  });

  it('getTimerCount', () => {
    const cb = rstest.fn();
    const cb1 = rstest.fn();
    setTimeout(cb, 100);
    setTimeout(cb1, 200);

    expect(rstest.getTimerCount()).toBe(2);

    rstest.runAllTimers();
    expect(rstest.getTimerCount()).toBe(0);
  });

  it('jumpTimersByTime', () => {
    rstest.setSystemTime(0);
    const cb = rstest.fn();
    setInterval(cb, 100);

    rstest.jumpTimersByTime(1000);

    expect(cb).toHaveBeenCalledTimes(1);
    expect(Date.now()).toBe(1000);
  });

  it('setTimerTickMode', async () => {
    rstest.setSystemTime(0);
    const result = new Promise((resolve) => {
      setTimeout(() => resolve(Date.now()), 100);
    });

    rstest.setTimerTickMode({ mode: 'nextAsync' });

    await expect(result).resolves.toBe(100);
  });

  it('should work with node:timers', async () => {
    const { setTimeout } = require('node:timers');
    const cb = rstest.fn();
    const cb1 = rstest.fn();
    setTimeout(cb, 100);
    setTimeout(cb1, 200);

    expect(rstest.getTimerCount()).toBe(2);

    rstest.runAllTimers();
    expect(rstest.getTimerCount()).toBe(0);

    let i = 0;

    await expect
      .poll(() => {
        i++;
        return i;
      })
      .toBe(3);
  });
});

describe('setSystemTime without a prior useFakeTimers', () => {
  const pinned = new Date('2025-01-01T00:00:00.000Z');

  afterEach(() => {
    rstest.useRealTimers();
  });

  it('pins the clock on its own', () => {
    rstest.setSystemTime(pinned);

    expect(new Date().toISOString()).toBe('2025-01-01T00:00:00.000Z');
    expect(Date.now()).toBe(pinned.getTime());
  });

  it('upgrades to fake timers while keeping the pinned time', () => {
    rstest.setSystemTime(pinned);
    rstest.useFakeTimers();

    expect(Date.now()).toBe(pinned.getTime());

    const cb = rstest.fn();
    setTimeout(cb, 1000);
    rstest.advanceTimersByTime(1000);
    expect(cb).toHaveBeenCalledTimes(1);
  });
});
