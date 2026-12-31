import vm from 'node:vm';

export const shouldInterop = ({
  interopDefault = true,
  modulePath,
  mod,
}: {
  interopDefault?: boolean;
  modulePath: string;
  mod: any;
}): boolean => {
  if (!interopDefault) {
    return false;
  }
  // keep nodejs syntax
  // TODO: should also skip for `.js` with `type="module"`
  return !modulePath.endsWith('.mjs') && 'default' in mod;
};

const isPrimitive = (v: any): boolean => v !== Object(v);

export function interopModule(mod: any): { mod: any; defaultExport: any } {
  if (isPrimitive(mod)) {
    return {
      mod: { default: mod },
      defaultExport: mod,
    };
  }

  const defaultExport = 'default' in mod ? mod.default : mod;

  if (!isPrimitive(defaultExport) && '__esModule' in defaultExport) {
    return {
      mod: defaultExport,
      defaultExport:
        'default' in defaultExport ? defaultExport.default : defaultExport,
    };
  }

  return { mod, defaultExport };
}

/**
 * Wrap an interop'd module in a Proxy that exposes a synthetic `default`
 * (the unwrapped value from `interopModule`) across property access, `in`,
 * descriptor lookup, and enumeration. Without an `ownKeys` trap, spread /
 * `Object.keys` / pretty-format silently drop the synthetic key and diverge
 * from a real Module Namespace.
 *
 * When `mod` is non-extensible (e.g., `module.exports = Object.freeze({...})`),
 * `ownKeys` / `getOwnPropertyDescriptor` skip synthesis — Proxy invariants
 * forbid reporting keys absent from a non-extensible target. `get` / `has`
 * still resolve `ns.default` and `'default' in ns`. Mirrors
 * https://github.com/vitest-dev/vitest/issues/2596.
 */
export function createInteropProxy(mod: any, defaultExport: any): any {
  return new Proxy(mod, {
    get(mod, prop) {
      if (prop === 'default') {
        return defaultExport;
      }
      if (
        prop === 'then' &&
        !('then' in mod) &&
        typeof defaultExport?.then === 'function'
      ) {
        return undefined;
      }
      /**
       * interop invalid named exports. eg:
       * exports: module.exports = { a: 1 }
       * import: import { a } from 'mod';
       */
      return mod[prop] ?? defaultExport?.[prop];
    },
    has(mod, prop) {
      if (prop === 'default') {
        return defaultExport !== undefined;
      }
      return (
        prop in mod || (!isPrimitive(defaultExport) && prop in defaultExport)
      );
    },
    getOwnPropertyDescriptor(mod, prop): any {
      const descriptor = Reflect.getOwnPropertyDescriptor(mod, prop);
      if (descriptor) {
        return descriptor;
      }
      if (
        prop === 'default' &&
        defaultExport !== undefined &&
        Object.isExtensible(mod)
      ) {
        return {
          value: defaultExport,
          enumerable: true,
          configurable: true,
        };
      }
    },
    ownKeys(mod) {
      const keys = Reflect.ownKeys(mod);
      if (
        defaultExport !== undefined &&
        !keys.includes('default') &&
        Object.isExtensible(mod)
      ) {
        keys.push('default');
      }
      return keys;
    },
  });
}

export type VmContextCache<T> = {
  get: (vmContext?: vm.Context) => Map<string, T>;
  clear: () => void;
};

export const createVmContextCache = <T>(): VmContextCache<T> => {
  const defaultCache = new Map<string, T>();
  let vmCaches = new WeakMap<vm.Context, Map<string, T>>();

  return {
    get(vmContext?: vm.Context): Map<string, T> {
      if (!vmContext) {
        return defaultCache;
      }

      let cache = vmCaches.get(vmContext);
      if (!cache) {
        cache = new Map();
        vmCaches.set(vmContext, cache);
      }
      return cache;
    },
    clear(): void {
      defaultCache.clear();
      vmCaches = new WeakMap();
    },
  };
};

// Caches vm.SyntheticModule by resolved module id to avoid nodejs/node#54735:
// repeatedly wrapping the same exports in fresh SyntheticModule instances
// races the V8 module-graph evaluation and segfaults the worker. One instance
// per resolved id structurally eliminates the race (mirrors vitest#7741).
const syntheticModuleCache = createVmContextCache<vm.SyntheticModule>();

