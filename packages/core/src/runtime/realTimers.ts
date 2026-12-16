import type { RealTimers } from '../types/mock';

/**
 * Captured native timers, kept in a module with no other dependencies so the
 * worker boot path can read them without pulling `./util` (and its formatting
 * dependencies) into the initial module graph. `./util` re-exports these for
 * consumers outside that path.
 *
 * Stored on `globalThis` via a shared symbol so native timers captured at
 * startup survive `rs.resetModules()` and stay shared across separate bundle
 * instances in the same realm.
 */
const REAL_TIMERS_SYMBOL = Symbol.for('rstest.realTimers');

const globalWithRealTimers = globalThis as typeof globalThis & {
  [REAL_TIMERS_SYMBOL]?: RealTimers;
};

const captureRealTimers = (): RealTimers => ({
  setTimeout: globalThis.setTimeout.bind(globalThis),
  clearTimeout: globalThis.clearTimeout.bind(globalThis),
  ...(typeof globalThis.setImmediate === 'function'
    ? { setImmediate: globalThis.setImmediate.bind(globalThis) }
    : {}),
});

export const setRealTimers = (): void => {
  globalWithRealTimers[REAL_TIMERS_SYMBOL] ??= captureRealTimers();
};

export const getRealTimers = (): RealTimers => {
  return globalWithRealTimers[REAL_TIMERS_SYMBOL] ?? captureRealTimers();
};

/**
 * Stable reference to `Date.now`, captured before `@sinonjs/fake-timers`
 * can hijack the global. Phase boundaries straddling `tests` rely on this.
 */
const realNow = Date.now.bind(Date);

export const getRealNow = (): number => realNow();

// Reading performance initializes perf_hooks in every Node worker. Capture
// the clock before fake timers can replace it. Only elapsed time is used.
const hrtime =
  typeof __RSTEST_WORKER_BUILD__ !== 'undefined' && __RSTEST_WORKER_BUILD__
    ? process.hrtime.bigint
    : undefined;

export const monotonicNow: () => number = hrtime
  ? () => Number(hrtime()) / 1e6
  : performance.now.bind(performance);
