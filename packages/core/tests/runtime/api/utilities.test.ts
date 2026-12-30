import {
  createRstestUtilities,
  disposeRstestUtilities,
  restoreScopedEntry,
} from '../../../src/runtime/api/utilities';
import { setRealTimers } from '../../../src/runtime/util';
import { createUtilities } from './helpers';

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('rstest utilities per-file reset', () => {
  it('returns polling config detached from current and reset state', async () => {
    const rs = await createUtilities();
    rs.setConfig({ testTimeout: 2000 });
    const config = rs.getConfig();
    config.expect.poll.timeout = 0;
    config.expect.poll.interval = 0;
    expect(rs.getConfig().expect.poll).toEqual({ interval: 50, timeout: 1000 });

    config.expect.poll = { interval: 1, timeout: 1 };
    rs.resetConfig();
    expect(rs.getConfig()).toMatchObject({
      testTimeout: 1000,
      expect: { poll: { interval: 50, timeout: 1000 } },
    });
  });

  it('exposes project and repeats in getConfig and restores repeats on resetConfig', async () => {
    const rs = await createUtilities({
      project: 'web',
      runtimeConfig: { repeats: 2 },
    });

    expect(rs.getConfig()).toMatchObject({
      project: 'web',
      repeats: 2,
    });

    rs.setConfig({ repeats: 5 });
    expect(rs.getConfig()).toMatchObject({
      project: 'web',
      repeats: 5,
    });

    rs.resetConfig();
    expect(rs.getConfig()).toMatchObject({
      project: 'web',
      repeats: 2,
    });
  });

  it('preserves mocks on file initialization until VM disposal is requested', async () => {
    const rs = await createUtilities();
    const target = { method: () => 'original' };
    const mock = rs.spyOn(target, 'method').mockReturnValue('mocked');
    const captured = target.method;
    target.method();
    try {
      await createRstestUtilities();
      expect(target.method).toBe(mock);
      expect(mock).toHaveBeenCalledTimes(1);
      expect(target.method()).toBe('mocked');

      disposeRstestUtilities();
      expect(target.method()).toBe('original');
      expect(mock).not.toHaveBeenCalled();
      expect(captured()).toBe('original');
    } finally {
      mock.mockRestore();
    }
  });

  it('restarts invocationCallOrder numbering for the next file', async () => {
    const rs1 = await createUtilities();
    const first = rs1.fn();
    first();
    first();
    expect(first.mock.invocationCallOrder).toEqual([1, 2]);

    // Next file reuses the singleton; the reset must rewind the shared
    // counter, mirroring the previous per-file utilities rebuild.
    const rs2 = await createUtilities();
    const second = rs2.fn();
    second();
    expect(second.mock.invocationCallOrder).toEqual([1]);
  });
});

