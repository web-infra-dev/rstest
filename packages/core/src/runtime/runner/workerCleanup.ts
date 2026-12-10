import { type CleanupFn, createCleanupRegistry } from './cleanupRegistry';

const workerCleanupRegistry = createCleanupRegistry(
  Symbol.for('rstest.worker.cleanup.registry'),
);

export const registerWorkerCleanup: (cleanup: CleanupFn) => () => boolean =
  workerCleanupRegistry.register;
export const takeWorkerCleanups: () => CleanupFn[] = workerCleanupRegistry.take;
