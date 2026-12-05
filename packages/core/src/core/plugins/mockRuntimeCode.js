// Rstest runtime code should be prefixed with `rstest_` to avoid conflicts with other runtimes.

//#region proxy __webpack_require__
// The proxy target is the original `__webpack_require__` itself, so all
// property operations — get/set/`in`/`for...in`/`hasOwnProperty` — hit the
// one real object through the default traps, regardless of whether a runtime
// property was assigned before or after this proxy was installed. (A
// wrapper-function target splits properties across two objects and needs
// hand-written merge traps for every read path; rspack's HMR runtime, which
// clones `__webpack_require__` per module via `for...in` + `hasOwnProperty`,
// silently drops `.m`/`.c`/`.i` under that split and crashes headed watch.)
rstestRequireHandlers.apply = function (target, thisArg, args) {
  try {
    return Reflect.apply(target, thisArg, args);
  } catch (e) {
    const errMsg = e.message ?? e.toString();
    if (
      errMsg.includes('__webpack_modules__[moduleId] is not a function') ||
      errMsg.includes('__rspack_modules[moduleId] is not a function')
    ) {
      throw new Error(`[Rstest] Cannot find module "${args[0]}"`);
    }
    throw e;
  }
};
rstestRequireHandlers.set = (target, property, value) =>
  Reflect.set(target, property, value);
__webpack_require__ = new Proxy(__webpack_require__, rstestRequireHandlers);
//#endregion

const originalModules = (__webpack_require__.rstest_original_modules = {});
const sharedOriginals = new Map();
let originalRecords = sharedOriginals;
const originalFactories =
  (__webpack_require__.rstest_original_module_factories = {});

// ESM and CommonJS conditions can resolve one package request to different
// module ids, so keep their aliases separate. Dynamic imports use the ESM map.
__webpack_require__.rstest_mocked_ids_by_request = Object.create(null);
__webpack_require__.rstest_mocked_ids_by_request_cjs = Object.create(null);
__webpack_require__.rstest_mock_generations = Object.create(null);

const nextMockGeneration = () =>
  (globalThis.__rstest_mock_generation__ =
    (globalThis.__rstest_mock_generation__ ?? 0) + 1);

const hasOwn = (target, property) => Object.hasOwn(target, property);

const isPromise = (value) => value instanceof Promise;

// Restore a module id to its captured original factory and drop its cache
// entry — undoing a mock.
const restoreOriginalFactory = (id) => {
  if (hasOwn(originalFactories, id)) {
    if (originalFactories[id]) __webpack_modules__[id] = originalFactories[id];
    else delete __webpack_modules__[id];
    delete originalFactories[id];
  }
  delete originalModules[id];
  originalRecords.delete(id);
  if (originalRecords !== sharedOriginals) sharedOriginals.delete(id);
  delete __webpack_module_cache__[id];
};

// Observe synchronous imports only for the duration of this evaluation. A
// nested mock can install its own observer without losing its parent's edges.
const withImportObserver = (onImport, run) => {
  const apply = rstestRequireHandlers.apply;
  let importer;
  const currentImporter = () => importer;
  rstestRequireHandlers.apply = (target, thisArg, args) => {
    const [id] = args;
    onImport(id, currentImporter);
    const parent = importer;
    importer = id;
    try {
      return apply(target, thisArg, args);
    } finally {
      importer = parent;
    }
  };
  try {
    return run();
  } finally {
    rstestRequireHandlers.apply = apply;
  }
};

// A recursive requireActual can return before an ESM original finishes.
// Preserve namespace identity for the completed module too. Only enumeration
// needs a partial view: direct binding reads retain their normal TDZ errors.
const partialActualNamespaces = new WeakMap();
const readOriginalExports = (record) => {
  const exports = record.exports;
  if (
    record.loaded ||
    exports?.[Symbol.toStringTag] !== 'Module' ||
    partialActualNamespaces.has(record)
  ) {
    return exports;
  }

  let keys;
  let copied;
  const handler = {
    ownKeys(target) {
      const names = Reflect.ownKeys(target);
      keys = new Set(names);
      copied = undefined;
      return names;
    },
    getOwnPropertyDescriptor(target, key) {
      const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
      copied = undefined;
      if (
        !keys?.delete(key) ||
        !descriptor?.configurable ||
        !descriptor.enumerable ||
        !descriptor.get
      ) {
        return descriptor;
      }
      try {
        // A spread gets the value immediately after inspecting the descriptor.
        copied = { key, value: Reflect.get(target, key) };
        return descriptor;
      } catch (error) {
        if (!(error instanceof ReferenceError) || !Object.isExtensible(target))
          throw error;
        view.incomplete = true;
        return undefined;
      }
    },
    get(target, key, receiver) {
      const entry = copied;
      copied = undefined;
      if (entry?.key === key) return entry.value;
      return Reflect.get(target, key, receiver);
    },
  };
  const view = {
    incomplete: false,
    finish() {
      for (const trap of Object.keys(handler)) delete handler[trap];
    },
  };
  partialActualNamespaces.set(record, view);
  return (record.exports = new Proxy(exports, handler));
};

