import { readFile } from 'node:fs/promises';
import {
  builtinModules,
  createRequire as createNativeRequire,
} from 'node:module';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import type vm from 'node:vm';
import {
  asModule,
  createInteropProxy,
  interopModule,
  shouldInterop,
} from './interop';
import {
  getVmExternalModules,
  loadVmExternalModules,
} from './vm/externalModulesLoader';

/**
 * Shared dynamic-import resolution + interop policy for both worker loaders.
 *
 * `loadModule.ts` (CJS, `vm.runInThisContext`) and `loadEsModule.ts` (ESM,
 * `vm.SourceTextModule`) used to each carry a private copy of this strategy,
 * and the copies had drifted — most visibly, the `node:` interop-skip existed
 * only on the ESM path, so a CJS `import('node:fs')` was interop-wrapped while
 * the same import on the ESM path was not. Centralizing the policy here keeps
 * the two `vm` state machines as the only genuine per-loader adapters; the
 * resolution rules and the post-import interop decision now live in one place.
 */

export type DynamicMockLookup = (
  request: string,
) => { exports: unknown; record: object } | undefined;

// Cache ownership follows the actual runtime chunk, including under isolate: false.
export const dynamicMockLookups: WeakMap<object, DynamicMockLookup> =
  new WeakMap();

// Keep the plain-object view used by bundled JSON imports, including primitive JSON.
const withDefaultExport = (value: unknown) => ({
  ...Object(value),
  default: value,
});

const isMockNamespace = (value: unknown): value is Record<string, unknown> =>
  value !== null &&
  typeof value === 'object' &&
  (('__esModule' in value && value.__esModule === true) ||
    (Symbol.toStringTag in value && value[Symbol.toStringTag] === 'Module'));

export const importRegisteredMock = (
  runtime: object | undefined,
  specifier: string,
  returnModule: boolean,
  importAttributes: ImportCallOptions & { rstest?: string; type?: string },
  vmContext?: vm.Context,
): Promise<unknown> | undefined => {
  const attributes = importAttributes?.with ?? importAttributes;
  // A relative request string can name a different module in each source file.
  if (
    attributes?.rstest === 'importActual' ||
    /^\.\.?([\\/]|$)/.test(specifier)
  )
    return;
  const mock = runtime && dynamicMockLookups.get(runtime)?.(specifier);
  if (!mock) return;
  return Promise.resolve(mock.exports).then((exports) => {
    // mockRequire and manual CommonJS mocks can return raw module.exports.
    const namespace = isMockNamespace(exports)
      ? exports
      : withDefaultExport(exports);
    const view =
      specifier.endsWith('.json') || attributes?.type === 'json'
        ? withDefaultExport(namespace.default)
        : namespace;
    return returnModule
      ? asModule(view, specifier, view.default, vmContext, mock.record)
      : view;
  });
};

const importMetaResolve = import.meta.resolve?.bind(import.meta);

const isBuiltinSpecifier = (specifier: string): boolean =>
  specifier.startsWith('node:') || builtinModules.includes(specifier);

/**
 * Normalize a builtin specifier to its `node:` canonical form. Node treats the
 * bare (`path`) and prefixed (`node:path`) spellings as one module, but the
 * `returnModule` path keys its `SyntheticModule` cache by this id, so a bare id
 * would split `import('path')` and `import('node:path')` into two distinct
 * module instances. Every `builtinModules` entry is importable with the `node:`
 * prefix, so prefixing is always safe.
 */
const toNodeBuiltin = (specifier: string): string =>
  specifier.startsWith('node:') ? specifier : `node:${specifier}`;

const resolveModule = (specifier: string, resolveBase: string): string => {
  const parentURL = resolveBase.startsWith('file:')
    ? resolveBase
    : pathToFileURL(resolveBase).href;

  if (!importMetaResolve) {
    return pathToFileURL(createNativeRequire(parentURL).resolve(specifier))
      .href;
  }

  // Node's loader hook worker clones the parent URL when native TypeScript
  // loading is active. Passing URL objects can throw DataCloneError there.
  return importMetaResolve(specifier, parentURL);
};