describe('rstest utilities wait APIs', () => {
  beforeEach(() => {
    setRealTimers();
  });

  it('waitFor retries until callback stops throwing', async () => {
    const rs = await createUtilities();

    let attempts = 0;
    const result = await rs.waitFor(
      () => {
        attempts += 1;
        if (attempts < 3) {
          throw new Error(`attempt ${attempts}`);
        }
        return 'ok';
      },
      { timeout: 200, interval: 5 },
    );

    expect(result).toBe('ok');
    expect(attempts).toBe(3);
  });

  it('waitFor throws the latest callback error after timeout', async () => {
    const rs = await createUtilities();

    let attempts = 0;
    await rs
      .waitFor(
        () => {
          attempts += 1;
          throw new Error(`attempt ${attempts}`);
        },
        { timeout: 30, interval: 5 },
      )
      .then(() => {
        throw new Error('expected waitFor to throw');
      })
      .catch((error) => {
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toBe(`attempt ${attempts}`);
      });

    expect(attempts).toBeGreaterThan(1);
  });

  it('waitFor rejects when callback succeeds after timeout', async () => {
    const rs = await createUtilities();

    await expect(
      rs.waitFor(async () => {
        await sleep(30);
        return 'late-success';
      }, 10),
    ).rejects.toThrow('waitFor timed out in 10ms');
  });

  it('waitUntil retries until callback returns a truthy value', async () => {
    const rs = await createUtilities();

    let attempts = 0;
    const result = await rs.waitUntil(
      () => {
        attempts += 1;
        return attempts >= 3 ? 'ready' : '';
      },
      { timeout: 200, interval: 5 },
    );

    expect(result).toBe('ready');
    expect(attempts).toBe(3);
  });

  it('waitUntil throws on timeout and accepts number options', async () => {
    const rs = await createUtilities();

    await expect(rs.waitUntil(() => false, 20)).rejects.toThrow(
      'waitUntil timed out in 20ms',
    );
  });

  it('waitUntil rejects truthy values returned after timeout', async () => {
    const rs = await createUtilities();

    await expect(
      rs.waitUntil(async () => {
        await sleep(30);
        return 'late-ready';
      }, 10),
    ).rejects.toThrow('waitUntil timed out in 10ms');
  });

  it('wait APIs still work when fake timers are enabled', async () => {
    const rs = await createUtilities();

    rs.useFakeTimers();

    let attempts = 0;
    const result = await rs.waitUntil(
      () => {
        attempts += 1;
        return attempts > 2 ? 'done' : undefined;
      },
      { timeout: 200, interval: 5 },
    );

    expect(result).toBe('done');
    expect(attempts).toBe(3);

    rs.useRealTimers();
  });

  it('waitFor advances fake timers by the interval before each check', async () => {
    const rs = await createUtilities();
    rs.useFakeTimers({ now: 0 });

    try {
      let ready = false;
      setTimeout(() => {
        ready = true;
      }, 100);
      const checkedAt: number[] = [];

      await rs.waitFor(
        () => {
          checkedAt.push(Date.now());
          if (!ready) {
            throw new Error('not ready');
          }
        },
        { timeout: 1_000, interval: 25 },
      );

      expect(checkedAt).toEqual([25, 50, 75, 100]);
    } finally {
      rs.useRealTimers();
    }
  });

  it('waitUntil advances fake timers by the interval before each check', async () => {
    const rs = await createUtilities();
    rs.useFakeTimers({ now: 0 });

    try {
      let ready = false;
      setTimeout(() => {
        ready = true;
      }, 100);
      const checkedAt: number[] = [];

      const result = await rs.waitUntil(
        () => {
          checkedAt.push(Date.now());
          return ready && 'ready';
        },
        { timeout: 1_000, interval: 25 },
      );

      expect(result).toBe('ready');
      expect(checkedAt).toEqual([25, 50, 75, 100]);
    } finally {
      rs.useRealTimers();
    }
  });

  it.each(['waitFor', 'waitUntil'] as const)(
    '%s keeps advancing fake timers while an async callback is pending',
    async (method) => {
      const rs = await createUtilities();
      rs.useFakeTimers({ now: 0 });

      try {
        const settledAt = await rs[method](
          async () => {
            await new Promise((resolve) => setTimeout(resolve, 100));
            return Date.now();
          },
          { timeout: 1_000, interval: 25 },
        );

        expect(settledAt).toBe(125);
      } finally {
        rs.useRealTimers();
      }
    },
  );

  it('waitFor stops advancing fake timers at the deadline', async () => {
    const rs = await createUtilities();
    const { setTimeout: realSetTimeout } = rs.getRealTimers();
    const realSleep = (ms: number) =>
      new Promise<void>((resolve) => realSetTimeout(resolve, ms));
    rs.useFakeTimers({ now: 0 });

    try {
      const pending = rs.waitFor(
        () => new Promise((resolve) => setTimeout(resolve, 10_000)),
        { timeout: 50, interval: 10 },
      );
      await realSleep(100);
      const stoppedAt = Date.now();
      expect(stoppedAt).toBeGreaterThan(10);
      await realSleep(50);
      expect(Date.now()).toBe(stoppedAt);

      rs.advanceTimersByTime(10_000);
      await expect(pending).rejects.toThrow('waitFor timed out in 50ms');
    } finally {
      rs.useRealTimers();
    }
  });

  it('cancels abandoned waits when the file state is reset', async () => {
    const rs = await createUtilities();
    let untilAttempts = 0;
    const pendingUntil = rs.waitUntil(
      () => {
        untilAttempts += 1;
        return false;
      },
      { timeout: 1_000, interval: 1_000 },
    );
    let forAttempts = 0;
    const pendingFor = rs.waitFor(
      () => {
        forAttempts += 1;
        throw new Error('still pending');
      },
      { timeout: 1_000, interval: 1_000 },
    );

    const reactions: string[] = [];
    for (const pending of [pendingUntil, pendingFor]) {
      void pending
        .then(
          () => reactions.push('fulfilled'),
          () => reactions.push('rejected'),
        )
        .finally(() => reactions.push('finally'));
    }
    await createRstestUtilities();
    await sleep(0);

    expect(reactions).toEqual([]);
    expect(untilAttempts).toBe(1);
    expect(forAttempts).toBe(1);
  });

  it.each(['waitFor', 'waitUntil'] as const)(
    '%s stays pending when an in-flight callback settles after disposal',
    async (method) => {
      const rs = await createUtilities();
      const reactions: string[] = [];
      const finishCallbacks: (() => void)[] = [];
      for (const rejectCallback of [false, true]) {
        const pending = rs[method](
          () =>
            new Promise<string>((resolve, reject) => {
              finishCallbacks.push(() =>
                rejectCallback
                  ? reject(new Error('late callback'))
                  : resolve('late value'),
              );
            }),
          { timeout: 0 },
        );
        void pending
          .then(
            () => reactions.push('fulfilled'),
            () => reactions.push('rejected'),
          )
          .finally(() => reactions.push('finally'));
      }
      // Let the deadline expire while both user callbacks are still in flight.
      await sleep(0);
      disposeRstestUtilities();
      expect(finishCallbacks).toHaveLength(2);
      finishCallbacks.forEach((finish) => finish());
      await sleep(0);
      expect(reactions).toEqual([]);
      await expect(rs.waitUntil(() => 'new wait')).resolves.toBe('new wait');
    },
  );

  it('returns real timers when fake timers are enabled', async () => {
    const rs = await createUtilities();
    const realTimers = rs.getRealTimers();

    try {
      rs.useFakeTimers({ now: 0 });

      let called = false;
      const timer = realTimers.setTimeout(() => {
        called = true;
      }, 1);

      await new Promise<void>((resolve) => realTimers.setTimeout(resolve, 10));

      expect(called).toBe(true);
      expect(Date.now()).toBe(0);

      realTimers.clearTimeout(timer);
    } finally {
      rs.useRealTimers();
    }
  });
});

