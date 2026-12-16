import { test } from '@rstest/core';

export let sharedModuleEvaluations = 0;
sharedModuleEvaluations += 1;

let workerFixtureSetupCount = 0;

export const workerTest = test.extend(
  'setupWorkerValue',
  { scope: 'worker' },
  (_context, { onCleanup }) => {
    workerFixtureSetupCount++;
    console.log(`RSTEST_SETUP_WORKER_FIXTURE_SETUP_${workerFixtureSetupCount}`);
    onCleanup(() => {
      console.log(
        `RSTEST_SETUP_WORKER_FIXTURE_CLEANUP_${workerFixtureSetupCount}`,
      );
    });
    return 'setup-worker';
  },
);
