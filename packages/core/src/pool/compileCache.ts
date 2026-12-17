import { mkdtempSync, rmSync } from 'node:fs';
import nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isBun, isDeno } from '../utils/helper';

export function createWorkerCompileCache():
  { directory: string; cleanup: () => void } | undefined {
  if (
    isBun() ||
    isDeno ||
    typeof nodeModule.flushCompileCache !== 'function' ||
    process.env.NODE_COMPILE_CACHE !== undefined ||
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
  return { directory, cleanup };
}