// Explicit requireActual calls share the original record, while regular imports
// (including imports made by the original factory) still resolve to the mock.
const evaluateOriginalModule = (id) => {
  if (hasOwn(originalModules, id)) return originalModules[id];
  if (originalRecords.has(id))
    return readOriginalExports(originalRecords.get(id));

  const original = originalFactories[id];
  if (!original) return undefined;

  const mock = __webpack_modules__[id];
  const cached = __webpack_module_cache__[id];
  // Let Rspack construct the original record (including HMR and async-module
  // state), then put the public mock back before executing user code.
  let record;
  delete __webpack_module_cache__[id];
  __webpack_modules__[id] = function (module, exports, require) {
    record = module;
    __webpack_modules__[id] = mock;
    if (cached) __webpack_module_cache__[id] = cached;
    else delete __webpack_module_cache__[id];
    originalRecords.set(id, module);
    try {
      return original.call(this, module, exports, require);
    } finally {
      partialActualNamespaces.get(module)?.finish();
    }
  };
  try {
    const result = __webpack_require__(id);
    partialActualNamespaces.get(record)?.complete?.();
    return result;
  } catch (error) {
    originalRecords.delete(id);
    throw error;
  } finally {
    partialActualNamespaces.delete(record);
    __webpack_modules__[id] = mock;
    if (cached) __webpack_module_cache__[id] = cached;
  }
};

// An automock needs the original export shape even when its importer is still
// defining a base class. Evaluate unfinished modules in private records. A
// nested automock must never return an original from its caller's evaluation.
const buildingTemplates = new Set();
const evaluateAutomockTemplate = (id) => {
  const original = originalRecords.get(id);
  if (originalRecords === sharedOriginals && original?.loaded) {
    return original.exports;
  }
  const cache = __webpack_module_cache__;
  const previousOriginals = originalRecords;
  const scope = new Map();
  const visited = new Map();
  const restore = new Set();
  const mock = __webpack_modules__[id];

  const isolate = (child, currentImporter) => {
    if (originalRecords !== scope) return;
    // An outer template already provides partial exports for this back-edge.
    if (child !== id && buildingTemplates.has(child)) return;
    let entry = visited.get(child);
    if (!entry) {
      const previous = cache[child];
      if (previous?.loaded) return;
      entry = { previous, importers: new Set() };
      visited.set(child, entry);
      if (previous || previousOriginals !== sharedOriginals) restore.add(child);
      if (previous) delete cache[child];
    }
    const parent = currentImporter();
    if (parent !== undefined) entry.importers.add(parent);
  };

  buildingTemplates.add(id);
  originalRecords = scope;
  __webpack_modules__[id] = originalFactories[id];
  try {
    const exports = withImportObserver(isolate, () => __webpack_require__(id));
    // Reuse a completed template only when it captured no private dependencies.
    if (
      previousOriginals === sharedOriginals &&
      scope.size === 0 &&
      restore.size === 1 &&
      restore.has(id)
    ) {
      sharedOriginals.set(id, cache[id]);
    }
    return exports;
  } finally {
    __webpack_modules__[id] = mock;
    originalRecords = previousOriginals;
    buildingTemplates.delete(id);
    // Keep new independent dependencies in the live graph. Discard consumers
    // of private records, or all new records when returning to an outer probe.
    for (const child of restore) {
      const { previous, importers } = visited.get(child);
      if (previous) cache[child] = previous;
      else delete cache[child];
      for (const parent of importers) {
        if (visited.has(parent)) restore.add(parent);
      }
    }
  }
};

/**
 * Define named exports on __webpack_exports__ from a module object, and
 * auto-create a `default` export for CJS-style modules that lack one.
 * This preserves `import foo from 'mod'` behavior for mocked CJS modules.
 */
