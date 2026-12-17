import { mkdtempSync, rmSync } from 'node:fs';
import nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isBun, isDeno } from '../utils/helper';

export function createWorkerCompileCache(
  pool: 'forks' | 'threads',
):
  | { directory: string; readOnlyReuse: boolean; cleanup: () => void }
  | undefined {
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  const readOnlyReuse = major > 26 || (major === 26 && minor >= 8);
  // Terminating a thread still flushes its cache. Avoid competing writes
  // from isolated workers on Node versions without read-only cache support.
  if (
    isBun() ||
    isDeno ||
    typeof nodeModule.flushCompileCache !== 'function' ||
    (pool === 'threads' && !readOnlyReuse) ||
    process.env.NODE_COMPILE_CACHE !== undefined ||
    process.env.NODE_COMPILE_CACHE_READONLY !== undefined ||
    process.env.NODE_COMPILE_CACHE_PORTABLE !== undefined ||
    process.env.NODE_DISABLE_COMPILE_CACHE !== undefined ||
    process.env.NODE_V8_COVERAGE
  ) {
    return;
  }

  let directory: string;
  try {
    directory = mkdtempSync(join(tmpdir(), 'rstest-worker-'));
  } catch {
    // A read-only temp directory must not prevent a normal pool startup.
    return;
  }

  const cleanup = () => {
    process.off('exit', cleanup);
    try {
      rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // A cache cleanup failure must not mask the test result.
    }
  };
  process.once('exit', cleanup);
  return { directory, readOnlyReuse, cleanup };
}
