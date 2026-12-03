import { normalize } from 'pathe';
import { getTestPathKey } from './pathUtils';

type WatchChunk = {
  runtime?: ReadonlySet<string>;
};

type WatchModule = {
  identifier(): string;
  nameForCondition?(): string | null | undefined;
  modules?: Iterable<WatchModule>;
};

type WatchModuleConnection = {
  module: WatchModule | null;
  originModule: WatchModule | null;
  dependency?: { type?: string } | null;
};

export type WatchModuleCompilation = {
  modules: Iterable<WatchModule>;
  chunks: Iterable<WatchChunk>;
  entrypoints: ReadonlyMap<string, { chunks: Iterable<WatchChunk> }>;
  chunkGraph: {
    getModuleChunks(module: WatchModule): Iterable<WatchChunk>;
    getModuleHash(
      module: WatchModule,
      runtime: string | Set<string> | undefined,
    ): string | null;
    getChunkEntryModulesIterable(chunk: WatchChunk): Iterable<WatchModule>;
  };
  moduleGraph: {
    getOutgoingConnections(
      module: WatchModule,
    ): Iterable<WatchModuleConnection>;
    getIncomingConnections(
      module: WatchModule,
    ): Iterable<WatchModuleConnection>;
  };
};

export type BrowserWatchInvalidationState = {
  moduleDigests?: Map<string, string>;
  setupModuleKeys?: Set<string>;
  globalEntryModuleKeys?: Set<string>;
  testModuleKeys?: Map<string, Set<string>>;
  activeLazyProxyKeys?: Set<string>;
};

export type BrowserWatchInvalidationOutcome = {
  rerunAll: boolean;
  reason?: 'setup' | 'pre-entry';
  affectedTestFiles: string[];
};

const LAZY_PROXY_PREFIX = 'lazy-compilation-proxy|';
const LAZY_CLIENT_PATTERN = /[\\/]lazy-compilation-(?:web|node)\.js(?:$|\?)/;
const CONTEXT_MODULE_ID_PATTERN =
  /\|(?:sync|eager|weak|async-weak|lazy|lazy-once)\|/;

const isLazyCompilationProxy = (mod: WatchModule): boolean =>
  mod.identifier().startsWith(LAZY_PROXY_PREFIX);

const isLazyCompilationClientConnection = (
  conn: WatchModuleConnection,
  target: WatchModule,
): boolean => {
  if (conn.dependency?.type === 'cjs require') {
    return true;
  }
  const filePath = target.nameForCondition?.();
  if (filePath && LAZY_CLIENT_PATTERN.test(filePath)) {
    return true;
  }
  return LAZY_CLIENT_PATTERN.test(target.identifier());
};

const isManifestContextTarget = (
  conn: WatchModuleConnection,
  target: WatchModule,
): boolean => {
  if (conn.dependency?.type !== undefined) {
    return conn.dependency.type.includes('context');
  }
  if (target.constructor?.name === 'ContextModule') {
    return true;
  }
  if (target.constructor?.name === 'ExternalModule') {
    return false;
  }
  return CONTEXT_MODULE_ID_PATTERN.test(target.identifier());
};

const isInternalDataEntry = (mod: WatchModule): boolean => {
  const filePath = mod.nameForCondition?.();
  if (filePath?.startsWith('data:')) {
    return true;
  }
  return mod.identifier().includes('data:text/javascript,');
};

const indexActiveModule = (
  owner: WatchModule,
  concatOwnerByInner: Map<WatchModule, WatchModule>,
): Set<string> => {
  const pathKeys = new Set<string>();
  const rootPath = owner.nameForCondition?.();
  if (rootPath) {
    pathKeys.add(getTestPathKey(rootPath));
  }

  // Read `.modules` once per module: on Rspack's ConcatenatedModule it is an
  // uncached N-API getter, so fusing path collection with inner-owner indexing
  // avoids repeated N-API traversals.
  const rootInners = owner.modules;
  if (!rootInners) {
    return pathKeys;
  }

  const visited = new Set<WatchModule>([owner]);
  const stack = Array.from(rootInners);
  while (stack.length > 0) {
    const inner = stack.pop()!;
    if (visited.has(inner)) {
      continue;
    }
    visited.add(inner);
    concatOwnerByInner.set(inner, owner);

    const innerPath = inner.nameForCondition?.();
    if (innerPath) {
      pathKeys.add(getTestPathKey(innerPath));
    }

    const nested = inner.modules;
    if (nested) {
      for (const child of nested) {
        if (!visited.has(child)) {
          stack.push(child);
        }
      }
    }
  }

  return pathKeys;
};