const defineExportsWithCjsInterop = (
  moduleObj,
  __webpack_exports__,
  commonJs = false,
) => {
  // Rspack's `.d` defines configurable getters, which `rs.spyOn` relies on to
  // redefine exports. Do not replace these with hand-written getters.
  __webpack_require__.r(__webpack_exports__);
  if (
    moduleObj === null ||
    (typeof moduleObj !== 'object' && typeof moduleObj !== 'function')
  ) {
    __webpack_require__.d(__webpack_exports__, { default: () => moduleObj });
    return;
  }
  // A null prototype keeps a `__proto__` export as an own getter key.
  const getters = Object.create(null);
  for (const key of Object.getOwnPropertyNames(moduleObj)) {
    getters[key] = () => moduleObj[key];
  }
  if (!moduleObj.__esModule && (commonJs || !('default' in moduleObj))) {
    getters.default = () => moduleObj;
  }
  __webpack_require__.d(__webpack_exports__, getters);
};

const getFactoryResult = (factory) => {
  const result = factory();
  if (isPromise(result)) {
    throw new Error(
      `[Rstest] An async mock factory is not supported. ` +
        `Use a sync factory; to keep part of the original module, ` +
        `import it with \`with { rstest: 'importActual' }\` and spread it in.`,
    );
  }
  return result;
};

const pendingOriginalRecord = (id) => {
  const record = originalRecords.get(id);
  if (record && !record.loaded) return record;
};

// A spy exposes initialized original exports until publication. A factory
// publishes its replacement on a dependency's first read. The original's own
// initializer can also read back through a dependency: re-entering its factory
// there could spread exports that very initializer has yet to assign.
const withPendingNamespace = (id, module, namespace, run, publishFactory) => {
  let handler;
  const onImport = (child, currentImporter) => {
    if (handler || __webpack_module_cache__[child] !== module) return;
    __webpack_require__.r(namespace);
    handler = {};
    for (const operation of [
      'get',
      'has',
      'getOwnPropertyDescriptor',
      'ownKeys',
    ]) {
      handler[operation] = (target, ...args) => {
        const [key] = args;
        // Rspack probes ESM markers even when merely binding an import.
        if (operation === 'ownKeys' || !hasOwn(target, key)) {
          const caller = currentImporter();
          if (operation === 'get' && (!publishFactory || caller === id)) {
            const partial = pendingOriginalRecord(id)?.exports;
            if (partial != null && hasOwn(partial, key)) return partial[key];
          }
          publishFactory?.(caller);
        }
        return Reflect[operation](target, ...args);
      };
    }
    module.exports = new Proxy(namespace, handler);
  };
  try {
    return withImportObserver(onImport, run);
  } finally {
    if (handler) {
      for (const trap of Object.keys(handler)) delete handler[trap];
    }
  }
};

const initializeNamespaceMock = (id, factory, module, namespace) => {
  let initialized = false;
  let partialResult;
  const evaluating = new Set();

  const publish = (result) => {
    if (partialResult) {
      for (const key of Reflect.ownKeys(result)) {
        if (!hasOwn(partialResult, key)) {
          Object.defineProperty(
            partialResult,
            key,
            Object.getOwnPropertyDescriptor(result, key),
          );
        }
      }
    }
    defineExportsWithCjsInterop(partialResult ?? result, namespace);
    initialized = true;
  };

  const evaluate = (caller) => {
    // A new dependency can advance the cycle. Re-entering from the same
    // caller would only ask for the same partially initialized exports again.
    if (initialized || evaluating.has(caller)) return;
    evaluating.add(caller);
    try {
      const record = pendingOriginalRecord(id);
      const result = getFactoryResult(factory);
      const view = record && partialActualNamespaces.get(record);
      if (
        !initialized &&
        view?.incomplete &&
        result != null &&
        (Object.getPrototypeOf(result) === Object.prototype ||
          Object.getPrototypeOf(result) === null)
      ) {
        // The synthetic CJS default and the named exports must keep pointing
        // to the same values when the outer factory supplies the late exports.
        partialResult = Object.create(Object.getPrototypeOf(result));
        // With requireActual first there is no outer mock factory to resume.
        if (evaluating.size === 1)
          view.complete = () => publish(getFactoryResult(factory));
      }
      if (!initialized || partialResult) publish(result);
    } finally {
      evaluating.delete(caller);
    }
  };

  withPendingNamespace(
    id,
    module,
    namespace,
    () => evaluate(undefined),
    evaluate,
  );
};

