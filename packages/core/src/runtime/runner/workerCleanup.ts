import {
  createCleanupRegistry,
  type RegisterCleanup,
  type TakeCleanups,
} from './cleanupRegistry';

const workerCleanupRegistry = createCleanupRegistry(
  Symbol.for('rstest.worker.cleanup.registry'),
);

export const registerWorkerCleanup: RegisterCleanup =
  workerCleanupRegistry.register;
export const takeWorkerCleanups: TakeCleanups = workerCleanupRegistry.take;
