import { test } from '@rstest/core';

const globals = globalThis as Record<string, unknown>;
const sharedEvals =
  ((globals.__SETUP_SHARED_MODULE_EVALS__ as number) ?? 0) + 1;
globals.__SETUP_SHARED_MODULE_EVALS__ = sharedEvals;

export const sharedModuleEvaluations = sharedEvals;

export const workerTest = test.extend(
  'setupWorkerValue',
  { scope: 'worker' },
  (_context, { onCleanup }) => {
    const setupCount =
      ((globals.__SETUP_WORKER_FIXTURE_SETUP_COUNT__ as number) ?? 0) + 1;
    globals.__SETUP_WORKER_FIXTURE_SETUP_COUNT__ = setupCount;
    console.log(`RSTEST_SETUP_WORKER_FIXTURE_SETUP_${setupCount}`);
    onCleanup(() => {
      const cleanupCount =
        ((globals.__SETUP_WORKER_FIXTURE_CLEANUP_COUNT__ as number) ?? 0) + 1;
      globals.__SETUP_WORKER_FIXTURE_CLEANUP_COUNT__ = cleanupCount;
      console.log(`RSTEST_SETUP_WORKER_FIXTURE_CLEANUP_${cleanupCount}`);
    });
    return 'setup-worker';
  },
);
