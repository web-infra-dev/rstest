import type { PoolWorker } from '../poolWorker';
import type { PoolOptions, PoolWorkerKind } from '../types';
import { ForksPoolWorker } from './forksPoolWorker';
import { ThreadsPoolWorker } from './threadsPoolWorker';

export function createPoolWorker(
  worker: PoolWorkerKind,
  options: PoolOptions,
  workerId: number,
  compileCacheDir?: string,
  readOnlyCache = false,
): PoolWorker {
  // Project env is applied by `setupEnv` after startup so bootstrap-sensitive variables are not interpreted by Node.
  const env: NodeJS.ProcessEnv = { NODE_ENV: 'test', ...process.env };
  if (compileCacheDir) {
    env.NODE_COMPILE_CACHE = compileCacheDir;
    if (readOnlyCache) env.NODE_COMPILE_CACHE_READONLY = '1';
  }
  switch (worker) {
    case 'forks':
    case 'vmForks': {
      return new ForksPoolWorker({
        name: `forks-${workerId}`,
        filename: options.workerEntry,
        env,
        execArgv: options.execArgv,
        forwardStdio: options.forwardStdio,
      });
    }
    case 'threads':
    case 'vmThreads': {
      return new ThreadsPoolWorker({
        name: `${worker}-${workerId}`,
        filename: options.workerEntry,
        env,
        execArgv: options.execArgv,
        forwardStdio: options.forwardStdio,
      });
    }
    default: {
      const _exhaustive: never = worker;
      throw new Error(`Unknown pool worker: ${String(_exhaustive)}`);
    }
  }
}
