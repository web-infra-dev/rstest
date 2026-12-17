import nodeModule from 'node:module';
import { pathToFileURL } from 'node:url';
import {
  probeBundledDependency,
  validateBuiltinDependency,
} from '../../runtime/worker/env/testEnvironmentProbe';
import { installForkTerminationPolicy } from '../../runtime/worker/setup';
import { isError } from '../../utils/isError';
import {
  type BuildTestEnvironmentModuleOptions,
  buildTestEnvironmentModule,
  type PrebundleWorkerMessage,
} from './testEnvironmentModule';

installForkTerminationPolicy();

let message: PrebundleWorkerMessage;
try {
  const options: BuildTestEnvironmentModuleOptions = JSON.parse(
    process.argv[2]!,
  );
  const bundlePath = await buildTestEnvironmentModule(options);
  if (options.reference.name === 'jsdom') {
    // Probe once in this disposable child so the first wave of workers can
    // reuse both the .probe-ok marker and jsdom bytecode. Enable the cache
    // after the build to keep build dependencies out of the pool directory.
    if (options.compileCacheDir) {
      nodeModule.enableCompileCache(options.compileCacheDir);
    }
    const loaded = validateBuiltinDependency(
      options.reference,
      bundlePath,
      await import(pathToFileURL(bundlePath).href),
    );
    probeBundledDependency(loaded, bundlePath);
    if (options.compileCacheDir) {
      nodeModule.flushCompileCache();
    }
  }
  message = { bundlePath };
} catch (error) {
  message = { error: isError(error) ? error.message : String(error) };
}
process.send!(message, () => process.exit());