const indexPathsByKey = (paths: Iterable<string>): Map<string, string> =>
  new Map(Array.from(paths, (file) => [getTestPathKey(file), normalize(file)]));

type RuntimeArg = string | Set<string> | undefined;

const getRuntimeKeyAndArg = (
  runtime: ReadonlySet<string> | undefined,
): { key: string; arg: RuntimeArg } => {
  if (!runtime || runtime.size === 0) {
    return { key: '\0empty', arg: undefined };
  }
  if (runtime.size === 1) {
    const single = runtime.values().next().value!;
    return { key: `\0single:${single}`, arg: single };
  }
  const sorted = Array.from(runtime).sort();
  return { key: `\0multi:${sorted.join('\0')}`, arg: new Set(sorted) };
};

const collectDistinctRuntimes = (
  chunks: Iterable<WatchChunk>,
): RuntimeArg[] => {
  const seen = new Map<string, RuntimeArg>();
  for (const chunk of chunks) {
    const { key, arg } = getRuntimeKeyAndArg(chunk.runtime);
    if (!seen.has(key)) {
      seen.set(key, arg);
    }
  }
  return Array.from(seen.values());
};

const hasAnyChunk = (chunks: Iterable<WatchChunk>): boolean => {
  for (const _ of chunks) {
    return true;
  }
  return false;
};

const getModuleDigest = (
  compilation: WatchModuleCompilation,
  mod: WatchModule,
  distinctRuntimes: readonly RuntimeArg[],
): string | null => {
  // Fast path for single-runtime builds (the common case with one `runner`
  // runtime): avoids per-module Set allocation and `getModuleChunks` chunk-list
  // marshalling across O(T) async test chunks.
  if (distinctRuntimes.length === 1) {
    const hash = compilation.chunkGraph.getModuleHash(mod, distinctRuntimes[0]);
    if (hash) {
      return hash;
    }
    return hasAnyChunk(compilation.chunkGraph.getModuleChunks(mod)) ? '' : null;
  }

  const hashes = new Set<string>();
  for (const runtimeArg of distinctRuntimes) {
    const hash = compilation.chunkGraph.getModuleHash(mod, runtimeArg);
    if (hash) {
      hashes.add(hash);
    }
  }

  if (hashes.size === 0) {
    return hasAnyChunk(compilation.chunkGraph.getModuleChunks(mod)) ? '' : null;
  }
  if (hashes.size === 1) {
    return hashes.values().next().value!;
  }
  return Array.from(hashes).sort().join('|');
};

const sameStringSet = (
  a: ReadonlySet<string> | undefined,
  b: ReadonlySet<string>,
): boolean => {
  if (!a || a.size !== b.size) {
    return false;
  }
  for (const item of b) {
    if (!a.has(item)) {
      return false;
    }
  }
  return true;
};

const addSetEntry = <K, V>(map: Map<K, Set<V>>, key: K, value: V): void => {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(value);
};

type AnalyzedCompilation = {
  compilation: WatchModuleCompilation;
  resolveActive: (mod: WatchModule | null) => WatchModule | null;
  moduleByKey: Map<string, WatchModule>;
  keyByModule: Map<WatchModule, string>;
  manifestBoundaryMods: Set<WatchModule>;
  setupMods: Set<WatchModule>;
  globalEntryMods: Set<WatchModule>;
  testPathsByMod: Map<WatchModule, Set<string>>;
};