describe('rstest utilities plugin-managed APIs', () => {
  it('throws when module mock APIs are not transformed by the Rstest plugin', async () => {
    const rs = await createUtilities();

    expect(() => rs.mock('./module')).toThrow(
      'mock() was not transformed by Rstest',
    );
    expect(() => rs.doMock('./module')).toThrow(
      'Module mock APIs must be called directly as rstest.doMock() or rs.doMock() in files processed by Rstest',
    );
    expect(() => rs.unmock('./module')).toThrow(
      'This can happen when the calling file is not bundled by Rstest',
    );
  });

  it('throws when module loader APIs are not transformed by the Rstest plugin', async () => {
    const rs = await createUtilities();

    expect(() => rs.importActual('./module')).toThrow(
      'importActual() was not transformed by Rstest',
    );
    expect(() => rs.requireActual('./module')).toThrow(
      'so Rstest can resolve it at build time',
    );
    expect(() => rs.requireMock('./module')).toThrow(
      'called directly as rstest.requireMock() or rs.requireMock() in files processed by Rstest',
    );
    expect(() => rs.hoisted(() => ({}))).toThrow(
      'called directly as rstest.hoisted() or rs.hoisted() in files processed by Rstest',
    );
  });
});

describe('rstest utility scoped cleanup', () => {
  const envName = 'RSTEST_SCOPED_ENV';

  beforeEach(() => {
    delete process.env[envName];
    Reflect.deleteProperty(globalThis, envName);
    setRealTimers();
  });

  afterEach(() => {
    delete process.env[envName];
    Reflect.deleteProperty(globalThis, envName);
    setRealTimers();
  });

  it('tracks chained scoped utility disposals', async () => {
    const rs = await createUtilities();

    const disposable = rs.stubEnv(envName, 'first').stubEnv(envName, 'second');

    expect(process.env[envName]).toBe('second');

    disposable[Symbol.dispose]();

    expect(process.env[envName]).toBeUndefined();
  });

  it('ignores stale scoped env disposables after unstubAllEnvs', async () => {
    const rs = await createUtilities();

    const disposable = rs.stubEnv(envName, 'scoped');
    rs.unstubAllEnvs();
    rs.stubEnv(envName, 'new');

    disposable[Symbol.dispose]();

    expect(process.env[envName]).toBe('new');

    rs.unstubAllEnvs();
  });

  it('shares scoped global stubs between numeric and string keys', async () => {
    const rs = await createUtilities();
    const outer = rs.stubGlobal(42, 'outer');
    const inner = rs.stubGlobal('42', 'inner');

    outer[Symbol.dispose]();
    expect(Reflect.get(globalThis, 42)).toBe('inner');
    inner[Symbol.dispose]();
    expect(Object.hasOwn(globalThis, '42')).toBe(false);
  });

  it('ignores stale scoped global disposables after unstubAllGlobals', async () => {
    const rs = await createUtilities();

    const disposable = rs.stubGlobal(envName, 'scoped');
    rs.unstubAllGlobals();
    rs.stubGlobal(envName, 'new');

    disposable[Symbol.dispose]();

    expect(Reflect.get(globalThis, envName)).toBe('new');

    rs.unstubAllGlobals();
  });

  it('restores previous fake timer state on scoped disposal', async () => {
    const rs = await createUtilities();

    rs.useFakeTimers({ now: 100 });
    const disposable = rs.useFakeTimers({ now: 200 });

    expect(Date.now()).toBe(200);

    disposable[Symbol.dispose]();

    expect(rs.isFakeTimers()).toBe(true);
    expect(Date.now()).toBe(100);

    rs.useRealTimers();
  });

  it('preserves pending timers after nested fake timer scoped disposal', async () => {
    const rs = await createUtilities();

    rs.useFakeTimers({ now: 100 });
    const callback = rs.fn();

    globalThis.setTimeout(callback, 50);

    expect(rs.getTimerCount()).toBe(1);

    const disposable = rs.useFakeTimers({ now: 200 });
    disposable[Symbol.dispose]();

    expect(rs.getTimerCount()).toBe(1);

    rs.advanceTimersByTime(50);

    expect(callback).toHaveBeenCalledTimes(1);

    rs.useRealTimers();
  });
});

