import { beforeEach } from '@rstest/core';
import { act, cleanup, configure, render, renderHook } from './pure';

const BEFORE_TEST_CLEANUPS_SYMBOL = Symbol.for(
  'rstest.browser.beforeTestCleanups',
);

const autoCleanup = async (): Promise<void> => {
  await cleanup();
};

// Auto-cleanup before each test
// (before, not after, so we can inspect the DOM after a test failure)
beforeEach(autoCleanup);

// Under `isolate: false`, this module stays cached across files sharing a
// browser worker page. Register with the browser runner so subsequent files
// keep the same `beforeEach` auto-cleanup.
const beforeTestCleanups = (
  globalThis as typeof globalThis &
    Record<symbol, Map<string, () => Promise<void> | void> | undefined>
)[BEFORE_TEST_CLEANUPS_SYMBOL];
beforeTestCleanups?.set('@rstest/browser-react', autoCleanup);

export type {
  RenderConfiguration,
  RenderHookOptions,
  RenderHookResult,
  RenderOptions,
  RenderResult,
} from './pure';
export { act, cleanup, configure, render, renderHook };
