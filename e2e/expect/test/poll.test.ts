import { describe, expect, it, rs } from '@rstest/core';

describe('Expect Poll API', () => {
  it('should run expect poll succeed', async () => {
    const logs: string[] = [];
    setTimeout(() => {
      logs.push('hello world');
    }, 100);

    await expect
      .poll(() => logs.some((log) => log.includes('hello world')))
      .toBeTruthy();
  });

  it.fails('should run expect poll failed when unmatched', async () => {
    const logs: string[] = [];
    setTimeout(() => {
      logs.push('hello world');
    }, 100);

    await expect
      .poll(() => logs.some((log) => log.includes('hello world!')), {
        timeout: 300,
      })
      .toBeTruthy();
  });

  it('should allow handling a failed poll with catch', async () => {
    const error = await expect
      .poll(() => false, { timeout: 10 })
      .toBe(true)
      .catch((error: Error) => error);

    expect(error).toHaveProperty('message', 'Matcher did not succeed in 10ms');
  });

  it('should allow awaiting a poll through finally', async () => {
    const onFinally = rs.fn();
    await expect
      .poll(() => true)
      .toBe(true)
      .finally(onFinally);
    expect(onFinally).toHaveBeenCalledTimes(1);
  });

  it('should advance fake timers between checks', async () => {
    rs.useFakeTimers();
    try {
      let ready = false;
      setTimeout(() => {
        ready = true;
      }, 500);

      await expect
        .poll(() => ready, { interval: 50, timeout: 2_000 })
        .toBe(true);
    } finally {
      rs.useRealTimers();
    }
  });

  it('should move a fake Date forward between checks', async () => {
    rs.useFakeTimers();
    try {
      const start = Date.now();

      await expect
        .poll(() => Date.now() - start, { interval: 50, timeout: 2_000 })
        .toBeGreaterThanOrEqual(500);
    } finally {
      rs.useRealTimers();
    }
  });

  describe('a poll that outlives its test', () => {
    let leftoverPoll: Promise<void> | undefined;

    it('should leave a poll retrying after the test ends', () => {
      // `then` starts the poll, and the test ends without waiting for it.
      leftoverPoll = expect
        .poll(() => false, { interval: 20, timeout: 300 })
        .toBe(true)
        .then(
          () => {},
          () => {},
        );
    });

    it('should not move the fake clock of a later test', async () => {
      rs.useFakeTimers();
      try {
        const start = Date.now();
        // The leftover poll keeps retrying on real timers until it times out.
        await leftoverPoll;
        expect(Date.now()).toBe(start);
      } finally {
        rs.useRealTimers();
      }
    });
  });
});
