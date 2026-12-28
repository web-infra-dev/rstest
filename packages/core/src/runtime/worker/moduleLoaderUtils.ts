import { createRequire as createNativeRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type vm from 'node:vm';
import path from 'pathe';
import type { AssetFiles } from '../../types/worker';
import { isRelativePath } from '../../utils/helper';
import {
  clearCacheCleaners,
  clearSyntheticModuleCache,
  type VmContextCache,
} from './interop';
import { getVmExternalModules } from './vm/externalModulesLoader';

export const defineRstestRequireResolve =
  ({
    testPath,
    distPath,
    assetFiles,
    vmContext,
    resolveFileUrl = false,
  }: {
    testPath: string;
    distPath: string;
    assetFiles: AssetFiles;
    vmContext?: vm.Context;
    resolveFileUrl?: boolean;
  }) =>
  (
    specifier: string,
    optionsOrOrigin?: string | { paths?: string[] },
    maybeOrigin?: string,
  ): string => {
    const options =
      typeof optionsOrOrigin === 'string' ? undefined : optionsOrOrigin;
    // `origin` is the absolute path of the source module that produced the
    // `require.resolve()` call, injected by rspack's `RstestPlugin` when
    // `injectRequireResolveOrigin` is enabled. Falling back keeps native
    // `require.resolve` semantics for un-rewritten calls.
    const origin =
      typeof optionsOrOrigin === 'string' ? optionsOrOrigin : maybeOrigin;
    const resolveBase = origin ?? testPath;

    const currentDirectory = path.dirname(origin ?? distPath);
    const joinedPath = isRelativePath(specifier)
      ? path.join(currentDirectory, specifier)
      : specifier;
    const normalizedPath = path.normalize(
      resolveFileUrl && joinedPath.startsWith('file://')
        ? fileURLToPath(joinedPath)
        : joinedPath,
    );

    if (assetFiles[normalizedPath] !== undefined) {
      return normalizedPath;
    }

    return vmContext
      ? getVmExternalModules(vmContext).resolveRequire(
          specifier,
          resolveBase,
          options,
        )
      : createNativeRequire(resolveBase).resolve(specifier, options);
  };

export const clearLoaderCache = <T>({
  caches,
  keptRuntimeChunks,
  accumulatedAssetFiles,
  keep,
  evictAssetPaths,
  isReusable,
}: {
  caches: VmContextCache<T>;
  keptRuntimeChunks: Set<string>;
  accumulatedAssetFiles: AssetFiles;
  keep?: string;
  evictAssetPaths?: readonly string[];
  /** Whether a loaded chunk other than a runtime chunk can serve later files. */
  isReusable?: (distPath: string, module: T) => boolean;
}): void => {
  if (keep) {
    const cache = caches.get();
    keptRuntimeChunks.add(keep);
    for (const [key, module] of cache) {
      if (!keptRuntimeChunks.has(key) && !isReusable?.(key, module)) {
        cache.delete(key);
      }
    }
    if (evictAssetPaths) {
      for (const assetPath of evictAssetPaths) {
        if (!keptRuntimeChunks.has(assetPath)) {
          delete accumulatedAssetFiles[assetPath];
        }
      }
    }
  } else {
    // On Node 20, linked VM modules can keep their own context alive.
    // Drop the per-context maps along with the default cache.
    caches.clear();
    keptRuntimeChunks.clear();
    // Nothing is kept, so no hook holds a reference to the accumulated assets.
    for (const key of Object.keys(accumulatedAssetFiles)) {
      delete accumulatedAssetFiles[key];
    }
    clearCacheCleaners();
  }
  clearSyntheticModuleCache();
};