type ImportMetaResolver = (specifier: string, parent?: string | URL) => string;

export const createImportMetaResolve = (vmContext?: vm.Context) => {
  // The factory belongs to the loaded bundle, so resolver identity survives
  // repeated reads without retaining source modules across bundle reloads.
  const resolvers = new Map<string, ImportMetaResolver>();
  return (origin: string): ImportMetaResolver => {
    let resolve = resolvers.get(origin);
    if (!resolve) {
      const parentURL = pathToFileURL(origin).href;
      resolve = (specifier, parent = parentURL) => {
        const parentHref = typeof parent === 'string' ? parent : parent.href;
        return vmContext
          ? getVmExternalModules(vmContext).resolve(specifier, parentHref)
          : import.meta.resolve(specifier, parentHref);
      };
      resolvers.set(origin, resolve);
    }
    return resolve;
  };
};

/**
 * Resolve a dynamic-import specifier to the module path that Node's loader (or
 * the interop tail below) should consume.
 *
 * - Absolute specifiers are kept verbatim (as a `file://` href); builtins are
 *   normalized to their `node:` canonical form; everything else is resolved
 *   against the source module's origin.
 * - `origin` is the absolute path of the source module that produced the
 *   `import()` call, injected by rspack's `RstestPlugin` when
 *   `injectDynamicImportOrigin` is enabled, so relative specifiers in bundled
 *   deps resolve against the dep's own directory rather than the test entry's.
 *   Falling back to `testPath` keeps the vm `importModuleDynamically` / `link`
 *   callbacks (which have no origin to pass) working as before.
 */
export const resolveImportSpecifier = ({
  specifier,
  origin,
  testPath,
  vmContext,
}: {
  specifier: string;
  origin: string | undefined;
  testPath: string;
  vmContext?: vm.Context;
}): string => {
  const resolveBase = origin ?? testPath;

  // Use `.href` (full file:// URL) rather than `.pathname` for absolute
  // specifiers so Windows paths (`D:\a\foo.mjs`) round-trip through Node's ESM
  // loader as valid `file:///D:/...` URLs instead of `/D:/...`, which Node
  // re-resolves as `D:\D:\...` (double drive letter).
  return isAbsolute(specifier)
    ? pathToFileURL(specifier).href
    : specifier.startsWith('data:')
      ? specifier
      : isBuiltinSpecifier(specifier)
        ? toNodeBuiltin(specifier)
        : vmContext
          ? getVmExternalModules(vmContext).resolve(specifier, resolveBase)
          : resolveModule(specifier, resolveBase);
};

/**
 * Compile and instantiate a `.wasm` module from its on-disk source. VM imports
 * use the external-module loader so WebAssembly dependencies are resolved in
 * the same realm; the native path remains the fallback for non-VM execution.
 * This is the runtime path for `import(new URL('./x.wasm', import.meta.url).href)`
 * and other non-literal `.wasm` specifiers (#1455); direct `import './x.wasm'`
 * is instead turned into a self-contained module by `wasmLoader.mjs`.
 *
 * `Buffer.from` normalizes the read to an `ArrayBuffer`-backed buffer so it
 * satisfies `WebAssembly.compile`'s `BufferSource` (a raw `readFile` result is
 * typed as possibly `SharedArrayBuffer`-backed).
 */
