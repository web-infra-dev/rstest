import type { WorkerCompileCache } from '../../pool/protocol';
import { isDebug, logger } from '../../utils';

let prime = false;

export const initWorkerCompileCache = (
  role: WorkerCompileCache | undefined,
): void => {
  if (!role) {
    return;
  }
  // Don't pass the pool's temporary directory to subprocesses spawned by tests.
  delete process.env.NODE_COMPILE_CACHE;
  delete process.env.NODE_COMPILE_CACHE_READONLY;
  prime = role === 'prime';
  // Publish the loaded entry before the other workers start, not at exit.
  flushWorkerCompileCache();
};

export const flushWorkerCompileCache = (): void => {
  if (!prime) {
    return;
  }
  try {
    process.getBuiltinModule('node:module').flushCompileCache();
  } catch (error) {
    // Cache failures must not trigger a fallback for a valid environment.
    if (isDebug) {
      logger.debug(`Failed to flush worker compile cache: ${error}`);
    }
  }
};
