import { type CleanupRegistry, createCleanupRegistry } from './cleanupRegistry';

const workerCleanupRegistry = createCleanupRegistry(
  Symbol.for('rstest.worker.cleanup.registry'),
);

export const registerWorkerCleanup: CleanupRegistry['register'] =
  workerCleanupRegistry.register;
export const takeWorkerCleanups: CleanupRegistry['take'] =
  workerCleanupRegistry.take;