// Keyed per-object entries (re-mockable module records and adapted VM JSON
// namespaces) stay separate from the path-keyed canonical module cache.
const keyedSyntheticModules = new WeakMap<object, vm.SyntheticModule>();

export const getOrCreateSyntheticModule = (
  something: Record<string, any>,
  resolvedId: string,
  defaultExport?: unknown,
  context?: vm.Context,
  moduleExports?: { value: unknown },
  cacheKey?: object,
): vm.SyntheticModule => {
  const cache = syntheticModuleCache.get(context);
  const cached = cacheKey
    ? keyedSyntheticModules.get(cacheKey)
    : cache.get(resolvedId);
  if (cached) {
    return cached;
  }

  const hasDefault = defaultExport !== undefined || 'default' in something;
  const namedKeys = Object.getOwnPropertyNames(something).filter(
    (key) => key !== 'default' && (key !== 'module.exports' || !moduleExports),
  );
  const exports = [
    ...(hasDefault ? ['default'] : []),
    ...namedKeys,
    ...(moduleExports ? ['module.exports'] : []),
  ];
  let resolvedDefault: unknown;
  if (hasDefault) {
    resolvedDefault =
      defaultExport !== undefined ? defaultExport : something.default;
  }

  const syntheticModule = new vm.SyntheticModule(
    exports,
    () => {
      for (const name of exports) {
        syntheticModule.setExport(
          name,
          name === 'default'
            ? resolvedDefault
            : name === 'module.exports'
              ? moduleExports?.value
              : something[name],
        );
      }
    },
    {
      identifier: resolvedId,
      ...(context ? { context } : {}),
    },
  );

  if (cacheKey) keyedSyntheticModules.set(cacheKey, syntheticModule);
  else cache.set(resolvedId, syntheticModule);
  return syntheticModule;
};

/**
 * Wrap a plain exports object in a `vm.SyntheticModule` so it can participate
 * in the `vm.Module` graph as a link() or importModuleDynamically result.
 *
 * Default-export semantics are driven by the caller:
 * - Pass `defaultExport` when the source has an explicit default (CJS interop,
 *   JSON, WASM, native ESM with `export default`).
 * - Omit `defaultExport` for native ESM namespaces with only named exports —
 *   no `default` key is synthesized, so the consumer namespace shape stays
 *   identical to the original ESM namespace.
 */
export const asModule = async (
  something: Record<string, any>,
  resolvedId: string,
  defaultExport?: unknown,
  context?: vm.Context,
  cacheKey?: object,
): Promise<vm.SyntheticModule> => {
  const syntheticModule = getOrCreateSyntheticModule(
    something,
    resolvedId,
    defaultExport,
    context,
    undefined,
    cacheKey,
  );
  if (syntheticModule.status === 'unlinked') {
    await syntheticModule.link(() => {
      throw new Error('Synthetic modules cannot have dependencies.');
    });
  }
  if (syntheticModule.status === 'linked') {
    await syntheticModule.evaluate();
  }

  return syntheticModule;
};

export const clearSyntheticModuleCache = (): void => {
  syntheticModuleCache.clear();
};

/**
 * Drop the per-chunk cache cleaners registered by the cache-control runtime
 * module (see `core/plugins/moduleCacheControl.ts`). Call only on a full flush:
 * the runtime chunks are evicted, so re-evaluating each one re-registers a fresh
 * cleaner — keeping the old ones would pin stale chunk caches across rebuilds.
 */
export const clearCacheCleaners = (): void => {
  (
    globalThis as {
      __rstest_cache_cleaners__?: Set<(testEntryPath: string) => void>;
    }
  ).__rstest_cache_cleaners__?.clear();
};

/**
 * Fully flush every loader's module cache. A reused worker under `isolate: false`
 * can serve both ESM- and CJS-output projects, each backed by a different loader
 * (`loadEsModule` / `loadModule`) with its own cache. On a watch rebuild (bumped
 * `buildId`) both must be cleared, or the loader not used by the first task to
 * see the new build keeps serving its previous-build runtime cache. Centralized
 * here so a new loader is wired in one place, not at every flush call site.
 */
export const flushAllLoaderCaches = async (): Promise<void> => {
  const [esm, cjs] = await Promise.all([
    import('./loadEsModule'),
    import('./loadModule'),
  ]);
  esm.clearModuleCache();
  cjs.clearModuleCache();
};
