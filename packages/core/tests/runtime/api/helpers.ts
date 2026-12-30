import { createRstestUtilities } from '../../../src/runtime/api/utilities';
import {
  type FileContext,
  setFileContext,
} from '../../../src/runtime/fileContext';
import type { WorkerState } from '../../../src/types';

function createWorkerState(overrides?: {
  project?: string;
  runtimeConfig?: Partial<WorkerState['runtimeConfig']>;
}): WorkerState {
  return {
    project: overrides?.project ?? 'rstest',
    runtimeConfig: {
      testTimeout: 1_000,
      hookTimeout: 1_000,
      clearMocks: false,
      resetMocks: false,
      restoreMocks: false,
      maxConcurrency: 5,
      retry: 0,
      repeats: 0,
      expect: { poll: { interval: 50, timeout: 1000 } },
      ...overrides?.runtimeConfig,
    },
  } as WorkerState;
}

/**
 * `createRstestUtilities` resolves the running file's worker state through the
 * file context at call time; publish a fresh one per construction, as
 * `createRunner` does in production.
 */
export const createUtilities = async (
  overrides?: Parameters<typeof createWorkerState>[0],
) => {
  setFileContext({
    workerState: createWorkerState(overrides),
  } as FileContext);
  return createRstestUtilities();
};
