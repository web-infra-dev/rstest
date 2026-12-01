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
    if (errMsg.includes('__webpack_modules__[moduleId] is not a function')) {
      throw new Error(`[Rstest] Cannot find module "${args[0]}"`);
    }
    throw e;
  }
};
rstestRequireHandlers.set = (target, property, value) =>
  Reflect.set(target, property, value);
__webpack_require__ = new Proxy(__webpack_require__, rstestRequireHandlers);
//#endregion

__webpack_require__.rstest_original_modules = {};
const sharedOriginals = new Map();
let originalRecords = sharedOriginals;
__webpack_require__.rstest_original_module_factories = {};

// ESM and CommonJS conditions can resolve one package request to different
// module ids, so keep their aliases separate. Dynamic imports use the ESM map.
__webpack_require__.rstest_mocked_ids_by_request = Object.create(null);
__webpack_require__.rstest_mocked_ids_by_request_cjs = Object.create(null);

const hasOwn = (target, property) => Object.hasOwn(target, property);

const isPromise = (value) => value instanceof Promise;

// Restore a module id to its captured original factory and drop its cache
// entry — undoing a mock.
const restoreOriginalFactory = (id) => {
  const factory = __webpack_require__.rstest_original_module_factories[id];
  if (factory) {
    __webpack_modules__[id] = factory;
  }
  originalRecords.delete(id);
  if (originalRecords !== sharedOriginals) sharedOriginals.delete(id);
  delete __webpack_module_cache__[id];
};