describe('restoreScopedEntry', () => {
  it('runs onTail and onEmpty when the newest (tail) entry is restored', () => {
    const stack = [{ value: 1 }];
    const entry = stack[0]!;
    const events: string[] = [];

    restoreScopedEntry(stack, entry, {
      onSupersede: () => events.push('supersede'),
      onTail: () => events.push('tail'),
      onEmpty: () => events.push('empty'),
    });

    expect(events).toEqual(['tail', 'empty']);
    expect(stack).toHaveLength(0);
  });

  it('forwards the saved payload onto the next entry without touching the live binding', () => {
    const first = { value: 'first' };
    const second = { value: 'second' };
    const stack = [first, second];
    const events: string[] = [];

    // Disposing the shadowed (non-tail) entry: its payload supersedes the next
    // entry and it is spliced out; no tail/empty restore runs.
    restoreScopedEntry(stack, first, {
      onSupersede: (later) => {
        events.push('supersede');
        later.value = first.value;
      },
      onTail: () => events.push('tail'),
      onEmpty: () => events.push('empty'),
    });

    expect(events).toEqual(['supersede']);
    expect(stack).toEqual([{ value: 'first' }]);
    expect(stack[0]).toBe(second);
  });

  it('does not run onEmpty while older entries remain after the tail pop', () => {
    const older = { value: 'older' };
    const newest = { value: 'newest' };
    const stack = [older, newest];
    const events: string[] = [];

    restoreScopedEntry(stack, newest, {
      onSupersede: () => events.push('supersede'),
      onTail: () => events.push('tail'),
      onEmpty: () => events.push('empty'),
    });

    expect(events).toEqual(['tail']);
    expect(stack).toEqual([older]);
  });

  it('is a no-op when the stack is missing or the entry was already removed', () => {
    const events: string[] = [];
    const handlers = {
      onSupersede: () => events.push('supersede'),
      onTail: () => events.push('tail'),
      onEmpty: () => events.push('empty'),
    };

    restoreScopedEntry(undefined, { value: 1 }, handlers);
    restoreScopedEntry([{ value: 1 }], { value: 2 }, handlers);

    expect(events).toEqual([]);
  });
});