const createMockedModule = (originalModule, isSpy) => {
  return (
    globalThis.RSTEST_API?.rstest?.mockObject(originalModule, {
      spy: isSpy,
    }) || originalModule
  );
};

const createUnmockImplementation = (mockedIdsByRequest) => (id, request) => {
  restoreOriginalFactory(id);

  // `request` is `undefined` under an older @rspack/core that omits the request
  // literal; the guard can be dropped once the minimum @rspack/core always emits it.
  if (request !== undefined) {
    delete mockedIdsByRequest[request];
  }
};

//#region rs.unmock
__webpack_require__.rstest_unmock = createUnmockImplementation(
  __webpack_require__.rstest_mocked_ids_by_request,
);
//#endregion

//#region rs.doUnmock
__webpack_require__.rstest_do_unmock = __webpack_require__.rstest_unmock;
//#endregion

//#region rs.unmockRequire
__webpack_require__.rstest_unmock_require = createUnmockImplementation(
  __webpack_require__.rstest_mocked_ids_by_request_cjs,
);
//#endregion

//#region rs.doUnmockRequire
__webpack_require__.rstest_do_unmock_require =
  __webpack_require__.rstest_unmock_require;
//#endregion

//#region rs.requireActual
const getActualModule = (id) => {
  if (hasOwn(originalFactories, id)) {
    return evaluateOriginalModule(id);
  }
  // Use fallback module if the module is not mocked.
  return __webpack_require__(id);
};

__webpack_require__.rstest_require_actual = (id) => {
  const actualModule = getActualModule(id);
  if (isPromise(actualModule) && hasOwn(actualModule, __webpack_require__.aE)) {
    throw new Error(
      `[Rstest] rs.requireActual() cannot synchronously load "${id}" because its dependency graph uses top-level await. Use the asynchronous rs.importActual() API instead.`,
    );
  }
  return actualModule;
};

__webpack_require__.rstest_import_actual = (id) =>
  Promise.resolve(getActualModule(id));
//#endregion