// Capture a module id's current factory as its original, once — the inverse of
// restoreOriginalFactory. No-op if already captured.
const captureOriginalFactory = (id) => {
  if (!hasOwn(__webpack_require__.rstest_original_module_factories, id)) {
    __webpack_require__.rstest_original_module_factories[id] =
      __webpack_modules__[id];
  }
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

// Explicit requireActual calls share the original record, while regular imports
// (including imports made by the original factory) still resolve to the mock.
const evaluateOriginalModule = (id) => {
  const originals = __webpack_require__.rstest_original_modules;
  if (hasOwn(originals, id)) return originals[id];
  if (originalRecords.has(id)) return originalRecords.get(id).exports;

  const original = __webpack_require__.rstest_original_module_factories[id];
  if (!original) return undefined;

  const mock = __webpack_modules__[id];
  const cached = __webpack_module_cache__[id];
  // Let Rspack construct the original record (including HMR and async-module
  // state), then put the public mock back before executing user code.
  delete __webpack_module_cache__[id];
  __webpack_modules__[id] = function (module, exports, require) {
    __webpack_modules__[id] = mock;
    if (cached) __webpack_module_cache__[id] = cached;
    else delete __webpack_module_cache__[id];
    originalRecords.set(id, module);
    return original.call(this, module, exports, require);
  };
  try {
    return __webpack_require__(id);
  } catch (error) {
    originalRecords.delete(id);
    throw error;
  } finally {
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
  const factories = __webpack_require__.rstest_original_module_factories;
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
  __webpack_modules__[id] = factories[id];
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
const defineExportsWithCjsInterop = (moduleObj, __webpack_exports__) => {
  // Rspack's `.d` defines configurable getters, which `rs.spyOn` relies on to
  // redefine exports. Do not replace these with hand-written getters.
  __webpack_require__.r(__webpack_exports__);
  // A null prototype keeps a `__proto__` export as an own getter key.
  const getters = Object.create(null);
  for (const key of Object.getOwnPropertyNames(moduleObj)) {
    getters[key] = () => moduleObj[key];
  }
  if (!moduleObj.__esModule && !('default' in moduleObj)) {
    getters.default = () => moduleObj;
  }
  __webpack_require__.d(__webpack_exports__, getters);
};

// Merely binding a cyclic namespace must not run its factory a second time.
// Rspack can probe its ESM markers while binding a default import.
const createPendingNamespace = (id, namespace, initialize) => {
  __webpack_require__.r(namespace);
  const handler = {};
  for (const operation of [
    'get',
    'has',
    'getOwnPropertyDescriptor',
    'ownKeys',
  ]) {
    handler[operation] = (target, ...args) => {
      if (operation === 'get' && !hasOwn(target, args[0])) {
        const record = originalRecords.get(id);
        if (
          record &&
          !record.loaded &&
          record.exports != null &&
          hasOwn(record.exports, args[0])
        ) {
          return record.exports[args[0]];
        }
      }
      if (operation === 'ownKeys' || !hasOwn(target, args[0])) initialize();
      return Reflect[operation](target, ...args);
    };
  }
  return {
    exports: new Proxy(namespace, handler),
    finish() {
      for (const trap of Object.keys(handler)) delete handler[trap];
    },
  };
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

const withPendingNamespace = (id, module, namespace, run, onRead) => {
  let pending;
  const onImport = (child, currentImporter) => {
    if (!pending && __webpack_module_cache__[child] === module) {
      pending = createPendingNamespace(id, namespace, () =>
        onRead?.(currentImporter()),
      );
      module.exports = pending.exports;
    }
  };
  try {
    return withImportObserver(onImport, run);
  } finally {
    pending?.finish();
  }
};

const createNamespaceFactoryMock = (id, factory) => (module, namespace) => {
  let initialized = false;
  const evaluating = new Set();

  const evaluate = (caller) => {
    // A new dependency can advance the cycle. Re-entering from the same
    // caller would only ask for the same partially initialized exports again.
    if (initialized || evaluating.has(caller)) return;
    evaluating.add(caller);
    try {
      const result = getFactoryResult(factory);
      // The first completed result may already have been used to initialize
      // a dependency. Publishing it once preserves object and spy identity.
      if (!initialized) {
        defineExportsWithCjsInterop(result, namespace);
        initialized = true;
      }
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
  if (hasOwn(__webpack_require__.rstest_original_module_factories, id)) {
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

    // Swap in a mock factory: install it, drop the stale cache entry, and
    // alias the request to this id.
    const installFactory = (factory) => {
      __webpack_modules__[id] = factory;
      delete __webpack_module_cache__[id];
      registerRequestAlias();
    };

    // Only load the module if it's already in cache (to avoid side effects)
    const hasCachedModule = hasOwn(__webpack_module_cache__, id);
    let requiredModule = hasCachedModule
      ? __webpack_module_cache__[id].exports
      : undefined;
    const wasAlreadyLoaded = hasCachedModule;

    const hasSavedOriginalModule = hasOwn(
      __webpack_require__.rstest_original_modules,
      id,
    );

    if (!hasSavedOriginalModule && hasCachedModule) {
      __webpack_require__.rstest_original_modules[id] = requiredModule;
    }

    captureOriginalFactory(id);

    // Handle options object: { spy: true } or { mock: true }
    if (modFactory && typeof modFactory === 'object') {
      const isSpy = modFactory.spy === true;
      const isMock = modFactory.mock === true;
      if (!isSpy && !isMock) {
        throw new Error(
          `[Rstest] rs.${mockType}() options must be { spy: true } or { mock: true }`,
        );
      }

      const createMockFactory = (originalModule) => {
        if (!originalModule) {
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

        return function (__webpack_module__, __webpack_exports__) {
          if (isPromise(mockedModule) || isMockRequire) {
            __webpack_module__.exports = mockedModule;
            return;
          }

          defineExportsWithCjsInterop(mockedModule, __webpack_exports__);
        };
      };

      if (wasAlreadyLoaded) {
        installFactory(createMockFactory(requiredModule));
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
            const original = originalRecords.get(id);
            if (child === id && original && !original.loaded) {
              module.exports = original.exports;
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
      // CommonJS returns the raw factory result. A recursive require sees the
      // in-progress module record until the factory assigns module.exports.
      if (isMockRequire) {
        installFactory((module) => {
          module.exports = getFactoryResult(modFactory);
        });
      } else {
        installFactory(createNamespaceFactoryMock(id, modFactory));
      }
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
  return __webpack_require__(mockedId !== undefined ? mockedId : id);
};

const resolveRstestMockRequest = (request, origin) => {
  if (
    !origin ||
    request[0] !== '.' ||
    (request[1] !== '/' && request[1] !== '\\')
  ) {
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
    return __webpack_require__(targetId);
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
//#endregion

//#region rs.reset_modules
__webpack_require__.rstest_reset_modules = () => {
  const mockedIds = Object.keys(__webpack_require__.rstest_original_modules);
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