const analyzeCompilation = ({
  compilation,
  keyPrefix,
  indexedTests,
  indexedSetups,
  manifestKey,
  runnerKey,
  currentDigests,
  currentSetupKeys,
  currentGlobalEntryKeys,
  currentTestModuleKeys,
  currentActiveLazyProxyKeys,
}: {
  compilation: WatchModuleCompilation;
  keyPrefix: string;
  indexedTests: Map<string, string>;
  indexedSetups: Map<string, string>;
  manifestKey: string | undefined;
  runnerKey: string | undefined;
  currentDigests: Map<string, string>;
  currentSetupKeys: Set<string>;
  currentGlobalEntryKeys: Set<string>;
  currentTestModuleKeys: Map<string, Set<string>>;
  currentActiveLazyProxyKeys: Set<string>;
}): AnalyzedCompilation => {
  const activeModules = new Set<WatchModule>();
  const moduleByKey = new Map<string, WatchModule>();
  const keyByModule = new Map<WatchModule, string>();
  const concatOwnerByInner = new Map<WatchModule, WatchModule>();
  const pathKeysByMod = new Map<WatchModule, Set<string>>();

  const distinctRuntimes = collectDistinctRuntimes(compilation.chunks);

  for (const mod of compilation.modules) {
    const digest = getModuleDigest(compilation, mod, distinctRuntimes);
    if (digest === null) {
      // Skip absorbed inner modules of a ConcatenatedModule (whose outer
      // wrapper owns the emitted chunk and hash) and dead modules not placed
      // in any chunk.
      continue;
    }

    const modKey = `${keyPrefix}${mod.identifier()}`;

    activeModules.add(mod);
    moduleByKey.set(modKey, mod);
    keyByModule.set(mod, modKey);
    currentDigests.set(modKey, digest);
    pathKeysByMod.set(mod, indexActiveModule(mod, concatOwnerByInner));
  }

  const resolveActive = (mod: WatchModule | null): WatchModule | null => {
    if (!mod) {
      return null;
    }
    if (activeModules.has(mod)) {
      return mod;
    }
    return concatOwnerByInner.get(mod) ?? null;
  };

  for (const mod of activeModules) {
    if (!isLazyCompilationProxy(mod)) {
      continue;
    }
    for (const conn of compilation.moduleGraph.getOutgoingConnections(mod)) {
      const target = resolveActive(conn.module);
      if (target && !isLazyCompilationClientConnection(conn, target)) {
        currentActiveLazyProxyKeys.add(keyByModule.get(mod)!);
        break;
      }
    }
  }

  // Mark the virtual manifest and its direct root `import.meta.webpackContext`
  // modules as reverse-traversal stop boundaries so changes inside one test
  // never propagate upward through the manifest into `runner` or sibling tests.
  const manifestBoundaryMods = new Set<WatchModule>();
  if (manifestKey) {
    for (const mod of activeModules) {
      if (!pathKeysByMod.get(mod)?.has(manifestKey)) {
        continue;
      }
      manifestBoundaryMods.add(mod);
      for (const conn of compilation.moduleGraph.getOutgoingConnections(mod)) {
        const target = resolveActive(conn.module);
        if (
          target &&
          !isLazyCompilationProxy(target) &&
          (pathKeysByMod.get(target)?.size ?? 0) === 0 &&
          isManifestContextTarget(conn, target)
        ) {
          manifestBoundaryMods.add(target);
        }
      }
    }
  }

  const setupMods = new Set<WatchModule>();
  const testPathsByMod = new Map<WatchModule, Set<string>>();

  for (const mod of activeModules) {
    const pathKeys = pathKeysByMod.get(mod);
    if (!pathKeys || pathKeys.size === 0) {
      continue;
    }
    const modKey = keyByModule.get(mod)!;
    for (const key of pathKeys) {
      const setupPath = indexedSetups.get(key);
      if (setupPath) {
        setupMods.add(mod);
        currentSetupKeys.add(modKey);
      }
      const testPath = indexedTests.get(key);
      if (testPath) {
        addSetEntry(testPathsByMod, mod, testPath);
        addSetEntry(currentTestModuleKeys, testPath, modKey);
      }
    }
  }

  // Entrypoint modules outside Rstest's runner bootstrap, virtual manifest, and
  // Rsbuild's data-URI HMR clients (such as user `source.preEntry` modules) run
  // globally in every test page, so any change reaching them reruns all tests.
  const globalEntryMods = new Set<WatchModule>();
  for (const entrypoint of compilation.entrypoints.values()) {
    for (const chunk of entrypoint.chunks) {
      for (const rawEntryMod of compilation.chunkGraph.getChunkEntryModulesIterable(
        chunk,
      )) {
        const entryMod = resolveActive(rawEntryMod);
        if (
          !entryMod ||
          manifestBoundaryMods.has(entryMod) ||
          isInternalDataEntry(entryMod)
        ) {
          continue;
        }
        const entryPathKeys = pathKeysByMod.get(entryMod);
        if (runnerKey && entryPathKeys?.has(runnerKey)) {
          continue;
        }
        globalEntryMods.add(entryMod);
        currentGlobalEntryKeys.add(keyByModule.get(entryMod)!);
      }
    }
  }

  return {
    compilation,
    resolveActive,
    moduleByKey,
    keyByModule,
    manifestBoundaryMods,
    setupMods,
    globalEntryMods,
    testPathsByMod,
  };
};

