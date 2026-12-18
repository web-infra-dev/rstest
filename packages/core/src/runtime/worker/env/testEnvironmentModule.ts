import { pathToFileURL } from 'node:url';
import type { TestEnvironmentModuleFallback } from '../../../pool/protocol';
import type { TestEnvironmentModuleReference } from '../../../types';
import { isDebug, logger } from '../../../utils';
import { flushWorkerCompileCache } from '../compileCache';
import { finalizeDynamicImport } from '../resolveDynamicImport';
import {
  type LoadedTestEnvironmentModule,
  probeBundledDependency,
  validateBuiltinDependency,
} from './testEnvironmentProbe';

export type { LoadedTestEnvironmentModule };

const moduleCache = new Map<string, Promise<LoadedTestEnvironmentModule>>();

const importModule = async (modulePath: string): Promise<unknown> => {
  return finalizeDynamicImport({
    modulePath: pathToFileURL(modulePath).href,
    importAttributes: {},
    interopDefault: true,
  });
};

const loadModule = async (
  reference: TestEnvironmentModuleReference,
  cacheKey: string,
  onFallback?: (fallback: TestEnvironmentModuleFallback) => void,
): Promise<LoadedTestEnvironmentModule> => {
  const loadNative = async () =>
    validateBuiltinDependency(
      reference,
      reference.resolvedPath,
      await importModule(reference.resolvedPath),
    );
  const { bundlePath } = reference;
  if (!bundlePath) {
    return loadNative();
  }

  const fallback = (error: unknown) => {
    const reason = String(error);
    if (isDebug) {
      logger.debug(
        `Failed to load bundled test environment ${reference.packageName}; falling back to its native entry: ${reason}`,
      );
    }
    onFallback?.({
      packageName: reference.packageName,
      bundlePath,
      resolvedPath: reference.resolvedPath,
      reason,
    });

    return loadNative();
  };

  try {
    const loaded = validateBuiltinDependency(
      reference,
      bundlePath,
      await importModule(bundlePath),
    );
    if (reference.probeJsdom) {
      probeBundledDependency(loaded, bundlePath);
    } else if (loaded.name === 'jsdom') {
      // Only the prewarmed worker publishes bytecode for later workers.
      flushWorkerCompileCache();
    }
    if (isDebug) {
      logger.debug(`loaded bundled test environment ${reference.packageName}`);
    }
    if (loaded.name === 'jsdom') {
      loaded.retryWithNative = async (error, construct) => {
        const native = await fallback(error);
        if (native.name !== 'jsdom') {
          throw error;
        }
        // Invalid options can break both constructors. Only pin a working
        // replacement for subsequent files on this VM worker.
        const result = construct(native);
        moduleCache.set(cacheKey, Promise.resolve(native));
        return result;
      };
    }
    return loaded;
  } catch (error) {
    return fallback(error);
  }
};

export const loadTestEnvironmentModule = (
  reference: TestEnvironmentModuleReference | undefined,
  onFallback?: (fallback: TestEnvironmentModuleFallback) => void,
): Promise<LoadedTestEnvironmentModule | undefined> => {
  if (!reference) {
    return Promise.resolve(undefined);
  }

  const cacheKey = [
    reference.name,
    reference.bundlePath,
    reference.resolvedPath,
    reference.probeJsdom,
  ].join('\0');
  let loaded = moduleCache.get(cacheKey);
  if (!loaded) {
    loaded = loadModule(reference, cacheKey, onFallback);
    moduleCache.set(cacheKey, loaded);
  }
  return loaded;
};
