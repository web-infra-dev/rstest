import { beforeEach } from '@rstest/core';
import { sharedModuleEvaluations } from './sharedState';

const globals = globalThis as Record<string, unknown>;
const setupRuns = ((globals.__SETUP_TOP_LEVEL_RUNS__ as number) ?? 0) + 1;
globals.__SETUP_TOP_LEVEL_RUNS__ = setupRuns;
globals.__SETUP_SHARED_EVALS__ = sharedModuleEvaluations;
console.log(`RSTEST_SETUP_TOP_LEVEL_RUN_${setupRuns}`);
console.log(`RSTEST_SHARED_EVALS_${sharedModuleEvaluations}`);

if (process.env.SETUP_FAIL_FIRST_FILE === '1' && setupRuns === 1) {
  throw new Error('FIRST_FILE_SETUP_FAILURE');
}

// Setup file that runs before all tests
globals.__SETUP_EXECUTED__ = true;
globals.__SETUP_TIMESTAMP__ = Date.now();
globals.__SETUP_BEFORE_EACH_COUNT__ = 0;

// Add a custom matcher or global utility
globals.__customHelper__ = (value: string) => {
  return value.toUpperCase();
};

beforeEach(() => {
  globals.__SETUP_BEFORE_EACH_COUNT__ =
    (globals.__SETUP_BEFORE_EACH_COUNT__ as number) + 1;
  console.log(
    `RSTEST_SETUP_BEFORE_EACH_${globals.__SETUP_BEFORE_EACH_COUNT__}`,
  );
});