const collectDirtySeeds = ({
  analyzed,
  previousDigests,
  previousTestModuleKeys,
  previousActiveLazyProxyKeys,
  currentDigests,
  currentTestModuleKeys,
}: {
  analyzed: AnalyzedCompilation;
  previousDigests: ReadonlyMap<string, string>;
  previousTestModuleKeys: ReadonlyMap<string, ReadonlySet<string>> | undefined;
  previousActiveLazyProxyKeys: ReadonlySet<string> | undefined;
  currentDigests: ReadonlyMap<string, string>;
  currentTestModuleKeys: ReadonlyMap<string, ReadonlySet<string>>;
}): Set<WatchModule> => {
  const {
    compilation,
    resolveActive,
    moduleByKey,
    keyByModule,
    manifestBoundaryMods,
    setupMods,
    globalEntryMods,
    testPathsByMod,
  } = analyzed;

  const dirtySeeds = new Set<WatchModule>();

  for (const [modKey, mod] of moduleByKey) {
    if (manifestBoundaryMods.has(mod) || isLazyCompilationProxy(mod)) {
      continue;
    }

    const prevDigest = previousDigests.get(modKey);
    const currDigest = currentDigests.get(modKey)!;

    if (prevDigest !== undefined) {
      if (prevDigest !== currDigest) {
        dirtySeeds.add(mod);
      }
      continue;
    }

    // A brand-new module is dirty if it was attached by an already-known
    // non-proxy module (e.g. creating a missing/shadowing import or adding a
    // file to a user `import.meta.webpackContext`), by an already-active lazy
    // proxy (e.g. a ConcatenatedModule `<root>|<hash>` identity change or
    // de-concatenation behind an active proxy), or if a previously missing
    // setup/pre-entry module appeared outside a lazy proxy. Newly activated
    // `lazyCompilation` subgraphs only attach through an inactive proxy and
    // seed the baseline without causing spurious reruns.
    let attachedByKnownImporter = false;
    let attachedOnlyByLazyProxy = true;
    let hasIncoming = false;

    for (const conn of compilation.moduleGraph.getIncomingConnections(mod)) {
      const origin = resolveActive(conn.originModule);
      if (!origin) {
        continue;
      }
      hasIncoming = true;
      const originKey = keyByModule.get(origin)!;
      if (isLazyCompilationProxy(origin)) {
        if (previousActiveLazyProxyKeys?.has(originKey)) {
          attachedByKnownImporter = true;
          break;
        }
      } else {
        attachedOnlyByLazyProxy = false;
        if (
          !manifestBoundaryMods.has(origin) &&
          previousDigests.has(originKey)
        ) {
          attachedByKnownImporter = true;
          break;
        }
      }
    }

    if (
      attachedByKnownImporter ||
      ((setupMods.has(mod) || globalEntryMods.has(mod)) &&
        (!hasIncoming || !attachedOnlyByLazyProxy))
    ) {
      dirtySeeds.add(mod);
    }
  }

  // If an already-known test entry changed module wrapper identity (e.g. a
  // ConcatenatedModule split or re-formed across compiles), conservatively
  // mark it dirty so simultaneous inner-module edits cannot be missed.
  if (previousTestModuleKeys) {
    for (const [mod, testPaths] of testPathsByMod) {
      for (const testPath of testPaths) {
        const prevKeys = previousTestModuleKeys.get(testPath);
        const currKeys = currentTestModuleKeys.get(testPath);
        if (prevKeys && currKeys && !sameStringSet(prevKeys, currKeys)) {
          dirtySeeds.add(mod);
          break;
        }
      }
    }
  }

  return dirtySeeds;
};

/**
 * Determine which browser test files must rerun after a dev compile by
 * computing reverse reachability on Rspack's live ModuleGraph.
 *
 * Diffing module-level hashes (`chunkGraph.getModuleHash`) and walking incoming
 * `ModuleGraph` connections makes invalidation independent of chunk layout:
 * split shared chunks, Web Workers (which have their own runtime chunk),
 * `source.preEntry` modules, extracted CSS `@import` chains, static assets,
 * single-chunk builds (`maxChunks: 1`), `ConcatenatedModule`s, and mid-session
 * `lazyCompilation` activations are all handled uniformly without chunk
 * co-location bleed or runtime-chunk noise.
 */