const getMockImplementation = (mockType = 'mock') => {
  const isMockRequire =
    mockType === 'mockRequire' || mockType === 'doMockRequire';
  const mockedIdsByRequest = isMockRequire
    ? __webpack_require__.rstest_mocked_ids_by_request_cjs
    : __webpack_require__.rstest_mocked_ids_by_request;

  // The mock and mockRequire will resolve to different module ids when the module is a dual package.
  return (id, modFactory, request) => {
    // Point a dynamic `import(request)` — which carries a different external
    // module id — at this mocked id, so `rstest_dynamic_require` resolves it
    // here. No-ops under an older @rspack/core that omits the request literal.
    const registerRequestAlias = () => {
      if (request !== undefined) {
        mockedIdsByRequest[request] = id;
      }
    };

    // Only the first registration can capture a public cache entry as real.
    // On a re-mock the same slot belongs to the previous replacement.
    const firstRegistration = !hasOwn(originalFactories, id);
    const cachedOriginal = firstRegistration && __webpack_module_cache__[id];
    const installFactory = (factory) => {
      if (firstRegistration) {
        originalFactories[id] = __webpack_modules__[id];
        if (cachedOriginal) originalModules[id] = cachedOriginal.exports;
      }
      __webpack_modules__[id] = factory;
      delete __webpack_module_cache__[id];
      __webpack_require__.rstest_mock_generations[id] = nextMockGeneration();
      registerRequestAlias();
    };

    // Handle options object: { spy: true } or { mock: true }
    if (modFactory && typeof modFactory === 'object') {
      const isSpy = modFactory.spy === true;
      const isMock = modFactory.mock === true;
      if (!isSpy && !isMock) {
        throw new Error(
          `[Rstest] rs.${mockType}() options must be { spy: true } or { mock: true }`,
        );
      }

      const hasLoadedOriginal = cachedOriginal || hasOwn(originalModules, id);
      const createMockFactory = (originalModule) => {
        if (
          originalModule === undefined &&
          !hasLoadedOriginal &&
          !originalFactories[id]
        ) {
          const optionName = isSpy ? 'spy' : 'mock';
          throw new Error(
            `[Rstest] rs.${mockType}('${id}', { ${optionName}: true }) failed: cannot load original module`,
          );
        }

        const mockedModule = isPromise(originalModule)
          ? originalModule.then((resolvedModule) =>
              createMockedModule(resolvedModule, isSpy),
            )
          : createMockedModule(originalModule, isSpy);

        return function (module, exports) {
          if (isPromise(mockedModule) || isMockRequire) {
            module.exports = mockedModule;
            return;
          }

          const commonJs =
            typeof originalModule === 'function' ||
            (!originalModule?.__esModule &&
              originalModule?.[Symbol.toStringTag] !== 'Module');
          defineExportsWithCjsInterop(mockedModule, exports, commonJs);
          if (commonJs) {
            // require() reads module.exports. ESM lookups still need the namespace.
            module.rstest_mock_namespace = exports;
            module.exports = mockedModule;
          }
        };
      };

      if (hasLoadedOriginal) {
        const original = cachedOriginal
          ? cachedOriginal.exports
          : originalModules[id];
        installFactory(createMockFactory(original));
        return;
      }

      let template;
      const loadOriginal = () => {
        try {
          if (!isMock) return evaluateOriginalModule(id);
          if (originalRecords !== sharedOriginals)
            return evaluateAutomockTemplate(id);
          return (template ??= evaluateAutomockTemplate(id));
        } catch (cause) {
          const optionName = isSpy ? 'spy' : 'mock';
          throw new Error(
            `[Rstest] rs.${mockType}('${id}', { ${optionName}: true }) failed: cannot load original module`,
            { cause },
          );
        }
      };

      installFactory((module, exports) => {
        const initialize = () =>
          createMockFactory(loadOriginal())(module, exports);
        if (isSpy && isMockRequire) {
          // A CommonJS back-edge observes the original's initialized exports
          // until the completed spy replaces the public mock record.
          withImportObserver((child) => {
            if (child === id) {
              const original = pendingOriginalRecord(id);
              if (original) module.exports = original.exports;
            }
          }, initialize);
        } else if (isSpy) {
          withPendingNamespace(id, module, exports, initialize);
        } else {
          initialize();
        }
      });
      return;
    }

    if (typeof modFactory === 'string' || typeof modFactory === 'number') {
      // Manual mock resolved to a module id. Install a factory that requires it
      // (rather than only seeding the cache) so the mock survives
      // `rs.resetModules()` — which clears the cache — the same way function
      // factories do. A cache-only entry would be dropped on reset, leaving a
      // later `import()` to fall back to the original (real) module.
      const finalModFactory = function (__webpack_module__) {
        __webpack_module__.exports = __webpack_require__(modFactory);
      };

      installFactory(finalModFactory);
    } else if (typeof modFactory === 'function') {
      installFactory((module, exports) => {
        try {
          if (isMockRequire) {
            module.exports = getFactoryResult(modFactory);
          } else {
            initializeNamespaceMock(id, modFactory, module, exports);
          }
        } catch (error) {
          // A factory can re-mock and load the same id before throwing.
          if (__webpack_module_cache__[id] === module) {
            delete __webpack_module_cache__[id];
          }
          throw error;
        }
      });
    }
  };
};

// #region rs.mock
__webpack_require__.rstest_mock = getMockImplementation('mock');
// #endregion

// #region rs.mockRequire
__webpack_require__.rstest_mock_require = getMockImplementation('mockRequire');
// #endregion

// #region rs.doMock
__webpack_require__.rstest_do_mock = getMockImplementation('doMock');
// #endregion

// #region rs.doMockRequire
__webpack_require__.rstest_do_mock_require =
  getMockImplementation('doMockRequire');
// #endregion

//#region dynamic import() interception
const importMockedModule = (id) => {
  const exports = __webpack_require__(id);
  return __webpack_module_cache__[id]?.rstest_mock_namespace ?? exports;
};

/**
 * Resolves an externalized `await import(request)`. rspack gives the dynamic
 * import a different external module id (`id`) than the one the hoisted
 * `rs.mock` patched, so the mocked id is looked up by `request` and required
 * in place of `id` — the mock keeps one instance per request, `id`'s factory
 * and cache are never touched, and `rs.unmock` needs no per-id undo. When the
 * request isn't mocked, behave exactly like `__webpack_require__(id)`.
 */
__webpack_require__.rstest_dynamic_require = (id, request) => {
  const mockedId =
    __webpack_require__.rstest_mocked_ids_by_request[request] ??
    __webpack_require__.rstest_mocked_ids_by_request_cjs[request];
  return mockedId !== undefined
    ? importMockedModule(mockedId)
    : __webpack_require__(id);
};

