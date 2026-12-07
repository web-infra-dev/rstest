import { realpathSync } from 'node:fs';
import { normalize } from 'pathe';
import { getTestPathKey } from './pathUtils';

type WatchChunk = {
  runtime?: ReadonlySet<string>;
};

type WatchModule = {
  identifier(): string;
  nameForCondition?(): string | null | undefined;
  resource?: string;
};

type WatchModuleConnection = {
  module: WatchModule | null;
  originModule: WatchModule | null;
  dependency?: { type?: string } | null;
};

export type WatchModuleCompilation<TDependency = unknown> = {
  modules: Iterable<WatchModule>;
  chunks: Iterable<WatchChunk>;
  entries: ReadonlyMap<string, { dependencies: Iterable<TDependency> }>;
  chunkGraph: {
    getModuleChunks(module: WatchModule): Iterable<WatchChunk>;
    getModuleHash(
      module: WatchModule,
      runtime: string | Set<string> | undefined,
    ): string | null;
  };
  moduleGraph: {
    getModule(dependency: TDependency): WatchModule | null;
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
};

export type BrowserWatchReachability = {
  isInitialBaseline: boolean;
  rerunAll: boolean;
  reason?: 'setup' | 'pre-entry';
  reachedPathKeys: ReadonlySet<string>;
};

export type BrowserWatchInvalidationOutcome = {
  rerunAll: boolean;
  reason?: 'setup' | 'pre-entry';
  affectedTestFiles: string[];
};

const LAZY_PROXY_PREFIX = 'lazy-compilation-proxy|';

const isLazyCompilationProxy = (mod: WatchModule): boolean =>
  mod.identifier().startsWith(LAZY_PROXY_PREFIX) &&
  mod.nameForCondition?.() == null;

const hasResourceQueryOrFragment = (
  filePath: string,
  resource: string | undefined,
): boolean => {
  if (!resource || resource === filePath) {
    return false;
  }
  if (resource.startsWith(filePath)) {
    const suffix = resource.slice(filePath.length);
    return suffix.startsWith('?') || suffix.startsWith('#');
  }
  return (
    (resource.includes('?') && !filePath.includes('?')) ||
    (resource.includes('#') && !filePath.includes('#'))
  );
};

// Exclude query/fragment imports (e.g. `setup.ts?raw`, `a.test.ts?url`) from
// file-entry matching while keeping them in `activeModules` and reverse graph
// traversal so edits to the underlying file still invalidate their importers.
const getModulePathKey = (mod: WatchModule): string | undefined => {
  const filePath = mod.nameForCondition?.();
  if (!filePath || hasResourceQueryOrFragment(filePath, mod.resource)) {
    return undefined;
  }
  return getTestPathKey(filePath);
};

const collectPathKeys = (filePath: string): string[] => {
  const logicalKey = getTestPathKey(filePath);
  try {
    const realKey = getTestPathKey(realpathSync(filePath));
    if (realKey !== logicalKey) {
      return [logicalKey, realKey];
    }
  } catch {
    // Non-existent or virtual paths fall back to the logical key only.
  }
  return [logicalKey];
};

const collectPathKeySet = (paths: Iterable<string>): Set<string> => {
  const keys = new Set<string>();
  for (const filePath of paths) {
    for (const key of collectPathKeys(filePath)) {
      keys.add(key);
    }
  }
  return keys;
};

const indexPathsByKey = (paths: Iterable<string>): Map<string, Set<string>> => {
  const index = new Map<string, Set<string>>();
  for (const file of paths) {
    const normalized = normalize(file);
    for (const key of collectPathKeys(file)) {
      let bucket = index.get(key);
      if (!bucket) {
        bucket = new Set();
        index.set(key, bucket);
      }
      bucket.add(normalized);
    }
  }
  return index;
};

type RuntimeArg = string | Set<string> | undefined;
type DistinctRuntime = {
  key: string;
  arg: RuntimeArg;
};

const getRuntimeKeyAndArg = (
  runtime: ReadonlySet<string> | undefined,
): DistinctRuntime => {
  if (!runtime || runtime.size === 0) {
    return { key: 'e:', arg: undefined };
  }
  if (runtime.size === 1) {
    const single = runtime.values().next().value!;
    return { key: `s:${single}`, arg: single };
  }
  const sorted = Array.from(runtime).sort();
  return { key: `m:${sorted.join('\x1f')}`, arg: new Set(sorted) };
};

const collectDistinctRuntimes = (
  chunks: Iterable<WatchChunk>,
): DistinctRuntime[] => {
  const seen = new Map<string, DistinctRuntime>();
  for (const chunk of chunks) {
    const entry = getRuntimeKeyAndArg(chunk.runtime);
    if (!seen.has(entry.key)) {
      seen.set(entry.key, entry);
    }
  }
  return Array.from(seen.values()).sort((a, b) =>
    a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
  );
};

const hasAnyChunk = (chunks: Iterable<WatchChunk>): boolean => {
  for (const _ of chunks) {
    return true;
  }
  return false;
};

const getModuleDigest = <TDependency>(
  compilation: WatchModuleCompilation<TDependency>,
  mod: WatchModule,
  distinctRuntimes: readonly DistinctRuntime[],
): string | null => {
  // Fast path for single-runtime builds (one `runner` runtime): avoids array
  // allocation and `getModuleChunks` marshalling across O(T) async test chunks,
  // while keeping the runtime-tagged format identical across 1 <-> N runtime
  // transitions.
  if (distinctRuntimes.length === 1) {
    const runtime = distinctRuntimes[0]!;
    const hash = compilation.chunkGraph.getModuleHash(mod, runtime.arg);
    if (hash) {
      return `${runtime.key}=${hash}`;
    }
    return hasAnyChunk(compilation.chunkGraph.getModuleChunks(mod)) ? '' : null;
  }

  const parts: string[] = [];
  for (const runtime of distinctRuntimes) {
    const hash = compilation.chunkGraph.getModuleHash(mod, runtime.arg);
    if (hash) {
      parts.push(`${runtime.key}=${hash}`);
    }
  }

  if (parts.length === 0) {
    return hasAnyChunk(compilation.chunkGraph.getModuleChunks(mod)) ? '' : null;
  }
  return parts.join('\x1e');
};

type AnalyzedCompilation<TDependency> = {
  compilation: WatchModuleCompilation<TDependency>;
  activeModules: Set<WatchModule>;
  moduleByKey: Map<string, WatchModule>;
  keyByModule: Map<WatchModule, string>;
  pathKeyByMod: Map<WatchModule, string>;
  manifestBoundaryMods: Set<WatchModule>;
  setupMods: Set<WatchModule>;
  globalEntryMods: Set<WatchModule>;
};

const analyzeCompilation = <TDependency>({
  compilation,
  keyPrefix,
  setupKeys,
  manifestKeys,
  runnerKeys,
  currentDigests,
  currentSetupKeys,
  currentGlobalEntryKeys,
}: {
  compilation: WatchModuleCompilation<TDependency>;
  keyPrefix: string;
  setupKeys: ReadonlySet<string>;
  manifestKeys: ReadonlySet<string>;
  runnerKeys: ReadonlySet<string>;
  currentDigests: Map<string, string>;
  currentSetupKeys: Set<string>;
  currentGlobalEntryKeys: Set<string>;
}): AnalyzedCompilation<TDependency> => {
  const activeModules = new Set<WatchModule>();
  const moduleByKey = new Map<string, WatchModule>();
  const keyByModule = new Map<WatchModule, string>();
  const pathKeyByMod = new Map<WatchModule, string>();
  const distinctRuntimes = collectDistinctRuntimes(compilation.chunks);

  for (const mod of compilation.modules) {
    const digest = getModuleDigest(compilation, mod, distinctRuntimes);
    if (digest === null) {
      continue;
    }

    const modKey = `${keyPrefix}${mod.identifier()}`;
    activeModules.add(mod);
    moduleByKey.set(modKey, mod);
    keyByModule.set(mod, modKey);
    currentDigests.set(modKey, digest);

    const pathKey = getModulePathKey(mod);
    if (pathKey !== undefined) {
      pathKeyByMod.set(mod, pathKey);
    }
  }

  // Mark the virtual manifest and its direct `import.meta.webpackContext`
  // modules as reverse-traversal stop boundaries so changes inside one test
  // never propagate upward through the manifest into `runner` or sibling tests.
  const manifestBoundaryMods = new Set<WatchModule>();
  if (manifestKeys.size > 0) {
    for (const mod of activeModules) {
      const modPathKey = pathKeyByMod.get(mod);
      if (!modPathKey || !manifestKeys.has(modPathKey)) {
        continue;
      }
      manifestBoundaryMods.add(mod);
      for (const conn of compilation.moduleGraph.getOutgoingConnections(mod)) {
        const target = conn.module;
        if (
          target &&
          activeModules.has(target) &&
          conn.dependency?.type === 'import.meta context'
        ) {
          manifestBoundaryMods.add(target);
        }
      }
    }
  }

  const setupMods = new Set<WatchModule>();
  if (setupKeys.size > 0) {
    for (const [mod, pathKey] of pathKeyByMod) {
      if (setupKeys.has(pathKey)) {
        setupMods.add(mod);
        currentSetupKeys.add(keyByModule.get(mod)!);
      }
    }
  }

  // Named entry dependencies outside Rstest's runner bootstrap and virtual
  // manifest (such as user `source.preEntry` modules, including `data:` URIs)
  // run globally in every test page, so any change reaching them reruns all
  // tests. Unnamed EntryPlugin injections (HMR / React Refresh / CSP nonce)
  // do not appear on `entryData.dependencies` and are excluded by construction.
  const globalEntryMods = new Set<WatchModule>();
  for (const entryData of compilation.entries.values()) {
    for (const dep of entryData.dependencies) {
      const entryMod = compilation.moduleGraph.getModule(dep);
      if (
        !entryMod ||
        !activeModules.has(entryMod) ||
        manifestBoundaryMods.has(entryMod)
      ) {
        continue;
      }
      const entryPathKey = pathKeyByMod.get(entryMod);
      if (entryPathKey && runnerKeys.has(entryPathKey)) {
        continue;
      }
      globalEntryMods.add(entryMod);
      currentGlobalEntryKeys.add(keyByModule.get(entryMod)!);
    }
  }

  return {
    compilation,
    activeModules,
    moduleByKey,
    keyByModule,
    pathKeyByMod,
    manifestBoundaryMods,
    setupMods,
    globalEntryMods,
  };
};

const collectDirtySeeds = <TDependency>({
  analyzed,
  previousDigests,
  currentDigests,
}: {
  analyzed: AnalyzedCompilation<TDependency>;
  previousDigests: ReadonlyMap<string, string>;
  currentDigests: ReadonlyMap<string, string>;
}): Set<WatchModule> => {
  const {
    compilation,
    activeModules,
    moduleByKey,
    keyByModule,
    manifestBoundaryMods,
    setupMods,
    globalEntryMods,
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
    // file to a user `import.meta.webpackContext`), or if a previously missing
    // setup/pre-entry module appeared outside a lazy proxy. Newly activated
    // `lazyCompilation` subgraphs only attach through a `lazy-compilation-proxy`
    // and seed the baseline without causing spurious reruns.
    let attachedByKnownImporter = false;
    let attachedOnlyByLazyProxy = true;
    let hasIncoming = false;

    for (const conn of compilation.moduleGraph.getIncomingConnections(mod)) {
      const origin = conn.originModule;
      if (!origin || !activeModules.has(origin)) {
        continue;
      }
      hasIncoming = true;
      if (!isLazyCompilationProxy(origin)) {
        attachedOnlyByLazyProxy = false;
        const originKey = keyByModule.get(origin)!;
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

  return dirtySeeds;
};

/**
 * Synchronously diff live Rspack compilations against `state` and compute all
 * module path keys reachable via reverse `ModuleGraph` traversal.
 *
 * Must run synchronously inside `onAfterDevCompile` before any `await`:
 * Rspack marks the watcher idle before `done` callbacks settle, so yielding
 * before reading `stats.compilation` lets a concurrent `invalidate()` destroy
 * the Rust `CompilationId` and race baseline updates.
 */
export const collectBrowserWatchReachability = <TDependency>({
  compilations,
  setupFiles,
  manifestPath,
  runnerEntryPath,
  state,
}: {
  compilations: readonly WatchModuleCompilation<TDependency>[];
  setupFiles: ReadonlySet<string>;
  manifestPath?: string;
  runnerEntryPath?: string;
  state: BrowserWatchInvalidationState;
}): BrowserWatchReachability => {
  const setupKeys = collectPathKeySet(setupFiles);
  const manifestKeys = manifestPath
    ? new Set(collectPathKeys(manifestPath))
    : new Set<string>();
  const runnerKeys = runnerEntryPath
    ? new Set(collectPathKeys(runnerEntryPath))
    : new Set<string>();

  const previousDigests = state.moduleDigests;
  const previousSetupKeys = state.setupModuleKeys;
  const previousGlobalEntryKeys = state.globalEntryModuleKeys;

  const currentDigests = new Map<string, string>();
  const currentSetupKeys = new Set<string>();
  const currentGlobalEntryKeys = new Set<string>();

  const analyzedCompilations = compilations.map((compilation, index) =>
    analyzeCompilation({
      compilation,
      keyPrefix: compilations.length > 1 ? `${index}\0` : '',
      setupKeys,
      manifestKeys,
      runnerKeys,
      currentDigests,
      currentSetupKeys,
      currentGlobalEntryKeys,
    }),
  );

  // Advance the baseline synchronously before returning so every compile
  // establishes state for the next diff in exact Rspack compile order.
  state.moduleDigests = currentDigests;
  state.setupModuleKeys = currentSetupKeys;
  state.globalEntryModuleKeys = currentGlobalEntryKeys;

  if (!previousDigests) {
    return {
      isInitialBaseline: true,
      rerunAll: false,
      reachedPathKeys: new Set(),
    };
  }

  // Disappearance of a previously compiled setup or pre-entry module triggers
  // a full rerun so deleted/broken global entries are never silently ignored.
  if (previousSetupKeys) {
    for (const key of previousSetupKeys) {
      if (!currentSetupKeys.has(key)) {
        return {
          isInitialBaseline: false,
          rerunAll: true,
          reason: 'setup',
          reachedPathKeys: new Set(),
        };
      }
    }
  }
  if (previousGlobalEntryKeys) {
    for (const key of previousGlobalEntryKeys) {
      if (!currentGlobalEntryKeys.has(key)) {
        return {
          isInitialBaseline: false,
          rerunAll: true,
          reason: 'pre-entry',
          reachedPathKeys: new Set(),
        };
      }
    }
  }

  const reachedPathKeys = new Set<string>();

  for (const analyzed of analyzedCompilations) {
    const dirtySeeds = collectDirtySeeds({
      analyzed,
      previousDigests,
      currentDigests,
    });
    if (dirtySeeds.size === 0) {
      continue;
    }

    const {
      compilation,
      activeModules,
      pathKeyByMod,
      manifestBoundaryMods,
      setupMods,
      globalEntryMods,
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
          isInitialBaseline: false,
          rerunAll: true,
          reason: 'setup',
          reachedPathKeys: new Set(),
        };
      }
      if (globalEntryMods.has(mod)) {
        return {
          isInitialBaseline: false,
          rerunAll: true,
          reason: 'pre-entry',
          reachedPathKeys: new Set(),
        };
      }

      const pathKey = pathKeyByMod.get(mod);
      if (pathKey !== undefined) {
        reachedPathKeys.add(pathKey);
      }

      // Keep walking past matched test modules so `testB -> testA` invalidates
      // both `testA` and `testB`, and traverse through lazy proxies, CSS
      // loaders, Web Workers, and user `import.meta.webpackContext` modules.
      for (const conn of compilation.moduleGraph.getIncomingConnections(mod)) {
        const origin = conn.originModule;
        if (
          origin &&
          activeModules.has(origin) &&
          !visited.has(origin) &&
          !manifestBoundaryMods.has(origin)
        ) {
          stack.push(origin);
        }
      }
    }
  }

  return {
    isInitialBaseline: false,
    rerunAll: false,
    reachedPathKeys,
  };
};

/**
 * Pure-JS resolution of affected test file paths from a synchronous
 * {@link BrowserWatchReachability} snapshot (holds no Rspack N-API handles).
 */
export const resolveAffectedBrowserTestFiles = ({
  reachability,
  entryTestFiles,
}: {
  reachability: BrowserWatchReachability;
  entryTestFiles: ReadonlySet<string>;
}): BrowserWatchInvalidationOutcome => {
  if (reachability.rerunAll) {
    return {
      rerunAll: true,
      reason: reachability.reason,
      affectedTestFiles: Array.from(entryTestFiles),
    };
  }

  if (reachability.reachedPathKeys.size === 0) {
    return {
      rerunAll: false,
      affectedTestFiles: [],
    };
  }

  const indexedTests = indexPathsByKey(entryTestFiles);
  const affectedTests = new Set<string>();
  for (const pathKey of reachability.reachedPathKeys) {
    const matched = indexedTests.get(pathKey);
    if (matched) {
      for (const testPath of matched) {
        affectedTests.add(testPath);
      }
    }
  }

  return {
    rerunAll: false,
    affectedTestFiles: Array.from(affectedTests),
  };
};

/**
 * Determine which browser test files must rerun after a dev compile by
 * computing reverse reachability on Rspack's live ModuleGraph.
 *
 * Browser watch pins `usedExports: false` and `concatenateModules: false` so
 * module identities and hashes stay independent of chunk layout and lazy
 * activation order: split shared chunks, Web Workers, `source.preEntry`
 * modules, extracted CSS `@import` chains, static assets, single-chunk builds
 * (`maxChunks: 1`), and mid-session `lazyCompilation` activations are all
 * handled uniformly without chunk co-location bleed or runtime-chunk noise.
 */
export const getAffectedBrowserTestFiles = <TDependency>({
  compilations,
  entryTestFiles,
  setupFiles,
  manifestPath,
  runnerEntryPath,
  state,
}: {
  compilations: readonly WatchModuleCompilation<TDependency>[];
  entryTestFiles: ReadonlySet<string>;
  setupFiles: ReadonlySet<string>;
  manifestPath?: string;
  runnerEntryPath?: string;
  state: BrowserWatchInvalidationState;
}): BrowserWatchInvalidationOutcome => {
  const reachability = collectBrowserWatchReachability({
    compilations,
    setupFiles,
    manifestPath,
    runnerEntryPath,
    state,
  });
  return resolveAffectedBrowserTestFiles({
    reachability,
    entryTestFiles,
  });
};