export const getAffectedBrowserTestFiles = ({
  compilations,
  entryTestFiles,
  setupFiles,
  manifestPath,
  runnerEntryPath,
  state,
}: {
  compilations: readonly WatchModuleCompilation[];
  entryTestFiles: ReadonlySet<string>;
  setupFiles: ReadonlySet<string>;
  manifestPath?: string;
  runnerEntryPath?: string;
  state: BrowserWatchInvalidationState;
}): BrowserWatchInvalidationOutcome => {
  const indexedTests = indexPathsByKey(entryTestFiles);
  const indexedSetups = indexPathsByKey(setupFiles);
  const manifestKey = manifestPath ? getTestPathKey(manifestPath) : undefined;
  const runnerKey = runnerEntryPath
    ? getTestPathKey(runnerEntryPath)
    : undefined;

  const previousDigests = state.moduleDigests;
  const previousSetupKeys = state.setupModuleKeys;
  const previousGlobalEntryKeys = state.globalEntryModuleKeys;
  const previousTestModuleKeys = state.testModuleKeys;
  const previousActiveLazyProxyKeys = state.activeLazyProxyKeys;

  const currentDigests = new Map<string, string>();
  const currentSetupKeys = new Set<string>();
  const currentGlobalEntryKeys = new Set<string>();
  const currentTestModuleKeys = new Map<string, Set<string>>();
  const currentActiveLazyProxyKeys = new Set<string>();

  const analyzedCompilations = compilations.map((compilation, index) =>
    analyzeCompilation({
      compilation,
      keyPrefix: compilations.length > 1 ? `${index}\0` : '',
      indexedTests,
      indexedSetups,
      manifestKey,
      runnerKey,
      currentDigests,
      currentSetupKeys,
      currentGlobalEntryKeys,
      currentTestModuleKeys,
      currentActiveLazyProxyKeys,
    }),
  );

  // Advance the baseline before returning so every compile establishes state
  // for the next diff, even when this compile is the initial baseline pass.
  state.moduleDigests = currentDigests;
  state.setupModuleKeys = currentSetupKeys;
  state.globalEntryModuleKeys = currentGlobalEntryKeys;
  state.testModuleKeys = currentTestModuleKeys;
  state.activeLazyProxyKeys = currentActiveLazyProxyKeys;

  if (!previousDigests) {
    return { rerunAll: false, affectedTestFiles: [] };
  }

  // Disappearance of a previously compiled setup or pre-entry module triggers
  // a full rerun so deleted/broken global entries are never silently ignored.
  if (previousSetupKeys) {
    for (const key of previousSetupKeys) {
      if (!currentSetupKeys.has(key)) {
        return {
          rerunAll: true,
          reason: 'setup',
          affectedTestFiles: Array.from(entryTestFiles),
        };
      }
    }
  }
  if (previousGlobalEntryKeys) {
    for (const key of previousGlobalEntryKeys) {
      if (!currentGlobalEntryKeys.has(key)) {
        return {
          rerunAll: true,
          reason: 'pre-entry',
          affectedTestFiles: Array.from(entryTestFiles),
        };
      }
    }
  }

  const affectedTests = new Set<string>();

  for (const analyzed of analyzedCompilations) {
    const dirtySeeds = collectDirtySeeds({
      analyzed,
      previousDigests,
      previousTestModuleKeys,
      previousActiveLazyProxyKeys,
      currentDigests,
      currentTestModuleKeys,
    });
    if (dirtySeeds.size === 0) {
      continue;
    }

    const {
      compilation,
      resolveActive,
      manifestBoundaryMods,
      setupMods,
      globalEntryMods,
      testPathsByMod,
    } = analyzed;

    const visited = new Set<WatchModule>();
    const stack = Array.from(dirtySeeds);

    while (stack.length > 0) {
      const mod = stack.pop()!;
      if (visited.has(mod) || manifestBoundaryMods.has(mod)) {
        continue;
      }
      visited.add(mod);

      if (setupMods.has(mod)) {
        return {
          rerunAll: true,
          reason: 'setup',
          affectedTestFiles: Array.from(entryTestFiles),
        };
      }
      if (globalEntryMods.has(mod)) {
        return {
          rerunAll: true,
          reason: 'pre-entry',
          affectedTestFiles: Array.from(entryTestFiles),
        };
      }

      const matchedTests = testPathsByMod.get(mod);
      if (matchedTests) {
        for (const testPath of matchedTests) {
          affectedTests.add(testPath);
        }
      }

      // Keep walking past matched test modules so `testB -> testA` invalidates
      // both `testA` and `testB`, and traverse through lazy proxies, CSS
      // loaders, Web Workers, and user `import.meta.webpackContext` modules.
      for (const conn of compilation.moduleGraph.getIncomingConnections(mod)) {
        const origin = resolveActive(conn.originModule);
        if (
          origin &&
          !visited.has(origin) &&
          !manifestBoundaryMods.has(origin)
        ) {
          stack.push(origin);
        }
      }
    }
  }

  return {
    rerunAll: false,
    affectedTestFiles: Array.from(affectedTests),
  };
};
