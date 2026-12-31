import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname as nativeDirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm, { type SourceTextModule } from 'node:vm';
import path from 'pathe';
import type { AssetFiles } from '../../types/worker';
import { getAssetText } from '../../utils/assetFiles';
import { isBun, isRelativePath } from '../../utils/helper';
import { logger } from '../../utils/logger';
import { createVmContextCache } from './interop';
import {
  clearLoaderCache,
  defineRstestRequireResolve,
} from './moduleLoaderUtils';
import {
  createImportMetaResolve,
  dynamicMockLookups,
  type DynamicMockLookup,
  importRegisteredMock,
  finalizeDynamicImport,
  loadWasm,
  resolveImportSpecifier,
} from './resolveDynamicImport';
import {
  RSTEST_CREATE_REQUIRE_HOOK,
  RSTEST_DYNAMIC_IMPORT_HOOK,
  RSTEST_REGISTER_MOCK_LOOKUP,
  RSTEST_IMPORT_META_RESOLVE_HOOK,
  RSTEST_REQUIRE_RESOLVE_HOOK,
} from './runtimeHooks';
import { workerCache } from './vm/cache';
import { isError } from '../../utils/isError';

export const wrapperLength = 0;

enum EsmMode {
  Unknown = 0,
  Unlinked = 2,
}

