import { beforeEach, describe, expect, it, onTestFinished } from '@rstest/core';

// Regression: handlers registered via context.onTestFinished /
// context.onTestFailed inside the test body must be scoped to a single
// attempt — they should not stack across retries or repeats.
let runs = 0;
let cleanupCalls = 0;

it(
  'onTestFinished does not leak across repeats',
  { repeats: 2 },
  ({ onTestFinished }) => {
    runs++;
    onTestFinished(() => {
      cleanupCalls++;
    });
  },
);

let retryAttempts = 0;
let retryCleanupCalls = 0;
it(
  'onTestFinished does not leak across retries',
  { retry: 1 },
  ({ onTestFinished }) => {
    retryAttempts++;
    onTestFinished(() => {
      retryCleanupCalls++;
    });
    // Force a retry by failing the first attempt.
    expect(retryAttempts).toBe(2);
  },
);

let staleTimeoutAttempts = 0;
let staleFinishedCalls = 0;
let staleFailedCalls = 0;
let releaseStaleAttempt: (() => void) | undefined;
let staleRegistered: Promise<void> | undefined;

it(
  'timed-out attempt cannot register hooks onto a passing retry',
  { timeout: 30, retry: 1 },
  async (ctx) => {
    if (staleTimeoutAttempts++ === 0) {
      let resolveRegistered!: () => void;
      staleRegistered = new Promise<void>((resolve) => {
        resolveRegistered = resolve;
      });
      await new Promise<void>((resolve) => {
        releaseStaleAttempt = resolve;
      });
      ctx.onTestFinished(() => {
        staleFinishedCalls++;
        throw new Error('stale onTestFinished should not run on retry');
      });
      ctx.onTestFailed(() => {
        staleFailedCalls++;
        throw new Error('stale onTestFailed should not run on retry');
      });
      resolveRegistered();
      return;
    }

    releaseStaleAttempt?.();
    await staleRegistered;
  },
);

let staleOnFailedAttempts = 0;
let staleOnFailedCalls = 0;
let releaseStaleOnFailedAttempt: (() => void) | undefined;
let staleOnFailedRegistered: Promise<void> | undefined;

it(
  'timed-out attempt cannot register onTestFailed onto a failing retry',
  { timeout: 30, retry: 2 },
  async (ctx) => {
    const attempt = staleOnFailedAttempts++;
    if (attempt === 0) {
      let resolveRegistered!: () => void;
      staleOnFailedRegistered = new Promise<void>((resolve) => {
        resolveRegistered = resolve;
      });
      await new Promise<void>((resolve) => {
        releaseStaleOnFailedAttempt = resolve;
      });
      ctx.onTestFailed(() => {
        staleOnFailedCalls++;
        throw new Error('stale onTestFailed should not run on failing retry');
      });
      resolveRegistered();
      return;
    }

    if (attempt === 1) {
      releaseStaleOnFailedAttempt?.();
      await staleOnFailedRegistered;
      throw new Error('intentional attempt 1 failure');
    }
  },
);

let microtaskAttempts = 0;
const microtaskStaleRunAttempts: number[] = [];

it(
  'microtask registration between attempts does not leak across retries',
  { retry: 2 },
  (ctx) => {
    const attempt = microtaskAttempts++;
    if (attempt === 0) {
      // With timeout: 0, wrapTimeout returns the callback unwrapped so a
      // depth-2 microtask lands cleanly between attempt 0's hook cleanup and
      // attempt 1's snapshot capture.
      ctx.onTestFinished(() => {
        queueMicrotask(() => {
          queueMicrotask(() => {
            ctx.onTestFinished(({ task }) => {
              microtaskStaleRunAttempts.push(task.retryCount);
            });
          });
        });
      }, 0);
      throw new Error('fail attempt 0');
    }

    if (attempt === 1) {
      throw new Error('fail attempt 1');
    }
  },
);

const beforeEachOrder: string[] = [];
describe('beforeEach hook registration per attempt', () => {
  beforeEach(({ onTestFinished: ctxOnTestFinished }) => {
    ctxOnTestFinished(() => {
      beforeEachOrder.push('beforeEach-ctx');
    });
    onTestFinished(() => {
      beforeEachOrder.push('beforeEach-module');
    });
  });

  let attempts = 0;
  it(
    'runs beforeEach hooks in LIFO order per attempt without leaking',
    { retry: 1 },
    () => {
      const current = attempts++;
      onTestFinished(() => {
        beforeEachOrder.push(`test-${current}`);
      });
      if (current === 0) {
        throw new Error('retry once');
      }
    },
  );
});

it('cleanup count matches the number of attempts', () => {
  expect(runs).toBe(3);
  expect(cleanupCalls).toBe(3);
  expect(retryAttempts).toBe(2);
  expect(retryCleanupCalls).toBe(2);
  expect(staleTimeoutAttempts).toBe(2);
  expect(staleFinishedCalls).toBe(0);
  expect(staleFailedCalls).toBe(0);
  expect(staleOnFailedAttempts).toBe(3);
  expect(staleOnFailedCalls).toBe(0);
  expect(microtaskAttempts).toBe(3);
  expect(microtaskStaleRunAttempts).toEqual([]);
  expect(beforeEachOrder).toEqual([
    'test-0',
    'beforeEach-module',
    'beforeEach-ctx',
    'test-1',
    'beforeEach-module',
    'beforeEach-ctx',
  ]);
});