export const loadWasm = async (
  filePath: string,
  returnModule?: boolean,
  vmContext?: vm.Context,
): Promise<any> => {
  if (vmContext) {
    const { getVmExternalModules } = await loadVmExternalModules();
    return getVmExternalModules(vmContext).import(
      pathToFileURL(filePath).href,
      true,
      returnModule === true,
    );
  }

  const wasmModule = await WebAssembly.compile(
    Buffer.from(await readFile(filePath)),
  );
  const exports = (await WebAssembly.instantiate(wasmModule)).exports as Record<
    string,
    any
  >;
  // Node's WebAssembly ESM namespace exposes the wasm exports as named exports
  // with no synthetic `default` (`'default' in ns === false`), so pass no
  // default export — `returnModule` then matches that shape unless the wasm
  // itself exports a member named `default`.
  return returnModule
    ? asModule(exports, filePath, undefined, vmContext)
    : exports;
};

/**
 * Import an already-resolved module path and apply the CJS-interop policy.
 *
 * `returnModule` selects the wrap strategy required by each vm adapter:
 * - `true`  — wrap the result in a `vm.SyntheticModule` (for `link` /
 *   `importModuleDynamically` results that must join the module graph).
 * - `false` — return the namespace (or an interop Proxy) directly for the
 *   `import()` call site.
 *
 * Builtin namespaces are never interop-wrapped — both the `node:`-prefixed and
 * the bare spelling (`path`, `fs/promises`), so `import('path')` and
 * `import('node:path')` resolve identically. Node already exposes a proper
 * namespace with named + default exports, and `interopModule` is a no-op for
 * them (their default carries no `__esModule`), so wrapping would only add a
 * redundant, transparent Proxy. `isBuiltinSpecifier` keeps both spellings on
 * the same branch.
 */
export const finalizeDynamicImport = async ({
  modulePath,
  importAttributes,
  interopDefault,
  returnModule,
  vmContext,
}: {
  modulePath: string;
  importAttributes: ImportCallOptions;
  interopDefault: boolean;
  returnModule?: boolean;
  vmContext?: vm.Context;
}): Promise<any> => {
  // Rstest importAttributes is used internally to distinguish `importActual`
  // and normal imports, and should not be passed to Node.js side, otherwise it
  // will cause ERR_IMPORT_ATTRIBUTE_UNSUPPORTED error.
  const attributes = Object.fromEntries(
    Object.entries(importAttributes?.with ?? importAttributes ?? {}).filter(
      ([name]) => name !== 'rstest',
    ),
  );

  const isJson = modulePath.endsWith('.json');
  const resolvedAttributes = isJson
    ? { type: 'json', ...attributes }
    : attributes;
  const vmModules = vmContext
    ? (await loadVmExternalModules()).getVmExternalModules(vmContext)
    : undefined;
  const returnVmModule = Boolean(vmModules && returnModule && !isJson);
  const importedModule = vmModules
    ? await vmModules.import(
        modulePath,
        interopDefault,
        returnVmModule,
        resolvedAttributes,
      )
    : await import(modulePath, { with: resolvedAttributes });

  // VM link callbacks must retain the canonical module and its graph identity.
  // Bundled JSON links still expose top-level properties like native pools,
  // cached separately so external-to-external JSON keeps its default-only graph.
  if (returnVmModule) return importedModule;

  if (isJson) {
    // `await import(jsonPath)` should return `{ default: jsonExports, ...jsonExports }`.
    return returnModule
      ? asModule(
          Object(importedModule.default),
          modulePath,
          importedModule.default,
          vmContext,
          vmModules ? importedModule : undefined,
        )
      : withDefaultExport(importedModule.default);
  }

  if (
    shouldInterop({
      interopDefault,
      modulePath,
      mod: importedModule,
    }) &&
    !isBuiltinSpecifier(modulePath)
  ) {
    const { mod, defaultExport } = interopModule(importedModule);
    if (returnModule) {
      return asModule(mod, modulePath, defaultExport, vmContext);
    }

    return createInteropProxy(mod, defaultExport);
  }

  if (returnModule) {
    return asModule(
      importedModule,
      modulePath,
      importedModule.default,
      vmContext,
    );
  }
  return importedModule;
};