const sourceUrlCommentRE = /\/\/[#@]\s*sourceURL=/;
export const shouldInjectSourceURL = (): boolean => isBun();

const isPromise = (value: unknown, vmContext?: vm.Context): boolean => {
  if (
    value === null ||
    (typeof value !== 'object' && typeof value !== 'function')
  ) {
    return false;
  }

  const promiseThen = Promise.prototype.then;
  const vmPromiseThen = vmContext
    ? (vm.runInContext(
        'Promise.prototype.then',
        vmContext,
      ) as typeof promiseThen)
    : undefined;
  return [promiseThen, vmPromiseThen].some((then) => {
    if (!then) {
      return false;
    }
    try {
      Reflect.apply(then, value, [() => undefined, () => undefined]);
      return true;
    } catch {
      return false;
    }
  });
};

export const appendSourceURL = (
  codeContent: string,
  sourceUrl: string,
): string => {
  if (sourceUrlCommentRE.test(codeContent)) {
    return codeContent;
  }

  // Bun's vm.SourceTextModule reports stack frames and source-map-support
  // lookups as synthetic "[source:n]" ids instead of the module identifier.
  // Appending sourceURL keeps the emitted source name stable so sourcemaps
  // still resolve back to the built asset path.
  const suffix = `//# sourceURL=${sourceUrl}`;
  return codeContent.endsWith('\n')
    ? `${codeContent}${suffix}`
    : `${codeContent}\n${suffix}`;
};

const defineRstestDynamicImport =
  ({
    distPath,
    testPath,
    assetFiles,
    interopDefault,
    returnModule,
    nativeDynamicImport = false,
    esmMode,
    runtimeDistPath,
    vmContext,
    cacheCompilation,
    scheduleExternalImport,
  }: {
    esmMode: EsmMode;
    assetFiles: AssetFiles;
    returnModule?: boolean;
    nativeDynamicImport?: boolean;
    distPath: string;
    runtimeDistPath?: string;
    testPath: string;
    interopDefault: boolean;
    vmContext?: vm.Context;
    cacheCompilation: boolean;
    scheduleExternalImport?: <T>(start: () => Promise<T>) => Promise<T>;
  }) =>
  async (
    specifier: string,
    importAttributes: ImportCallOptions,
    origin?: string,
  ) => {
    const currentDirectory = path.dirname(distPath);

    const joinedPath = isRelativePath(specifier)
      ? path.join(currentDirectory, specifier)
      : specifier;
    const normalizedPath = path.normalize(
      joinedPath.startsWith('file://') ? fileURLToPath(joinedPath) : joinedPath,
    );

    // Origin-less calls from generated external factories and static VM links must load the original.
    if (runtimeDistPath && (nativeDynamicImport || (origin && !returnModule))) {
      const mocked = importRegisteredMock(
        esmCaches.get(vmContext).get(runtimeDistPath),
        specifier,
        returnModule === true,
        importAttributes,
        vmContext,
      );
      if (mocked) return mocked;
    }

    // `.wasm` always resolves to an on-disk source file (wasmLoader.mjs rewrites
    // direct imports; `new URL(...)` resolves source-relative, #1455). Resolve
    // against the source origin — like the CJS loader and the dynamic
    // fall-through below — so a non-literal relative `.wasm` import from a
    // bundled module finds the source file and instantiates via `loadWasm`
    // instead of falling back to a native `.wasm` import (which throws
    // ERR_UNKNOWN_FILE_EXTENSION on Node without `--experimental-wasm-modules`).
    // rstest instantiates it itself so the pattern is flag-free on every Node
    // version.
    if (specifier.endsWith('.wasm')) {
      const wasmPath = resolveImportSpecifier({
        specifier,
        origin,
        testPath,
        vmContext,
      });
      const wasmFsPath = path.normalize(
        wasmPath.startsWith('file://') ? fileURLToPath(wasmPath) : wasmPath,
      );
      if (existsSync(wasmFsPath)) {
        return loadWasm(wasmFsPath, returnModule, vmContext);
      }
    }

    if (assetFiles[normalizedPath] !== undefined) {
      try {
        return await loadModule({
          codeContent: getAssetText(assetFiles, normalizedPath),
          testPath,
          distPath: joinedPath,
          runtimeDistPath,
          rstestContext: {},
          assetFiles,
          interopDefault,
          esmMode,
          vmContext,
          cacheCompilation,
        });
      } catch (err) {
        logger.error(
          `load file ${joinedPath} failed:\n`,
          isError(err) ? err.message : err,
        );
      }
    }

    const modulePath = resolveImportSpecifier({
      specifier,
      origin,
      testPath,
      vmContext,
    });
    const finalize = () =>
      finalizeDynamicImport({
        modulePath,
        importAttributes,
        interopDefault,
        returnModule,
        vmContext,
      });
    return scheduleExternalImport && modulePath.startsWith('file:')
      ? scheduleExternalImport(finalize)
      : finalize();
  };

const esmCaches = createVmContextCache<SourceTextModule>();

// Capture before tests can stub process.nextTick without loading node:process
// as an ESM builtin (syncBuiltinESMExports would otherwise retain VM guards).
const nativeNextTick = process.nextTick.bind(process);

// Cache only V8's parse/compile metadata; SourceTextModule instances remain
// tied to the VM context that evaluated them.
type EsmCompilationCacheEntry = { code: string; cachedData: Buffer };
const compilationCache = workerCache.namespace<EsmCompilationCacheEntry>(
  'esm-compilation',
  ({ code, cachedData }) => Buffer.byteLength(code) + cachedData.byteLength,
);

// With `isolate: false` the kept runtime chunk's `import.meta` hooks (wasm /
// dynamic-import resolution) capture this asset map BY REFERENCE at creation
// time. Folding every file's assets into one persistent map — the same
// reference those hooks closed over — keeps a later file's chunks resolvable.
// Paths are globally unique per build, so merging never collides; the map is
// reset only on a full `clearModuleCache`.
// See https://github.com/web-infra-dev/rstest/issues/1373.
const accumulatedAssetFiles: AssetFiles = {};

/** The assets of every file this worker loaded since the last full cache clear. */
export const getLoadedAssetFiles = (): AssetFiles => accumulatedAssetFiles;

// Every shared runtime chunk this (possibly reused) worker has loaded under
// `isolate: false`. The pool has no environment affinity — with multiple node
// projects dispatched concurrently a reused worker can run project A, then B,
// then A again — so a single kept id would let B's teardown evict A's runtime
// chunk and re-instantiate A's `__webpack_module_cache__` on its next file,
// losing the cross-file module state we set out to share. Accumulate every
// runtime chunk and keep all of them; reset only on a full clear.
const keptRuntimeChunks = new Set<string>();

// A shared chunk outlives the file that loaded it under `isolate: false`, so
// its hooks must not resolve from that file. They read the running file here.
let runningTestPath: string | undefined;

/** With `undefined`, shared chunks resolve from the file that loaded them. */
export const setRunningTestPath = (testPath: string | undefined): void => {
  runningTestPath = testPath;
};

const createSharedChunkRequire = (getOrigin: () => string): NodeJS.Require => {
  const requires = new Map<string, NodeJS.Require>();
  const getRequire = () => {
    const origin = getOrigin();
    let nativeRequire = requires.get(origin);
    if (!nativeRequire) {
      nativeRequire = createRequire(origin);
      requires.set(origin, nativeRequire);
    }
    return nativeRequire;
  };
  // Forwards calls and properties (`resolve`, `cache`, `main`).
  return new Proxy(getRequire(), {
    apply: (_target, thisArg, args) =>
      Reflect.apply(getRequire(), thisArg, args),
    get: (_target, property) => Reflect.get(getRequire(), property),
  });
};

// Keep module instances per file; only setup compilation metadata is shared.
export const loadModule = async ({
  codeContent,
  distPath,
  testPath,
  assetFiles: assetFilesArg,
  interopDefault,
  esmMode = EsmMode.Unknown,
  runtimeDistPath,
  vmContext,
  cacheCompilation = false,
}: {
  esmMode?: EsmMode;
  interopDefault: boolean;
  codeContent: string;
  distPath: string;
  runtimeDistPath?: string;
  testPath: string;
  rstestContext: Record<string, any>;
  assetFiles: AssetFiles;
  vmContext?: vm.Context;
  cacheCompilation?: boolean;
}): Promise<any> => {
  // Fold this file's assets into the persistent map. Recursive loads (dynamic
  // imports) re-pass that same map, so skip the no-op self-merge.
  const isEntry = assetFilesArg !== accumulatedAssetFiles;
  if (isEntry) {
    Object.assign(accumulatedAssetFiles, assetFilesArg);
  }
  const getOrigin = () => (isEntry ? testPath : (runningTestPath ?? testPath));
  const assetFiles = accumulatedAssetFiles;
  const code = shouldInjectSourceURL()
    ? appendSourceURL(codeContent, distPath)
    : codeContent;
  const cache = esmCaches.get(vmContext);
  let esm = cache.get(distPath);
  if (!esm) {
    const cached = cacheCompilation
      ? compilationCache.get(distPath)
      : undefined;
    const cachedData = cached?.code === code ? cached.cachedData : undefined;
    esm = new vm.SourceTextModule(code, {
      identifier: distPath,
      ...(vmContext ? { context: vmContext } : {}),
      ...(cachedData ? { cachedData } : {}),
      lineOffset: 0,
      columnOffset: 0,
      initializeImportMeta: (meta, module) => {
        Object.assign(meta, {
          [RSTEST_REGISTER_MOCK_LOOKUP]: (lookup: DynamicMockLookup) =>
            dynamicMockLookups.set(module, lookup),
        });
        // @ts-expect-error Internal hook injected by RstestPlugin.
        meta[RSTEST_IMPORT_META_RESOLVE_HOOK] =
          createImportMetaResolve(vmContext);
        const metaUrl = pathToFileURL(
          distPath === runtimeDistPath ? distPath : testPath,
        );
        meta.url = metaUrl.toString();
        meta.filename = fileURLToPath(metaUrl);
        meta.dirname = nativeDirname(meta.filename);
        // @ts-expect-error
        meta[RSTEST_CREATE_REQUIRE_HOOK] = () =>
          isEntry
            ? createRequire(meta.url)
            : createSharedChunkRequire(getOrigin);
        // @ts-expect-error
        meta[RSTEST_DYNAMIC_IMPORT_HOOK] = (
          ...args: Parameters<ReturnType<typeof defineRstestDynamicImport>>
        ) =>
          defineRstestDynamicImport({
            assetFiles,
            testPath: getOrigin(),
            distPath: distPath || testPath,
            runtimeDistPath,
            interopDefault,
            returnModule: false,
            esmMode: EsmMode.Unknown,
            vmContext,
            cacheCompilation,
          })(...args);
        // @ts-expect-error
        meta[RSTEST_REQUIRE_RESOLVE_HOOK] = (
          ...args: Parameters<ReturnType<typeof defineRstestRequireResolve>>
        ) =>
          defineRstestRequireResolve({
            assetFiles,
            testPath: getOrigin(),
            distPath: distPath || testPath,
            vmContext,
            resolveFileUrl: true,
          })(...args);
      },
      importModuleDynamically: (specifier, _referencer, importAttributes) => {
        return defineRstestDynamicImport({
          assetFiles,
          testPath: getOrigin(),
          distPath: distPath || testPath,
          runtimeDistPath,
          interopDefault,
          returnModule: true,
          nativeDynamicImport: true,
          esmMode: EsmMode.Unlinked,
          vmContext,
          cacheCompilation,
        })(specifier, importAttributes as ImportCallOptions);
      },
    });
    if (cacheCompilation && !cachedData) {
      const createCachedData = (
        esm as SourceTextModule & { createCachedData?: () => Buffer }
      ).createCachedData;
      if (createCachedData) {
        compilationCache.set(distPath, {
          code,
          cachedData: createCachedData.call(esm),
        });
      }
    }
    if (distPath) cache.set(distPath, esm);
  }

  if (esmMode === EsmMode.Unlinked) return esm;

  if (esm.status === 'unlinked') {
    let scheduleExternalImport:
      (<T>(start: () => Promise<T>) => Promise<T>) | undefined;
    if (!vmContext && !isBun()) {
      // vm.SourceTextModule.link() invokes callbacks concurrently; stagger
      // native file: external starts by one nextTick so sync link/instantiate
      // microtasks finish before a sibling CJS external can require() a shared
      // ES module.
      let turn = Promise.resolve();
      scheduleExternalImport = async <T>(start: () => Promise<T>) => {
        const current = turn;
        turn = current.then(
          () => new Promise<void>((resolve) => nativeNextTick(resolve)),
        );
        await current;
        return start();
      };
    }

    await esm.link((specifier, referencingModule, extra) => {
      const referencingDistPath =
        referencingModule.identifier || distPath || testPath;
      return defineRstestDynamicImport({
        assetFiles,
        testPath,
        distPath: referencingDistPath,
        runtimeDistPath,
        interopDefault,
        returnModule: true,
        esmMode: EsmMode.Unlinked,
        vmContext,
        cacheCompilation,
        scheduleExternalImport,
      })(
        specifier,
        extra.attributes as unknown as ImportCallOptions,
        isRelativePath(specifier) ? referencingDistPath : undefined,
      );
    });
  }

  if (esm.status !== 'evaluated' && esm.status !== 'evaluating') {
    await esm.evaluate();
  }

  const ns = esm.namespace as {
    default: unknown;
  };

  const defaultExport: unknown = ns.default;
  return isPromise(defaultExport, vmContext) ? defaultExport : ns;
};

/**
 * Reset the per-worker module cache between test files.
 *
 * Under `isolate: false`, `keep` is the shared runtime chunk id that owns the
 * only `__webpack_module_cache__`; preserving it keeps the module-scope state
 * of every already-evaluated non-entry module across files (evaluated once per
 * worker, not per file). The runtime cache cleaner evicts setup modules and the
 * current test entry immediately before the next file loads. A reused worker
 * can serve more than one project (the pool has no environment affinity), so
 * every project's runtime chunk is accumulated and kept — see
 * `keptRuntimeChunks`.
 * See https://github.com/web-infra-dev/rstest/issues/1373.
 *
 * `entryPaths` are the finished file's setup and test entry chunks. Evaluating
 * an entry chunk runs its entry module, so those must load again for each file.
 * Every other chunk only exports module factories, and each entry registers
 * them with the runtime again, so the evaluated instance is reused instead of
 * being compiled again for every file. Its `require` and dynamic imports resolve
 * from the running file (see `setRunningTestPath`). Without `entryPaths`, only
 * the runtime chunks are kept.
 */
export const clearModuleCache = (
  keep?: string,
  evictAssetPaths?: readonly string[],
  entryPaths?: readonly string[],
): void => {
  clearLoaderCache({
    caches: esmCaches,
    keptRuntimeChunks,
    accumulatedAssetFiles,
    keep,
    evictAssetPaths,
    // A chunk that failed to link or evaluate must be loaded again.
    isReusable: entryPaths
      ? (distPath, esm) =>
          esm.status === 'evaluated' && !entryPaths.includes(distPath)
      : undefined,
  });
};

export const clearCompilationCache = (): void => {
  compilationCache.clear();
};