const resolveRstestMockRequest = (request, origin) => {
  const isRelative =
    request[0] === '.' &&
    (request[1] === '/' ||
      request[1] === '\\' ||
      (request[1] === '.' && (request[2] === '/' || request[2] === '\\')));
  if (!origin || !isRelative) {
    return request;
  }

  const originParts = origin.replaceAll('\\', '/').split('/');
  originParts.pop();
  for (const part of request.replaceAll('\\', '/').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') originParts.pop();
    else originParts.push(part);
  }
  return originParts.join('/') || '/';
};

const findRstestMockedId = (
  request,
  origin,
  mockedIdsByRequest,
  fallbackMockedIdsByRequest,
) => {
  const resolvedRequest = resolveRstestMockRequest(request, origin);
  return (
    mockedIdsByRequest[request] ??
    mockedIdsByRequest[resolvedRequest] ??
    mockedIdsByRequest[`${origin ?? ''}\0${request}`] ??
    fallbackMockedIdsByRequest[request] ??
    fallbackMockedIdsByRequest[resolvedRequest] ??
    fallbackMockedIdsByRequest[`${origin ?? ''}\0${request}`]
  );
};

const getRstestMockTargetId = (
  id,
  request,
  origin,
  mockedIdsByRequest,
  fallbackMockedIdsByRequest,
) => {
  const mockedId = findRstestMockedId(
    request,
    origin,
    mockedIdsByRequest,
    fallbackMockedIdsByRequest,
  );
  const targetId = mockedId !== undefined ? mockedId : id;
  if (targetId === undefined || targetId === null) {
    const originSuffix = origin ? ` from ${JSON.stringify(origin)}` : '';
    throw new Error(
      `[Rstest] Cannot find module ${JSON.stringify(request)}${originSuffix}`,
    );
  }
  return targetId;
};

// `rs.importMock(request)` uses the ESM request alias registered by `rs.mock`. The
// generated dynamic import may have a different module id (or no bundled
// target at all), so prefer the registered mock whenever one exists.
__webpack_require__.rstest_import_mock = (id, request, origin) => {
  if (origin === undefined) {
    origin = request;
    request = id;
    id = undefined;
  }
  return Promise.resolve().then(() => {
    const targetId = getRstestMockTargetId(
      id,
      request,
      origin,
      __webpack_require__.rstest_mocked_ids_by_request,
      __webpack_require__.rstest_mocked_ids_by_request_cjs,
    );
    return importMockedModule(targetId);
  });
};

// `rs.requireMock(request)` uses the CommonJS alias registered by rs.mockRequire.
__webpack_require__.rstest_require_mock = (id, request, origin) => {
  if (origin === undefined) {
    origin = request;
    request = id;
    id = undefined;
  }
  const targetId = getRstestMockTargetId(
    id,
    request,
    origin,
    __webpack_require__.rstest_mocked_ids_by_request_cjs,
    __webpack_require__.rstest_mocked_ids_by_request,
  );
  return __webpack_require__(targetId);
};

// Non-literal dynamic `import(expr)` calls bypass rspack's static rewrite to
// `rstest_dynamic_require` and flow through the worker's `__rstest_dynamic_import__`
// hook instead. Expose a resolver on `globalThis` so the worker can check the
// active mock registry before falling back to native module loading.
__webpack_require__.rstest_resolve_dynamic_import = (request, origin) => {
  const mockedId = findRstestMockedId(
    request,
    origin,
    __webpack_require__.rstest_mocked_ids_by_request,
    __webpack_require__.rstest_mocked_ids_by_request_cjs,
  );
  if (mockedId === undefined) {
    return undefined;
  }
  return {
    cacheKey: `${mockedId}:${__webpack_require__.rstest_mock_generations[mockedId] ?? 0}`,
    exports: Promise.resolve().then(() => __webpack_require__(mockedId)),
  };
};
if (
  typeof globalThis.__rstest_register_dynamic_import_resolver__ === 'function'
) {
  globalThis.__rstest_register_dynamic_import_resolver__(
    __webpack_require__.rstest_resolve_dynamic_import,
  );
} else {
  globalThis.__rstest_resolve_dynamic_import__ =
    __webpack_require__.rstest_resolve_dynamic_import;
}
//#endregion

//#region rs.reset_modules
__webpack_require__.rstest_reset_modules = () => {
  const mockedIds = Object.keys(originalModules);
  Object.keys(__webpack_module_cache__).forEach((id) => {
    // Do not reset mocks registry.
    if (!mockedIds.includes(id)) {
      delete __webpack_module_cache__[id];
    }
  });
};
//#endregion

//#region rs.hoisted
__webpack_require__.rstest_hoisted = (fn) => {
  return fn();
};
//#endregion
