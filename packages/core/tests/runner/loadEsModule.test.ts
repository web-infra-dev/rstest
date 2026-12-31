import { execFileSync } from 'node:child_process';
import {
  default as nativeFs,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import nativeFsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire, type Module } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { asModule } from '../../src/runtime/worker/interop';
import { RSTEST_REGISTER_MOCK_LOOKUP } from '../../src/runtime/worker/runtimeHooks';
import {
  appendSourceURL,
  clearModuleCache,
  getLoadedAssetFiles,
  loadModule,
  shouldInjectSourceURL,
} from '../../src/runtime/worker/loadEsModule';
import {
  clearModuleCache as clearCjsModuleCache,
  getLoadedAssetFiles as getLoadedCjsAssetFiles,
  loadModule as loadCjsModule,
} from '../../src/runtime/worker/loadModule';
import {
  clearVmExternalCompilationCache,
  disposeVmExternalModules,
  getVmExternalModules,
} from '../../src/runtime/worker/vm/externalModules';
import { resolveExternalSpecifier } from '../../src/runtime/worker/vm/externalModuleCache';
import { workerCache } from '../../src/runtime/worker/vm/cache';

// cspell:ignore QEAAAA extensionless

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixturePath = (name: string) => resolve(__dirname, 'fixtures', name);

describe('loadEsModule', () => {
  afterEach(() => {
    clearModuleCache();
  });

  it('canonicalizes bare builtin external imports', () => {
    expect(resolveExternalSpecifier('fs', __filename)).toBe('node:fs');
    expect(resolveExternalSpecifier('node:fs', __filename)).toBe('node:fs');
  });

  it('should link nested modules that statically import builtins', async () => {
    const testPath = '/virtual/tests/runtime.test.ts';
    const distPath = '/virtual/dist/entry.mjs';
    const chunkPath = '/virtual/dist/chunk.mjs';

    const mod = await loadModule({
      codeContent: [
        "import chunk, { separator } from './chunk.mjs';",
        'export default {',
        '  hasReadFile: chunk,',
        '  separator,',
        '};',
      ].join('\n'),
      distPath,
      testPath,
      rstestContext: {},
      assetFiles: {
        [chunkPath]: [
          "import fs from 'node:fs';",
          "import path from 'node:path';",
          'export const separator = path.sep;',
          "export default typeof fs.readFile === 'function';",
        ].join('\n'),
      },
      interopDefault: false,
    });

    expect(mod.default).toEqual({
      hasReadFile: true,
      separator: sep,
    });
  });

  it('should append sourceURL for esm vm execution', () => {
    expect(appendSourceURL("throw new Error('x')", '/virtual/dist/entry.mjs'))
      .toMatchInlineSnapshot(`
      "throw new Error('x')
      //# sourceURL=/virtual/dist/entry.mjs"
    `);
  });

  it('should not duplicate an existing sourceURL comment', () => {
    const code = [
      "throw new Error('x')",
      '//# sourceURL=/virtual/dist/original.mjs',
    ].join('\n');

    expect(appendSourceURL(code, '/virtual/dist/entry.mjs')).toBe(code);
  });

  // Regression: native ESM modules with only named exports (no `export default`)
  // must not grow a phantom `default` key after being wrapped by asModule.
  // Refs: rslib ecosystem-ci failures on rstest PR #1171 — snapshots of
  // `import * as m from '<esm-named-only>'` gained a self-referential
  // `default: namespace` key because the asModule wrap synthesized one via
  // `something['default'] ?? something`.
  it('should not synthesize a phantom default when the source has only named exports', async () => {
    const namespace = { foo: 'foo-val', bar: 'bar-val' };
    const sm = await asModule(namespace, '/fake/id/named-only');

    expect(Object.keys(sm.namespace).sort()).toEqual(['bar', 'foo']);
    expect('default' in sm.namespace).toBe(false);
  });

  it('should expose the real default export when the source has both default and named exports', async () => {
    const defaultVal = { marker: 'real-default' };
    const namespace = { default: defaultVal, foo: 'foo-val' };
    const sm = await asModule(namespace, '/fake/id/default-and-named');

    expect(Object.keys(sm.namespace).sort()).toEqual(['default', 'foo']);
    const namespaceExports = sm.namespace as Record<string, unknown>;
    expect(namespaceExports.default).toBe(defaultVal);
    expect(namespaceExports.foo).toBe('foo-val');
  });

  it('should reuse the cached SyntheticModule for the same resolved id', async () => {
    const sm1 = await asModule({ foo: 'a' }, '/cache/shared');
    const sm2 = await asModule({ bar: 'b' }, '/cache/shared');

    expect(sm2).toBe(sm1);
  });

  it('should not reuse ESM module instances across VM contexts', async () => {
    const loadOptions = {
      codeContent: 'export default globalThis;',
      distPath: '/virtual/dist/shared.mjs',
      testPath: '/virtual/tests/shared.test.ts',
      rstestContext: {},
      assetFiles: {},
      interopDefault: false,
    };
    const firstContext = vm.createContext({});
    const secondContext = vm.createContext({});

    const first = await loadModule({ ...loadOptions, vmContext: firstContext });
    const second = await loadModule({
      ...loadOptions,
      vmContext: secondContext,
    });

    expect(first.default).not.toBe(second.default);
    expect(first.default).toBe(vm.runInContext('globalThis', firstContext));
    expect(second.default).toBe(vm.runInContext('globalThis', secondContext));
  });

  it('drops evaluated VM modules on a full cache clear', async () => {
    const options = {
      codeContent: 'export default {};',
      distPath: '/virtual/dist/entry.mjs',
      testPath: '/virtual/tests/entry.test.ts',
      rstestContext: {},
      assetFiles: {},
      interopDefault: false,
      vmContext: vm.createContext(),
    };
    const first = await loadModule(options);
    expect(await loadModule(options)).toBe(first);

    clearModuleCache();

    expect(await loadModule(options)).not.toBe(first);
  });

  it('should evaluate external modules in the provided VM context', async () => {
    const vmContext = vm.createContext({});
    const externalPath = fixturePath('vm-external/index.mjs');
    const mod = await loadModule({
      codeContent: [
        `import { inspectRealm } from ${JSON.stringify(externalPath)};`,
        'export default inspectRealm({ from: "vm" });',
      ].join('\n'),
      distPath: '/virtual/dist/external-entry.mjs',
      testPath: __filename,
      rstestContext: {},
      assetFiles: {},
      interopDefault: true,
      vmContext,
    });

    expect(mod.default).toEqual({
      commonJs: true,
      esm: true,
      filename: 'index.mjs',
      importedJson: 'fixture-json',
      requiredJson: 'fixture-json',
    });
  });

  it('should bind external timers imports to the VM global', async () => {
    const vmTimeout = () => {};
    const vmContext = vm.createContext({ setTimeout: vmTimeout });
    const externalPath = fixturePath('vm-external/timers.mjs');
    const mod = await loadModule({
      codeContent: [
        `import { inspectTimers } from ${JSON.stringify(externalPath)};`,
        'export default inspectTimers();',
      ].join('\n'),
      distPath: '/virtual/dist/external-timers.mjs',
      testPath: __filename,
      rstestContext: {},
      assetFiles: {},
      interopDefault: true,
      vmContext,
    });

    expect(mod.default).toEqual({ defaultExport: true, namedExport: true });
  });

  it('should cancel pending promise timers when disposing a VM executor', async () => {
    const vmContext = vm.createContext({
      clearImmediate,
      clearTimeout,
      setImmediate,
      setTimeout,
    });
    const executor = getVmExternalModules(vmContext);
    const timers = executor.require('node:timers/promises', __filename) as {
      setTimeout: (delay: number, value: string) => Promise<string>;
    };
    let resolved = false;
    const pending = timers.setTimeout(100, 'done').then(() => {
      resolved = true;
    });

    executor.dispose();

    await expect(pending).rejects.toMatchObject({
      code: 'ABORT_ERR',
      name: 'AbortError',
    });
    await expect(pending).rejects.not.toHaveProperty('cause');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(resolved).toBe(false);
  });

  it('should handle discarded promise timer rejections during VM disposal', async () => {
    const vmContext = vm.createContext({
      clearImmediate,
      clearTimeout,
      setImmediate,
      setTimeout,
    });
    const executor = getVmExternalModules(vmContext);
    const timers = executor.require('node:timers/promises', __filename) as {
      setTimeout: (delay: number) => Promise<void>;
    };
    let unhandled: unknown;
    const onUnhandledRejection = (reason: unknown) => {
      unhandled = reason;
    };
    process.once('unhandledRejection', onUnhandledRejection);

    timers.setTimeout(100);
    executor.dispose();
    await new Promise<void>((resolve) => setImmediate(resolve));
    process.off('unhandledRejection', onUnhandledRejection);

    expect(unhandled).toBeUndefined();
  });

  it.each(['before', 'after'] as const)(
    'preserves promise timer abort causes %s scheduling',
    async (timing) => {
      const executor = getVmExternalModules(vm.createContext({}));
      const timers = executor.require(
        'node:timers/promises',
        __filename,
      ) as typeof import('node:timers/promises');
      const controller = new AbortController();
      const reason = { source: 'caller' };
      if (timing === 'before') controller.abort(reason);
      const pending = timers.setTimeout(1000, undefined, {
        signal: controller.signal,
      });
      controller.abort(reason);
      try {
        await expect(pending).rejects.toSatisfy((error) => {
          expect(error.cause).toBe(reason);
          expect(Object.getOwnPropertyDescriptor(error, 'cause')).toMatchObject(
            { enumerable: false },
          );
          return true;
        });
      } finally {
        executor.dispose();
      }
    },
  );

  it('should bridge promises returned by builtin modules into the VM realm', async () => {
    const vmContext = vm.createContext({});
    const executor = getVmExternalModules(vmContext);
    const vmPromise = vm.runInContext(
      'Promise',
      vmContext,
    ) as PromiseConstructor;
    const fsPromises = executor.require('node:fs/promises', __filename) as {
      access: (path: string) => Promise<void>;
    };

    const promise = fsPromises.access(__filename);

    expect(promise).toBeInstanceOf(vmPromise);
    await promise;
    executor.dispose();
  });

  it('should preserve the VM Error realm for rejected builtin promises', async () => {
    const vmContext = vm.createContext({});
    const executor = getVmExternalModules(vmContext);
    const fsPromises = executor.require('node:fs/promises', __filename) as {
      readFile: (path: string) => Promise<unknown>;
    };

    const missingPath = `${__filename}.missing-vm-error`;
    let error: unknown;
    try {
      await fsPromises.readFile(missingPath);
    } catch (caught) {
      error = caught;
    }

    const isVmError = vm.runInContext(
      '(value) => value instanceof Error',
      vmContext,
    ) as (value: unknown) => boolean;
    expect(isVmError(error)).toBe(true);
    expect(error).toMatchObject({ code: 'ENOENT' });
    executor.dispose();
  });

  it('should preserve builtin promise rejection error subclasses', async () => {
    const vmContext = vm.createContext({});
    const executor = getVmExternalModules(vmContext);
    const fsPromises = executor.require('node:fs/promises', __filename) as {
      readFile: (path: string) => Promise<unknown>;
    };

    let error: unknown;
    try {
      await fsPromises.readFile(undefined as unknown as string);
    } catch (caught) {
      error = caught;
    }

    const inspect = vm.runInContext(
      '(value) => ({ error: value instanceof Error, type: value instanceof TypeError, name: value.name })',
      vmContext,
    ) as (value: unknown) => {
      error: boolean;
      type: boolean;
      name: string;
    };
    expect(inspect(error)).toEqual({
      error: true,
      type: true,
      name: 'TypeError',
    });
    executor.dispose();
  });

  it('should keep module and process builtin proxies separate', () => {
    const vmContext = vm.createContext({ process });
    const executor = getVmExternalModules(vmContext);
    const moduleBuiltin = executor.require('node:module', __filename) as {
      createRequire: unknown;
    };
    const processBuiltin = executor.require('node:process', __filename);

    expect(moduleBuiltin.createRequire).toBeTypeOf('function');
    expect(processBuiltin).toBe(process);
    expect(executor.require('node:module', __filename)).toBe(moduleBuiltin);
    expect(executor.require('node:process', __filename)).toBe(processBuiltin);
  });

  it('should route Module.createRequire through the VM loader', async () => {
    const vmContext = vm.createContext({});
    const externalPath = fixturePath('vm-external/helper.cjs');
    const module = await loadModule({
      codeContent: [
        "import { Module } from 'node:module';",
        `const require = Module.createRequire(${JSON.stringify(pathToFileURL(externalPath).href)});`,
        'export default require("./helper.cjs")({});',
      ].join('\n'),
      distPath: '/virtual/dist/module-create-require.mjs',
      testPath: __filename,
      rstestContext: {},
      assetFiles: {},
      interopDefault: false,
      vmContext,
    });

    expect(module.default).toBe(true);
  });

  it.for(['register', 'registerHooks'] as const)(
    'rejects Node module hook registration through %s in the VM',
    async (name) => {
      const nativeModule = createRequire(__filename)(
        'node:module',
      ) as typeof import('node:module');
      const context = vm.createContext({});
      const executor = getVmExternalModules(context);
      const nativeHook = Reflect.get(nativeModule, name);
      const spy =
        typeof nativeHook === 'function'
          ? rs.spyOn(nativeModule, name).mockImplementation(() => {
              throw new Error('Native loader hook must not be called');
            })
          : undefined;
      nativeModule.syncBuiltinESMExports();

      try {
        const commonjs = executor.require(
          'module',
          __filename,
        ) as typeof nativeModule;
        const namespace = (await executor.import(
          'node:module',
          false,
          false,
        )) as Record<string, unknown>;
        commonjs.syncBuiltinESMExports();
        const entryPoints = [
          commonjs,
          commonjs.Module,
          executor.require('node:module', __filename),
          namespace,
          namespace.default,
          namespace.Module,
          { [name]: Object.getOwnPropertyDescriptor(commonjs, name)?.value },
        ];
        const VmError = vm.runInContext('Error', context) as ErrorConstructor;

        for (const entryPoint of entryPoints) {
          const hook = Reflect.get(entryPoint as object, name);
          if (typeof nativeHook !== 'function') {
            expect(hook).toBeUndefined();
            continue;
          }
          let error: unknown;
          try {
            Reflect.apply(hook, undefined, []);
          } catch (caught) {
            error = caught;
          }
          expect(error).toBeInstanceOf(VmError);
          expect(error).toMatchObject({
            message: expect.stringContaining(
              `module.${name}() is not supported in Rstest VM pools`,
            ),
          });
          expect(error).toMatchObject({
            message: expect.stringContaining('forks or threads'),
          });
        }
        expect(spy?.mock.calls.length ?? 0).toBe(0);
      } finally {
        spy?.mockRestore();
        nativeModule.syncBuiltinESMExports();
        executor.dispose();
      }
    },
  );

  it('keeps CommonJS compilation errors in the VM realm', () => {
    const directory = mkdtempSync(join(tmpdir(), 'rstest-vm-compile-error-'));
    const invalid = join(directory, 'invalid.cjs');
    try {
      writeFileSync(invalid, 'module.exports = ;');
      const context = vm.createContext({});
      const load = getVmExternalModules(context).createRequire(__filename);
      expect(() => load(invalid)).toThrow(
        vm.runInContext('SyntaxError', context),
      );
      expect(load.cache[invalid]).toBeUndefined();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('should create missing require resolution errors in the VM realm', () => {
    const vmContext = vm.createContext({});
    const executor = getVmExternalModules(vmContext);
    const require = executor.createRequire(__filename);
    const missingSpecifier = './missing-vm-module';

    let error: unknown;
    try {
      require.resolve(missingSpecifier);
    } catch (caught) {
      error = caught;
    }

    const isVmError = vm.runInContext(
      '(value) => value instanceof Error',
      vmContext,
    ) as (value: unknown) => boolean;
    expect(isVmError(error)).toBe(true);
    expect(error).toMatchObject({ code: 'MODULE_NOT_FOUND' });
  });

  it('should expose __esModule as an own require(esm) export', () => {
    if (!('hasAsyncGraph' in vm.SourceTextModule.prototype)) {
      return;
    }

    const vmContext = vm.createContext({});
    const executor = getVmExternalModules(vmContext);
    const directory = mkdtempSync(join(tmpdir(), 'rstest-require-esm-'));
    const externalPath = join(directory, 'default-and-named.mjs');
    writeFileSync(
      externalPath,
      'export let named = 1; export { named as default }; export const increment = () => named++;',
    );

    try {
      const namespace = executor.require(externalPath, __filename) as Record<
        string,
        unknown
      >;

      expect(
        Object.prototype.hasOwnProperty.call(namespace, '__esModule'),
      ).toBe(true);
      expect(Object.keys(namespace)).toContain('__esModule');
      expect(namespace.__esModule).toBe(true);
      expect(Object.isExtensible(namespace)).toBe(false);
      expect(Object.getPrototypeOf(namespace)).toBe(null);
      for (const name of ['default', 'named', '__esModule']) {
        expect(Object.getOwnPropertyDescriptor(namespace, name)).toEqual({
          value: name === '__esModule' ? true : 1,
          writable: true,
          enumerable: true,
          configurable: false,
        });
        expect(Reflect.set(namespace, name, 'replacement')).toBe(false);
      }
      (namespace.increment as () => void)();
      expect(namespace.default).toBe(2);
      expect(Object.getOwnPropertyDescriptor(namespace, 'named')?.value).toBe(
        2,
      );
      expect(executor.require(externalPath, __filename)).toBe(namespace);
    } finally {
      executor.dispose();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('keeps an explicitly exported __esModule unchanged', () => {
    if (!('hasAsyncGraph' in vm.SourceTextModule.prototype)) return;
    const directory = mkdtempSync(join(tmpdir(), 'rstest-require-marker-'));
    const externalPath = join(directory, 'marker.mjs');
    writeFileSync(
      externalPath,
      'export default 1; export const __esModule = false;',
    );
    const executor = getVmExternalModules(vm.createContext({}));
    try {
      const namespace = executor.require(externalPath, __filename);
      expect(namespace).toMatchObject({ default: 1, __esModule: false });
      expect(Object.getOwnPropertyDescriptor(namespace, '__esModule')).toEqual({
        value: false,
        writable: true,
        enumerable: true,
        configurable: false,
      });
    } finally {
      executor.dispose();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each(['missing-rstest-vm-dependency', '@rstest/missing-vm-dependency'])(
    'creates dynamic import resolution errors in the VM: %s',
    async (specifier) => {
      const context = vm.createContext({});
      const executor = getVmExternalModules(context);
      const isVmError = vm.runInContext(
        '(error) => error instanceof Error',
        context,
      );
      await expect(
        executor.importModuleDynamically(
          specifier,
          pathToFileURL(__filename).href,
        ),
      ).rejects.toSatisfy((error) => {
        expect(error).toMatchObject({
          message: expect.stringContaining(specifier),
        });
        expect(error).toHaveProperty('code');
        return isVmError(error);
      });
    },
  );

  it('should bridge synchronous builtin object results into the VM realm', () => {
    const vmContext = vm.createContext({});
    const executor = getVmExternalModules(vmContext);
    const os = executor.require('node:os', __filename) as {
      cpus: () => Array<{ model: string }>;
    };
    const cpus = os.cpus();
    const inspect = vm.runInContext(
      '(value) => ({ array: value instanceof Array, object: value[0] instanceof Object })',
      vmContext,
    ) as (value: unknown) => { array: boolean; object: boolean };

    expect(inspect(cpus)).toEqual({ array: true, object: true });
  });

  it('should bridge promises returned by builtin ESM imports into the VM realm', async () => {
    const vmContext = vm.createContext({});
    const mod = await loadModule({
      codeContent: [
        "import { access } from 'node:fs/promises';",
        `export default access(${JSON.stringify(__filename)}) instanceof Promise;`,
      ].join('\n'),
      distPath: '/virtual/dist/builtin-promise.mjs',
      testPath: __filename,
      rstestContext: {},
      assetFiles: {},
      interopDefault: false,
      vmContext,
    });

    expect(mod.default).toBe(true);
  });

  it('should preserve builtin promise bridges after syncing ESM exports', async () => {
    const vmContext = vm.createContext({});
    const mod = await loadModule({
      codeContent: [
        "import { access } from 'node:fs/promises';",
        "import timers from 'node:timers';",
        "import promiseTimers from 'node:timers/promises';",
        "import { syncBuiltinESMExports } from 'node:module';",
        'const originalTimers = timers;',
        'const originalPromiseTimers = promiseTimers;',
        'syncBuiltinESMExports();',
        `export default { promise: access(${JSON.stringify(__filename)}) instanceof Promise, timers: timers === originalTimers, promiseTimers: promiseTimers === originalPromiseTimers };`,
      ].join('\n'),
      distPath: '/virtual/dist/builtin-promise-after-sync.mjs',
      testPath: __filename,
      rstestContext: {},
      assetFiles: {},
      interopDefault: false,
      vmContext,
    });

    expect(mod.default).toEqual({
      promise: true,
      timers: true,
      promiseTimers: true,
    });
  });

  it('should preserve mutable builtin backing objects across ESM sync', async () => {
    const vmContext = vm.createContext({});
    const mod = await loadModule({
      codeContent: [
        "import fs, { readFile } from 'node:fs';",
        "import { syncBuiltinESMExports } from 'node:module';",
        'const original = fs.readFile;',
        'const replacement = () => undefined;',
        'fs.readFile = replacement;',
        'syncBuiltinESMExports();',
        'const result = { defaultExport: fs.readFile === replacement, namedExport: readFile === replacement };',
        'fs.readFile = original;',
        'export default result;',
      ].join('\n'),
      distPath: '/virtual/dist/builtin-sync-mutable.mjs',
      testPath: __filename,
      rstestContext: {},
      assetFiles: {},
      interopDefault: false,
      vmContext,
    });

    expect(mod.default).toEqual({ defaultExport: true, namedExport: true });
  });

  it('shares native fs mutations across VM contexts', () => {
    const executor = getVmExternalModules(vm.createContext({}));
    const other = getVmExternalModules(vm.createContext({}));
    const fs = executor.require('node:fs', __filename) as typeof nativeFs;
    const promises = executor.require(
      'node:fs/promises',
      __filename,
    ) as typeof nativeFsPromises;
    const readFileDescriptor = Object.getOwnPropertyDescriptor(
      nativeFs,
      'readFileSync',
    )!;
    const closeDescriptor = Object.getOwnPropertyDescriptor(
      nativeFs,
      'closeSync',
    )!;
    const promiseDescriptor = Object.getOwnPropertyDescriptor(
      nativeFsPromises,
      'readFile',
    )!;
    const marker = Symbol('shared fs property');
    try {
      expect(executor.require('fs', __filename)).toBe(fs);
      expect(fs.promises).toBe(promises);
      expect(executor.require('fs/promises', __filename)).toBe(promises);
      Reflect.set(fs, 'readFileSync', vm.runInNewContext('() => "mocked"'));
      const close = vm.runInNewContext('() => undefined');
      Object.defineProperty(fs, 'closeSync', {
        configurable: true,
        value: close,
      });
      Reflect.deleteProperty(promises, 'readFile');
      Reflect.set(fs, marker, true);
      expect(fs.readFileSync(__filename, 'utf8')).toBe('mocked');
      expect(fs.closeSync(-1)).toBeUndefined();
      expect(promises.readFile).toBeUndefined();
      expect(Reflect.get(fs, marker)).toBe(true);
      expect(nativeFs.readFileSync(__filename, 'utf8')).toBe('mocked');
      expect(nativeFs.closeSync).toBe(close);
      expect(nativeFsPromises.readFile).toBeUndefined();
      expect(Reflect.get(nativeFs, marker)).toBe(true);
      const otherFs = other.require('fs', __filename) as typeof nativeFs;
      expect(otherFs.readFileSync(__filename, 'utf8')).toBe('mocked');
      expect(otherFs.promises.readFile).toBeUndefined();
      expect(Reflect.get(otherFs, marker)).toBe(true);
    } finally {
      Object.defineProperty(nativeFs, 'readFileSync', readFileDescriptor);
      Object.defineProperty(nativeFs, 'closeSync', closeDescriptor);
      Object.defineProperty(nativeFsPromises, 'readFile', promiseDescriptor);
      Reflect.deleteProperty(nativeFs, marker);
      executor.dispose();
      other.dispose();
    }
  });

  it('syncs native fs ESM exports after VM mutations', async () => {
    const context = vm.createContext({});
    const executor = getVmExternalModules(context);
    const fsDescriptor = Object.getOwnPropertyDescriptor(nativeFs, 'readFile')!;
    const promiseDescriptor = Object.getOwnPropertyDescriptor(
      nativeFsPromises,
      'readFile',
    )!;
    const nativeModule = createRequire(__filename)(
      'node:module',
    ) as typeof import('node:module');
    try {
      const fs = (await executor.import('node:fs', false, false)) as {
        default: Record<string, unknown>;
        readFile: unknown;
      };
      const promises = (await executor.import(
        'node:fs/promises',
        false,
        false,
      )) as { default: Record<string, unknown>; readFile: unknown };
      const module = executor.require(
        'node:module',
        __filename,
      ) as typeof nativeModule;
      const replacement = vm.runInContext('() => undefined', context);
      fs.default.readFile = replacement;
      promises.default.readFile = replacement;
      module.syncBuiltinESMExports();
      expect(fs.readFile).toBe(replacement);
      expect(promises.readFile).toBe(replacement);
      expect(nativeFs.readFile).toBe(replacement);
      expect(nativeFsPromises.readFile).toBe(replacement);
    } finally {
      Object.defineProperty(nativeFs, 'readFile', fsDescriptor);
      Object.defineProperty(nativeFsPromises, 'readFile', promiseDescriptor);
      nativeModule.syncBuiltinESMExports();
      executor.dispose();
    }
  });

  it.for(['fs', 'fs/promises'])(
    'preserves native synchronized %s bindings before the first VM ESM import',
    async (specifier) => {
      const context = vm.createContext({});
      const executor = getVmExternalModules(context);
      // Builtin names are resolved dynamically by the VM loader.
      const fileSystem = executor.require(specifier, __filename) as Record<
        string,
        unknown
      >;
      const module = executor.require(
        'node:module',
        __filename,
      ) as typeof import('node:module');
      const nativeFileSystem: Record<string, unknown> =
        createRequire(__filename)(specifier);
      const originalDescriptor = Object.getOwnPropertyDescriptor(
        nativeFileSystem,
        'readFile',
      )!;
      const nativeNamespace = await import(`node:${specifier}`);
      const synchronized = vm.runInContext('() => "synchronized"', context);
      const unsynchronized = vm.runInContext('() => "unsynchronized"', context);
      try {
        Object.defineProperty(fileSystem, 'readFile', {
          configurable: true,
          enumerable: false,
          value: synchronized,
          writable: true,
        });
        Object.defineProperty(fileSystem, 'fileOnly', {
          configurable: true,
          get() {
            throw new Error('New properties must not become ESM exports');
          },
        });
        module.syncBuiltinESMExports();
        fileSystem.readFile = unsynchronized;

        const namespace = (await executor.import(
          `node:${specifier}`,
          false,
          false,
        )) as Record<string, unknown>;
        expect(namespace.default).toBe(fileSystem);
        expect(nativeNamespace.readFile).toBe(synchronized);
        expect(namespace.readFile).toBe(synchronized);
        expect(fileSystem.readFile).toBe(unsynchronized);
        expect(Object.hasOwn(namespace, 'fileOnly')).toBe(false);
        module.syncBuiltinESMExports();
        expect(namespace.readFile).toBe(unsynchronized);
        Reflect.deleteProperty(fileSystem, 'readFile');
        module.syncBuiltinESMExports();
        expect(namespace.readFile).toBeUndefined();
        expect(Object.hasOwn(namespace, 'readFile')).toBe(true);
        expect(nativeFileSystem.readFile).toBeUndefined();
      } finally {
        Object.defineProperty(nativeFileSystem, 'readFile', originalDescriptor);
        Reflect.deleteProperty(nativeFileSystem, 'fileOnly');
        executor.dispose();
      }
    },
  );

  it.for([false, true])(
    'shares native promises aliases (promises loaded first: %s)',
    async (preloadPromises) => {
      const context = vm.createContext({});
      const executor = getVmExternalModules(context);
      const nativeReadFile = nativeFsPromises.readFile;
      try {
        if (preloadPromises) {
          executor.require('fs/promises', __filename);
        }
        // The VM loader returns a dynamically resolved builtin namespace.
        const namespace = (await executor.import('node:fs', false, false)) as {
          default: typeof nativeFs;
          promises: typeof nativeFsPromises;
        };
        const replacement = vm.runInContext('() => "mocked"', context);
        namespace.promises.readFile = replacement;
        expect(nativeFsPromises.readFile).toBe(replacement);
        expect(namespace.promises).toBe(namespace.default.promises);
        expect(namespace.default.promises.readFile).toBe(replacement);
        expect(executor.require('fs/promises', __filename)).toBe(
          namespace.promises,
        );
        expect(executor.require('node:fs/promises', __filename)).toBe(
          namespace.promises,
        );
        const promises = (await executor.import(
          'node:fs/promises',
          false,
          false,
        )) as { default: typeof nativeFsPromises };
        expect(promises.default).toBe(namespace.promises);
        const other = getVmExternalModules(vm.createContext({}));
        try {
          const otherPromises = other.require(
            'fs/promises',
            __filename,
          ) as typeof nativeFsPromises;
          expect(otherPromises.readFile).not.toBe(nativeReadFile);
          expect(await otherPromises.readFile('unused')).toBe('mocked');
        } finally {
          other.dispose();
        }
      } finally {
        nativeFsPromises.readFile = nativeReadFile;
        executor.dispose();
      }
    },
  );

  it.for([
    ['ReadStream', 'createReadStream'],
    ['WriteStream', 'createWriteStream'],
  ] as const)(
    'uses the replaced native %s constructor in %s',
    async ([constructorName, factoryName]) => {
      const context = vm.createContext({});
      const executor = getVmExternalModules(context);
      const nativeConstructor = nativeFs[constructorName];
      try {
        // The VM loader returns a dynamically resolved builtin namespace.
        const namespace = (await executor.import('node:fs', false, false)) as {
          default: typeof nativeFs;
          createReadStream: typeof nativeFs.createReadStream;
          createWriteStream: typeof nativeFs.createWriteStream;
        };
        const replacement = vm.runInContext(
          '(class Replacement { constructor(path, options) { this.path = path; this.options = options; } })',
          context,
        );
        Reflect.set(namespace.default, constructorName, replacement);
        const options = { fd: -1 };
        const factory = namespace.default[factoryName];
        expect(namespace[factoryName]).toBe(factory);
        const stream = factory('unused-path', options);
        expect(stream).toBeInstanceOf(replacement);
        expect(Reflect.get(stream, 'path')).toBe('unused-path');
        expect(Reflect.get(stream, 'options')).toBe(options);
        expect(
          Reflect.construct(namespace[factoryName], ['unused-path', options]),
        ).toBeInstanceOf(replacement);
        expect(nativeFs[constructorName]).toBe(replacement);
        Reflect.set(namespace.default, constructorName, nativeConstructor);
        expect(() => factory('unused-path', options)).toThrow();
      } finally {
        Reflect.set(nativeFs, constructorName, nativeConstructor);
        executor.dispose();
      }
    },
  );

  it('preserves native stream IO through VM builtin wrappers', async () => {
    const executor = getVmExternalModules(vm.createContext({}));
    const directory = mkdtempSync(join(tmpdir(), 'rstest-vm-streams-'));
    const output = join(directory, 'output.txt');
    try {
      // The VM loader returns a dynamically resolved builtin namespace.
      const namespace = (await executor.import('node:fs', false, false)) as {
        default: typeof nativeFs;
        createReadStream: typeof nativeFs.createReadStream;
      };
      const writer = namespace.default.createWriteStream(output);
      const closed = new Promise<void>((resolve, reject) => {
        writer.once('close', resolve);
        writer.once('error', reject);
      });
      writer.end('native stream contents');
      await closed;
      let contents = '';
      for await (const chunk of namespace.createReadStream(output, {
        encoding: 'utf8',
      })) {
        contents += chunk;
      }
      expect(contents).toBe('native stream contents');
    } finally {
      executor.dispose();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('should preserve invariant-constrained builtin properties', () => {
    const vmContext = vm.createContext({});
    const executor = getVmExternalModules(vmContext);
    const fs = executor.require('node:fs', __filename) as {
      constants: object;
    };

    expect(fs.constants).toBe(fs.constants);
    executor.dispose();
  });

  it('should distinguish timer values from options', async () => {
    const vmContext = vm.createContext({
      clearImmediate,
      clearTimeout,
      setImmediate,
      setTimeout,
    });
    const executor = getVmExternalModules(vmContext);
    const timers = executor.require('node:timers/promises', __filename) as {
      setImmediate: (value: object) => Promise<object>;
      setTimeout: (delay: number, value: object) => Promise<object>;
    };
    const timeoutValue = { signal: 'value' };
    const immediateValue = { ref: 'value' };

    await expect(timers.setTimeout(0, timeoutValue)).resolves.toBe(
      timeoutValue,
    );
    await expect(timers.setImmediate(immediateValue)).resolves.toBe(
      immediateValue,
    );

    executor.dispose();
  });

  it('should expose Node CommonJS module relationships inside the VM', async () => {
    const vmContext = vm.createContext({});
    const externalPath = fixturePath('vm-external/module-semantics/parent.cjs');
    const mod = await loadModule({
      codeContent: [
        `import semantics from ${JSON.stringify(externalPath)};`,
        'export default semantics;',
      ].join('\n'),
      distPath: '/virtual/dist/commonjs-semantics.mjs',
      testPath: __filename,
      rstestContext: {},
      assetFiles: {},
      interopDefault: true,
      vmContext,
    });

    expect(mod.default).toEqual({
      cachedBeforeDelete: true,
      first: {
        cacheDescriptorMatches: true,
        cachedDuringExecution: true,
        hasLookupPaths: true,
        hasParent: true,
        parentHasChild: true,
      },
      injected: { fromCache: true },
      originalJson: 'fixture-json',
      replaced: { replaced: true },
      replacedJson: 'replaced-json',
      reloadedAfterDelete: true,
      second: {
        cacheDescriptorMatches: true,
        cachedDuringExecution: true,
        hasLookupPaths: true,
        hasParent: true,
        parentHasChild: true,
      },
      moduleConstructor: {
        hasLoad: true,
        hasResolveFilename: true,
        isModule: true,
        sameConstructor: true,
      },
    });
  });

  it.each(['path', 'url', 'url-string', 'directory'])(
    'matches native createRequire parent relationships for %s origins',
    (kind) => {
      const directory = realpathSync(
        mkdtempSync(join(tmpdir(), 'rstest-require-parent-')),
      );
      const entryPath = join(directory, 'entry.mjs');
      const childPath = join(directory, 'child.cjs');
      const siblingPath = join(directory, 'sibling.cjs');
      const anotherPath = join(directory, 'another.cjs');
      const jsonPath = join(directory, 'data.json');
      writeFileSync(childPath, 'module.exports = module;');
      writeFileSync(siblingPath, 'module.exports = module;');
      writeFileSync(anotherPath, 'module.exports = module;');
      writeFileSync(jsonPath, '{}');
      const origin =
        kind === 'url'
          ? pathToFileURL(entryPath)
          : kind === 'url-string'
            ? pathToFileURL(entryPath).href
            : kind === 'directory'
              ? `${directory}/`
              : entryPath;
      const executor = getVmExternalModules(vm.createContext({}));
      const nativeRequire = createRequire(origin);
      const inspect = (
        load: NodeJS.Require,
        anotherRequire: NodeJS.Require,
      ) => {
        const child = load('./child.cjs') as Module;
        const parent = child.parent;
        expect(parent).not.toBeNull();
        expect(load('./child.cjs')).toBe(child);
        expect(parent?.require('./child.cjs')).toBe(child);
        const sibling = parent?.require('./sibling.cjs') as Module;
        expect(sibling.parent).toBe(parent);
        expect(parent?.children).toEqual([child, sibling]);
        load('./data.json');
        const jsonModule = load.cache[load.resolve('./data.json')]!;
        expect(jsonModule.require('./child.cjs')).toBe(child);
        expect(jsonModule.children).toEqual([child]);
        expect(child.parent).toBe(parent);
        expect(anotherRequire('./child.cjs')).toBe(child);
        const another = anotherRequire('./another.cjs') as Module;
        expect(another.parent).not.toBe(parent);
        expect(another.parent?.children).toEqual([child, another]);
        expect(child.parent).toBe(parent);
        return {
          filename: parent?.filename,
          id: parent?.id,
          path: parent?.path,
          loaded: parent?.loaded,
          cachedParent: Object.hasOwn(load.cache, parent!.filename),
        };
      };
      try {
        expect(
          inspect(
            executor.createRequire(origin),
            executor.createRequire(origin),
          ),
        ).toEqual(inspect(nativeRequire, createRequire(origin)));
      } finally {
        executor.dispose();
        delete nativeRequire.cache[childPath];
        delete nativeRequire.cache[siblingPath];
        delete nativeRequire.cache[anotherPath];
        delete nativeRequire.cache[jsonPath];
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it.for([
    "throw new Error('failed')",
    "module.loaded = true; throw new Error('failed')",
    'const =',
  ])('removes failed CommonJS children for %s', (source) => {
    const directory = mkdtempSync(join(tmpdir(), 'rstest-failed-child-'));
    const parentPath = join(directory, 'parent.cjs');
    const childPath = join(directory, 'child.cjs');
    writeFileSync(
      parentPath,
      `module.exports = () => {
      const childPath = require.resolve('./child.cjs');
      let result;
      try { result = require(childPath); } catch { result = 'failed'; }
      return { result, cached: Boolean(require.cache[childPath]), children: module.children.length };
    };`,
    );
    writeFileSync(childPath, source);
    const executor = getVmExternalModules(vm.createContext({}));
    try {
      const run = executor.require(parentPath, __filename) as () => {
        result: string;
        cached: boolean;
        children: number;
      };
      expect(run()).toEqual({ result: 'failed', cached: false, children: 0 });
      writeFileSync(childPath, "module.exports = 'recovered';");
      expect(run()).toEqual({ result: 'recovered', cached: true, children: 1 });
    } finally {
      executor.dispose();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('should reject ESM imports of native addons', async () => {
    const vmContext = vm.createContext({});
    const executor = getVmExternalModules(vmContext);
    const addonPath = fixturePath(
      'vm-external/module-semantics/native-addon.node',
    );

    await expect(executor.import(addonPath, true, false)).rejects.toMatchObject(
      {
        code: 'ERR_UNKNOWN_FILE_EXTENSION',
      },
    );
  });

  it('rejects native addons in require(esm) graphs without blocking direct CommonJS loads', () => {
    const directory = mkdtempSync(join(tmpdir(), 'rstest-vm-addon-'));
    const entry = join(directory, 'entry.mjs');
    const vmContext = vm.createContext({});
    const addonPath = fixturePath(
      'vm-external/module-semantics/native-addon.node',
    );
    writeFileSync(join(directory, 'native-addon.node'), 'Not a native binary.');
    writeFileSync(entry, "import './native-addon.node';");
    const executor = getVmExternalModules(vmContext);
    try {
      expect(() => executor.require(entry, __filename)).toThrow(
        expect.objectContaining({
          code:
            'hasAsyncGraph' in vm.SourceTextModule.prototype
              ? 'ERR_UNKNOWN_FILE_EXTENSION'
              : 'ERR_REQUIRE_ESM',
        }),
      );
      try {
        executor.require(entry, __filename);
      } catch (error) {
        expect(error).toBeInstanceOf(vm.runInContext('Error', vmContext));
      }
      // The dummy addon is not a binary, so reaching dlopen proves this path
      // still delegates to Node rather than applying the ESM format rejection.
      expect(() => executor.require(addonPath, __filename)).toThrow(
        expect.objectContaining({
          code: 'ERR_DLOPEN_FAILED',
        }),
      );
    } finally {
      executor.dispose();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('should preserve the complete CommonJS value as its default export', async () => {
    const vmContext = vm.createContext({});
    const externalPath = fixturePath(
      'vm-external/module-semantics/plain-default.cjs',
    );
    const mod = await loadModule({
      codeContent: [
        `import value from ${JSON.stringify(externalPath)};`,
        'export default value;',
      ].join('\n'),
      distPath: '/virtual/dist/plain-commonjs-default.mjs',
      testPath: __filename,
      rstestContext: {},
      assetFiles: {},
      interopDefault: true,
      vmContext,
    });

    expect(mod.default).toEqual({ default: 'inner', named: 1 });
  });

  it('should expose named exports from CommonJS reexports', async () => {
    const vmContext = vm.createContext({});
    const externalPath = fixturePath(
      'vm-external/module-semantics/reexport-import.mjs',
    );
    const mod = await loadModule({
      codeContent: [
        `export { default } from ${JSON.stringify(externalPath)};`,
      ].join('\n'),
      distPath: '/virtual/dist/commonjs-reexport.mjs',
      testPath: __filename,
      rstestContext: {},
      assetFiles: {},
      interopDefault: true,
      vmContext,
    });

    expect(mod.default).toBe('reexported');
  });

  it('matches the Node-version-specific CommonJS namespace marker', async () => {
    const vmContext = vm.createContext({});
    const executor = getVmExternalModules(vmContext);
    const externalPath = fixturePath(
      'vm-external/module-semantics/plain-default.cjs',
    );

    const namespace = (await executor.import(
      externalPath,
      true,
      false,
    )) as Record<string, unknown>;

    const nativeNamespace = await import(pathToFileURL(externalPath).href);
    expect('module.exports' in namespace).toBe(
      'module.exports' in nativeNamespace,
    );
  });

  it.each([false, true])(
    'keeps ambiguous imports as ESM (require first: %s)',
    async (requireFirst) => {
      const context = vm.createContext({});
      const executor = getVmExternalModules(context);
      const externalPath = fixturePath(
        'vm-external/module-semantics/ambiguous/dependency.js',
      );
      if (requireFirst && 'hasAsyncGraph' in vm.SourceTextModule.prototype) {
        executor.require(externalPath, __filename);
      }
      const nativeNamespace = await import(pathToFileURL(externalPath).href);
      const namespace = (await executor.import(
        externalPath,
        false,
        false,
      )) as Record<string, unknown>;
      expect(Object.keys(namespace)).toEqual(Object.keys(nativeNamespace));
      expect(namespace).toEqual(nativeNamespace);
      expect(await executor.import(externalPath, false, false)).toBe(namespace);
    },
  );

  it.each([
    ['export default 5%2', 'export default 5%2'],
    ['export default "a%zz+%FF"', 'export default "a%zz+\uFFFD"'],
    ['export default "汉%"', 'export default "汉%"'],
    ['export default "%E4%B8%AD%"', 'export default "中%"'],
  ])(
    'decodes data URL percent sequences: %s',
    async (source, decodedSource) => {
      const executor = getVmExternalModules(vm.createContext({}));
      const url = `data:text/javascript,${source}`;
      // Node 20 rejects literal percent sequences; use the encoded equivalent
      // as the native oracle for the decoded JavaScript on every supported version.
      const nativeUrl = `data:text/javascript,${encodeURIComponent(decodedSource)}`;
      expect(await executor.import(url, false, false)).toEqual(
        await import(nativeUrl),
      );
    },
  );

  it('preserves function arguments passed as data to builtins', () => {
    const context = vm.createContext({});
    const executor = getVmExternalModules(context);
    context.require = executor.createRequire(__filename);
    expect(
      vm.runInContext(`require('node:util').types.isProxy(() => {})`, context),
    ).toBe(false);
  });

  it('bridges node:module arrays across CJS, ESM and builtin sync', async () => {
    const context = vm.createContext({});
    const executor = getVmExternalModules(context);
    context.require = executor.createRequire(__filename);
    context.namespace = await executor.import('node:module', false, false);
    expect(
      vm.runInContext(
        `(() => {
      const mod = require('node:module');
      const beforeSync = namespace.default;
      mod.syncBuiltinESMExports();
      return [
        mod.builtinModules instanceof Array,
        mod.Module.builtinModules instanceof Array,
        mod.builtinModules === namespace.builtinModules,
        namespace.default === beforeSync,
        namespace.default === mod,
        mod.Module.createRequire === mod.createRequire,
        mod.Module === mod,
      ];
    })()`,
        context,
      ),
    ).toEqual([true, true, true, true, true, true, true]);
  });

  it('should reject named imports that the CommonJS lexer cannot detect', async () => {
    const vmContext = vm.createContext({});
    const externalPath = fixturePath(
      'vm-external/module-semantics/invalid-named-import.mjs',
    );
    const executor = getVmExternalModules(vmContext);

    await expect(executor.import(externalPath, true, false)).rejects.toThrow();
  });

  it('should keep CommonJS dynamic imports bound to their VM context', async () => {
    const firstContext = vm.createContext({});
    const externalPath = fixturePath(
      'vm-external/module-semantics/dynamic.cjs',
    );
    const loadOptions = {
      codeContent: [
        `import load from ${JSON.stringify(externalPath)};`,
        'export default load;',
      ].join('\n'),
      distPath: '/virtual/dist/commonjs-dynamic-import.mjs',
      testPath: __filename,
      rstestContext: {},
      assetFiles: {},
      interopDefault: true,
    };
    const first = await loadModule({
      ...loadOptions,
      vmContext: firstContext,
    });

    await expect(first.default()).resolves.toMatchObject({ value: 'esm' });
    disposeVmExternalModules(firstContext);

    const secondContext = vm.createContext({});
    const second = await loadModule({
      ...loadOptions,
      vmContext: secondContext,
    });
    await expect(first.default()).rejects.toThrow('test context was torn down');
    await expect(second.default()).resolves.toMatchObject({ value: 'esm' });
  });

  it('should load JavaScript, JSON, and WebAssembly data URLs', async () => {
    const vmContext = vm.createContext({});
    const mod = await loadModule({
      codeContent: [
        "import { value } from 'data:text/javascript,export%20const%20value%20=%20%22data-js%22';",
        "import data from 'data:application/json,%7B%22value%22%3A1%7D' with { type: 'json' };",
        "import 'data:application/wasm;base64,AGFzbQEAAAA=';",
        'export default { json: data.value, value };',
      ].join('\n'),
      distPath: '/virtual/dist/data-urls.mjs',
      testPath: __filename,
      rstestContext: {},
      assetFiles: {},
      interopDefault: true,
      vmContext,
    });

    expect(mod.default).toEqual({ json: 1, value: 'data-js' });
  });

  it('should preserve WebAssembly imports when loading an external module', async () => {
    const temporaryDirectory = realpathSync(
      mkdtempSync(join(tmpdir(), 'rstest-vm-wasm-')),
    );
    const wasmPath = join(temporaryDirectory, 'value.wasm');
    const context = vm.createContext({});
    const wasm = Buffer.from([
      0, 97, 115, 109, 1, 0, 0, 0, 1, 6, 1, 96, 1, 127, 1, 127, 2, 17, 1, 9, 46,
      47, 101, 110, 118, 46, 109, 106, 115, 3, 97, 100, 100, 0, 0, 3, 2, 1, 0,
      7, 7, 1, 3, 114, 117, 110, 0, 1, 10, 8, 1, 6, 0, 32, 0, 16, 0, 11,
    ]);

    try {
      writeFileSync(wasmPath, wasm);
      writeFileSync(
        join(temporaryDirectory, 'env.mjs'),
        'export const add = (value) => value + 1;\n',
      );
      const mod = await loadModule({
        codeContent: [
          `import { run } from ${JSON.stringify(wasmPath)};`,
          'export default run(2);',
        ].join('\n'),
        distPath: '/virtual/dist/external-wasm.mjs',
        testPath: __filename,
        rstestContext: {},
        assetFiles: {},
        interopDefault: true,
        vmContext: context,
      });

      expect(mod.default).toBe(3);
    } finally {
      disposeVmExternalModules(context);
      rmSync(temporaryDirectory, { force: true, recursive: true });
    }
  });

  it.each([false, true])(
    'reads CJS named exports from their original receiver (interopDefault=%s)',
    async (interopDefault) => {
      const directory = mkdtempSync(join(tmpdir(), 'rstest-vm-cjs-getters-'));
      const externalPath = join(directory, 'getters.cjs');
      const context = vm.createContext({});
      try {
        writeFileSync(
          externalPath,
          `
        const state = new WeakMap([[exports, 42]]);
        exports.value = exports.hidden = exports.throwing = exports.deleted = undefined;
        for (const name of ['value', 'hidden', 'throwing']) {
          Object.defineProperty(exports, name, {
            enumerable: name !== 'hidden',
            get() {
              if (name === 'throwing') throw new Error('getter failure');
              return state.get(this);
            },
          });
        }
        delete exports.deleted;
        Object.setPrototypeOf(exports, { deleted: 'inherited' });
      `,
        );
        const source = `
        const result = [ns.value, ns.hidden, ns.throwing ?? null, ns.deleted ?? null, ns.default.value];
      `;
        const expected = JSON.parse(
          execFileSync(
            process.execPath,
            [
              '--input-type=module',
              '-e',
              `const ns = await import(${JSON.stringify(pathToFileURL(externalPath).href)});\n${source}\nconsole.log(JSON.stringify(result));`,
            ],
            { encoding: 'utf8' },
          ),
        );
        expect(expected).toEqual([42, 42, null, null, 42]);
        const mod = await loadModule({
          codeContent: `import * as ns from ${JSON.stringify(externalPath)};\n${source}\nexport default result;`,
          distPath: join(directory, 'entry.mjs'),
          testPath: __filename,
          rstestContext: {},
          assetFiles: {},
          interopDefault,
          vmContext: context,
        });
        expect(mod.default).toEqual(expected);
      } finally {
        disposeVmExternalModules(context);
        rmSync(directory, { force: true, recursive: true });
      }
    },
  );

  it('should resolve CommonJS reexports with require conditions', async () => {
    const temporaryDirectory = mkdtempSync(
      join(tmpdir(), 'rstest-vm-conditional-reexport-'),
    );
    const packageDirectory = join(
      temporaryDirectory,
      'node_modules',
      'conditional-package',
    );
    const wrapperPath = join(temporaryDirectory, 'wrapper.cjs');
    const context = vm.createContext({});

    try {
      mkdirSync(packageDirectory, { recursive: true });
      writeFileSync(
        join(packageDirectory, 'package.json'),
        JSON.stringify({
          name: 'conditional-package',
          exports: {
            import: './import.mjs',
            require: './require.cjs',
          },
        }),
      );
      writeFileSync(
        join(packageDirectory, 'import.mjs'),
        'export const importOnly = true;\n',
      );
      writeFileSync(
        join(packageDirectory, 'require.cjs'),
        'exports.requireOnly = true;\n',
      );
      writeFileSync(
        wrapperPath,
        "module.exports = require('conditional-package');\n",
      );

      const mod = await loadModule({
        codeContent: `import { requireOnly } from ${JSON.stringify(wrapperPath)}; export default requireOnly;`,
        distPath: '/virtual/dist/conditional-reexport.mjs',
        testPath: __filename,
        rstestContext: {},
        assetFiles: {},
        interopDefault: false,
        vmContext: context,
      });

      expect(mod.default).toBe(true);
    } finally {
      disposeVmExternalModules(context);
      rmSync(temporaryDirectory, { force: true, recursive: true });
    }
  });

  it('should avoid deadlocking cyclic WebAssembly graphs', async () => {
    const temporaryDirectory = realpathSync(
      mkdtempSync(join(tmpdir(), 'rstest-vm-wasm-')),
    );
    const wasmPath = join(temporaryDirectory, 'value.wasm');
    const context = vm.createContext({});
    const wasm = Buffer.from([
      0, 97, 115, 109, 1, 0, 0, 0, 1, 6, 1, 96, 1, 127, 1, 127, 2, 17, 1, 9, 46,
      47, 101, 110, 118, 46, 109, 106, 115, 3, 97, 100, 100, 0, 0, 3, 2, 1, 0,
      7, 7, 1, 3, 114, 117, 110, 0, 1, 10, 8, 1, 6, 0, 32, 0, 16, 0, 11,
    ]);

    try {
      writeFileSync(wasmPath, wasm);
      writeFileSync(
        join(temporaryDirectory, 'env.mjs'),
        "void import('./value.wasm');\nexport const add = (value) => value + 1;\n",
      );
      const mod = await loadModule({
        codeContent: [
          `import { run } from ${JSON.stringify(wasmPath)};`,
          'export default run(2);',
        ].join('\n'),
        distPath: '/virtual/dist/cyclic-external-wasm.mjs',
        testPath: __filename,
        rstestContext: {},
        assetFiles: {},
        interopDefault: true,
        vmContext: context,
      });

      expect(mod.default).toBe(3);
    } finally {
      disposeVmExternalModules(context);
      rmSync(temporaryDirectory, { force: true, recursive: true });
    }
  });

  it('should enforce JSON import attributes in the VM loader', async () => {
    const jsonUrl = 'data:application/json,%7B%22value%22%3A1%7D';
    const loadOptions = {
      testPath: __filename,
      rstestContext: {},
      assetFiles: {},
      interopDefault: true,
    };

    await expect(
      loadModule({
        ...loadOptions,
        distPath: '/virtual/dist/json-attributes-missing.mjs',
        vmContext: vm.createContext({}),
        codeContent: `import value from ${JSON.stringify(jsonUrl)}; export default value;`,
      }),
    ).rejects.toMatchObject({ code: 'ERR_IMPORT_ATTRIBUTE_MISSING' });

    await expect(
      loadModule({
        ...loadOptions,
        distPath: '/virtual/dist/json-attributes-wrong.mjs',
        vmContext: vm.createContext({}),
        codeContent: `import value from ${JSON.stringify(jsonUrl)} with { type: 'javascript' }; export default value;`,
      }),
    ).rejects.toMatchObject({ code: 'ERR_IMPORT_ATTRIBUTE_UNSUPPORTED' });
  });

  it('should enforce import attributes in synchronous ESM graphs', () => {
    if (!('hasAsyncGraph' in vm.SourceTextModule.prototype)) {
      return;
    }

    const vmContext = vm.createContext({});
    const executor = getVmExternalModules(vmContext);
    expect(() =>
      executor.require(
        fixturePath(
          'vm-external/module-semantics/sync-json-missing-attribute.mjs',
        ),
        __filename,
      ),
    ).toThrow(
      expect.objectContaining({ code: 'ERR_IMPORT_ATTRIBUTE_MISSING' }),
    );
  });

  it('should isolate JSON ESM modules by URL and accept a BOM', async () => {
    const temporaryDirectory = mkdtempSync(
      join(tmpdir(), 'rstest-vm-json-module-'),
    );
    const jsonPath = join(temporaryDirectory, 'data.json');
    const vmContext = vm.createContext({});
    const executor = getVmExternalModules(vmContext);

    try {
      writeFileSync(jsonPath, '\uFEFF{"value":0}\n');
      const jsonUrl = pathToFileURL(jsonPath).href;
      const first = (await executor.import(`${jsonUrl}?one`, true, false, {
        type: 'json',
      })) as {
        default: { value: number };
      };
      const second = (await executor.import(`${jsonUrl}?two`, true, false, {
        type: 'json',
      })) as {
        default: { value: number };
      };
      const noQuery = (await executor.import(jsonUrl, true, false, {
        type: 'json',
      })) as {
        default: { value: number };
      };
      const required = executor.require(jsonPath, __filename) as {
        value: number;
      };

      expect(first.default).not.toBe(second.default);
      expect(first.default.value).toBe(0);
      expect(second.default.value).toBe(0);
      expect(noQuery.default.value).toBe(0);
      expect(required.value).toBe(0);
      first.default.value = 1;
      expect(second.default.value).toBe(0);
      expect(noQuery.default.value).toBe(0);
      expect(required.value).toBe(0);
    } finally {
      disposeVmExternalModules(vmContext);
      rmSync(temporaryDirectory, { force: true, recursive: true });
    }
  });

  it('should refresh cached external source after the file changes', async () => {
    const temporaryDirectory = mkdtempSync(
      join(tmpdir(), 'rstest-vm-external-'),
    );
    const externalPath = join(temporaryDirectory, 'external.mjs');
    const contexts: vm.Context[] = [];
    workerCache.configure(1024 * 1024);

    try {
      writeFileSync(externalPath, "export const value = 'first';\n");
      const firstContext = vm.createContext({});
      contexts.push(firstContext);
      const first = await getVmExternalModules(firstContext).import(
        externalPath,
        true,
        false,
      );
      expect(first).toMatchObject({ value: 'first' });
      disposeVmExternalModules(firstContext);

      writeFileSync(externalPath, "export const value = 'second';\n");
      const secondContext = vm.createContext({});
      contexts.push(secondContext);
      const second = await getVmExternalModules(secondContext).import(
        externalPath,
        true,
        false,
      );
      expect(second).toMatchObject({ value: 'second' });
    } finally {
      for (const context of contexts) {
        disposeVmExternalModules(context);
      }
      clearVmExternalCompilationCache();
      workerCache.configure(0);
      rmSync(temporaryDirectory, { force: true, recursive: true });
    }
  });

  it('should evaluate require(esm) inside the VM realm when Node supports it', async () => {
    const vmContext = vm.createContext({});
    const externalPath = fixturePath(
      'vm-external/module-semantics/require-esm.cjs',
    );
    const mod = await loadModule({
      codeContent: [
        `import result from ${JSON.stringify(externalPath)};`,
        'export default result;',
      ].join('\n'),
      distPath: '/virtual/dist/require-esm.mjs',
      testPath: __filename,
      rstestContext: {},
      assetFiles: {},
      interopDefault: true,
      vmContext,
    });

    expect(mod.default).toEqual(
      'hasAsyncGraph' in vm.SourceTextModule.prototype
        ? {
            bridgeValue: 'nested-require-esm',
            code: undefined,
            commonJsValue: 'commonjs',
            cycle: ['b:c', 'c'],
            filename: 'dependency.mjs',
            jsonLabel: 'fixture-json',
            jsonSameRealm: true,
            loadDynamic: expect.anything(),
            sameNamespace: true,
            sameRealm: true,
            esModule: false,
            namespaceTag: '[object Module]',
            namespaceExtensible: false,
            state: expect.anything(),
            value: 'esm',
          }
        : { code: 'ERR_REQUIRE_ESM' },
    );

    if ('hasAsyncGraph' in vm.SourceTextModule.prototype) {
      const executor = getVmExternalModules(vmContext);
      const imported = await executor.import(
        fixturePath('vm-external/module-semantics/dependency.mjs'),
        true,
        false,
      );
      expect((imported as { state: object }).state).toBe(mod.default.state);

      const importFirstPath = fixturePath(
        'vm-external/module-semantics/import-first.mjs',
      );
      const dynamicallyImported = await mod.default.loadDynamic();
      const importedFirst = await executor.import(importFirstPath, true, false);
      const requiredSecond = executor.require(importFirstPath, __filename);
      expect(dynamicallyImported.state).toBe(
        (importedFirst as { state: object }).state,
      );
      expect((requiredSecond as { state: object }).state).toBe(
        (importedFirst as { state: object }).state,
      );

      const namedOnly = executor.require(
        fixturePath('vm-external/module-semantics/named-only.mjs'),
        __filename,
      );
      expect(namedOnly).toMatchObject({ value: 'named-only' });
      expect(namedOnly).not.toHaveProperty('__esModule');

      const liveNamespace = executor.require(
        fixturePath('vm-external/module-semantics/counter.mjs'),
        __filename,
      ) as { count: number; increment: () => void };
      expect(liveNamespace.count).toBe(0);
      liveNamespace.increment();
      expect(liveNamespace.count).toBe(1);
    }
  });

  it('loads extensionless CommonJS require targets in module packages', () => {
    const vmContext = vm.createContext({});
    const externalPath = fixturePath(
      'vm-external/module-semantics/explicit-esm/require-extensionless.cjs',
    );
    const executor = getVmExternalModules(vmContext);

    expect(executor.require(externalPath, __filename)).toEqual({
      value: 'extensionless-commonjs',
    });
  });

  it('loads custom-extension CommonJS require targets', () => {
    const vmContext = vm.createContext({});
    const executor = getVmExternalModules(vmContext);
    const externalPath = fixturePath(
      'vm-external/module-semantics/unsupported.custom',
    );

    expect(executor.require(externalPath, __filename)).toBe(
      'must not execute in the host realm',
    );
  });

  it('should require syntax-compatible .js as ESM in a module package', () => {
    const vmContext = vm.createContext({});
    const executor = getVmExternalModules(vmContext);
    const explicitEsmPath = fixturePath(
      'vm-external/module-semantics/explicit-esm/value.js',
    );

    if ('hasAsyncGraph' in vm.SourceTextModule.prototype) {
      executor.require(explicitEsmPath, __filename);
      expect(
        vm.runInContext('globalThis.__RSTEST_EXPLICIT_ESM__', vmContext),
      ).toBe('esm');
    } else {
      expect(() => executor.require(explicitEsmPath, __filename)).toThrow(
        expect.objectContaining({ code: 'ERR_REQUIRE_ESM' }),
      );
    }
  });

  it('should not reinterpret explicit CommonJS .js as ESM after a syntax error', () => {
    const vmContext = vm.createContext({});
    const executor = getVmExternalModules(vmContext);
    const explicitCommonJsPath = fixturePath(
      'vm-external/module-semantics/explicit-commonjs/value.js',
    );

    expect(() => executor.require(explicitCommonJsPath, __filename)).toThrow(
      /Unexpected token/,
    );
  });

  it('should reject require(esm) when its graph uses top-level await', async () => {
    const vmContext = vm.createContext({});
    const externalPath = fixturePath(
      'vm-external/module-semantics/require-async-esm.cjs',
    );
    const mod = await loadModule({
      codeContent: [
        `import result from ${JSON.stringify(externalPath)};`,
        'export default result.code;',
      ].join('\n'),
      distPath: '/virtual/dist/require-async-esm.mjs',
      testPath: __filename,
      rstestContext: {},
      assetFiles: {},
      interopDefault: true,
      vmContext,
    });

    expect(mod.default).toBe(
      'hasAsyncGraph' in vm.SourceTextModule.prototype
        ? 'ERR_REQUIRE_ASYNC_MODULE'
        : 'ERR_REQUIRE_ESM',
    );

    if ('hasAsyncGraph' in vm.SourceTextModule.prototype) {
      const executor = getVmExternalModules(vmContext);
      const asyncModulePath = fixturePath(
        'vm-external/module-semantics/async-dependency.mjs',
      );
      const imported = await executor.import(asyncModulePath, true, false);
      expect(imported).toMatchObject({ value: 'async-esm' });
      let requireError: unknown;
      try {
        executor.require(asyncModulePath, __filename);
      } catch (error) {
        requireError = error;
      }
      expect(requireError).toMatchObject({ code: 'ERR_REQUIRE_ASYNC_MODULE' });
    }
  });

  it('should reject synchronous require(esm) cycles', () => {
    if (!('hasAsyncGraph' in vm.SourceTextModule.prototype)) {
      return;
    }
    const vmContext = vm.createContext({});
    const executor = getVmExternalModules(vmContext);
    const rootPath = fixturePath(
      'vm-external/module-semantics/sync-cycle-root.mjs',
    );

    expect(() => executor.require(rootPath, __filename)).toThrow(
      expect.objectContaining({ code: 'ERR_REQUIRE_CYCLE_MODULE' }),
    );
  });

  it('should not treat an arbitrary thenable default export as an async entry', async () => {
    const mod = await loadModule({
      codeContent: [
        'export default {',
        '  then() {',
        "    throw new Error('thenable should not be called');",
        '  },',
        '};',
      ].join('\n'),
      distPath: '/virtual/dist/thenable-default.mjs',
      testPath: __filename,
      rstestContext: {},
      assetFiles: {},
      interopDefault: false,
    });

    expect(typeof mod.default.then).toBe('function');
  });

  it('should create synchronous require errors in the VM realm', () => {
    const vmContext = vm.createContext({});
    const executor = getVmExternalModules(vmContext);
    const asyncModulePath = fixturePath(
      'vm-external/module-semantics/async-dependency.mjs',
    );
    let error: unknown;

    try {
      executor.require(asyncModulePath, __filename);
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeTruthy();
    const isVmError = vm.runInContext(
      '(value) => value instanceof Error',
      vmContext,
    ) as (value: unknown) => boolean;
    expect(isVmError(error)).toBe(true);
  });

  it('should await concurrent dynamic imports of the same async module', async () => {
    const vmContext = vm.createContext({});
    const executor = getVmExternalModules(vmContext);
    const externalPath = fixturePath(
      'vm-external/module-semantics/async-throws.mjs',
    );

    const results = await Promise.allSettled([
      executor.import(externalPath, true, false),
      executor.import(externalPath, true, false),
    ]);

    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({
      reason: { message: 'async module failed' },
      status: 'rejected',
    });
    expect(results[1]).toMatchObject({
      reason: { message: 'async module failed' },
      status: 'rejected',
    });
  });

  it('should honor the module.exports ESM interop export', async () => {
    const vmContext = vm.createContext({});
    const externalPath = fixturePath(
      'vm-external/module-semantics/require-module-exports.cjs',
    );
    const mod = await loadModule({
      codeContent: [
        `import result from ${JSON.stringify(externalPath)};`,
        'export default result;',
      ].join('\n'),
      distPath: '/virtual/dist/require-module-exports.mjs',
      testPath: __filename,
      rstestContext: {},
      assetFiles: {},
      interopDefault: true,
      vmContext,
    });

    expect(mod.default).toEqual(
      'hasAsyncGraph' in vm.SourceTextModule.prototype
        ? { customized: true }
        : { code: 'ERR_REQUIRE_ESM' },
    );
  });

  it('should retry an ambiguous .js file as ESM after CJS parsing fails', async () => {
    const vmContext = vm.createContext({});
    const externalPath = fixturePath(
      'vm-external/module-semantics/ambiguous/require.cjs',
    );
    const mod = await loadModule({
      codeContent: [
        `import result from ${JSON.stringify(externalPath)};`,
        'export default result.value;',
      ].join('\n'),
      distPath: '/virtual/dist/require-ambiguous-esm.mjs',
      testPath: __filename,
      rstestContext: {},
      assetFiles: {},
      interopDefault: true,
      vmContext,
    });

    expect(mod.default).toBe(
      'hasAsyncGraph' in vm.SourceTextModule.prototype
        ? 'syntax-detected-esm'
        : undefined,
    );
  });

  it('should not reinterpret a runtime SyntaxError from ambiguous CommonJS', async () => {
    const vmContext = vm.createContext({});
    const externalPath = fixturePath(
      'vm-external/module-semantics/ambiguous/runtime-syntax-error.js',
    );

    await expect(
      loadModule({
        codeContent: [
          `import ${JSON.stringify(externalPath)};`,
          'export default true;',
        ].join('\n'),
        distPath: '/virtual/dist/runtime-syntax-error.mjs',
        testPath: __filename,
        rstestContext: {},
        assetFiles: {},
        interopDefault: true,
        vmContext,
      }),
    ).rejects.toThrow('runtime syntax error');
  });

  it('keeps native module-sync selection separate from VM execution support', async () => {
    const vmContext = vm.createContext({});
    const externalPath = fixturePath('bare-parent/bare-parent-pkg/index.mjs');
    expect(
      getVmExternalModules(vmContext)
        .createRequire(externalPath)
        .resolve('#sync-condition'),
    ).toBe(createRequire(externalPath).resolve('#sync-condition'));
    const mod = await loadModule({
      codeContent: [
        `import { condition as result } from ${JSON.stringify(externalPath)};`,
        'export default { code: result.code, value: result.value };',
      ].join('\n'),
      distPath: '/virtual/dist/require-condition.mjs',
      testPath: __filename,
      rstestContext: {},
      assetFiles: {},
      interopDefault: true,
      vmContext,
    });

    expect(mod.default).toEqual(
      'hasAsyncGraph' in vm.SourceTextModule.prototype
        ? { code: undefined, value: 'module-sync-esm' }
        : { code: 'ERR_REQUIRE_ESM', value: undefined },
    );
  });

  it('should cache require(esm) evaluation errors', async () => {
    if (!('hasAsyncGraph' in vm.SourceTextModule.prototype)) {
      return;
    }
    const vmContext = vm.createContext({});
    const executor = getVmExternalModules(vmContext);
    const externalPath = fixturePath('vm-external/module-semantics/throws.mjs');

    for (let attempt = 0; attempt < 2; attempt++) {
      expect(() => executor.require(externalPath, __filename)).toThrow(
        'sync esm evaluation failed',
      );
    }
    await expect(executor.import(externalPath, true, false)).rejects.toThrow(
      'sync esm evaluation failed',
    );
  });

  it('should await concurrent links to the same external ESM graph', async () => {
    const vmContext = vm.createContext({});
    const externalPath = fixturePath('vm-external/index.mjs');
    const loadExternal = (name: string) =>
      loadModule({
        codeContent: [
          `import { inspectRealm } from ${JSON.stringify(externalPath)};`,
          `export default inspectRealm({ from: ${JSON.stringify(name)} });`,
        ].join('\n'),
        distPath: `/virtual/dist/${name}.mjs`,
        testPath: __filename,
        rstestContext: {},
        assetFiles: {},
        interopDefault: true,
        vmContext,
      });

    const [first, second] = await Promise.all([
      loadExternal('first'),
      loadExternal('second'),
    ]);

    expect(first.default.esm).toBe(true);
    expect(second.default.esm).toBe(true);
  });

  it('should await a shared dependency linked through concurrent parents', async () => {
    const vmContext = vm.createContext({});
    const loadParent = (name: 'left' | 'right') =>
      loadModule({
        codeContent: [
          `import { ${name} } from ${JSON.stringify(fixturePath(`vm-external/diamond/${name}.mjs`))};`,
          `export default ${name};`,
        ].join('\n'),
        distPath: `/virtual/dist/diamond-${name}.mjs`,
        testPath: __filename,
        rstestContext: {},
        assetFiles: {},
        interopDefault: true,
        vmContext,
      });

    const [left, right] = await Promise.all([
      loadParent('left'),
      loadParent('right'),
    ]);

    expect(left.default).toBe(true);
    expect(right.default).toBe(true);
  });

  it('should link a cycle reached through sibling branches', async () => {
    const vmContext = vm.createContext({});
    const fixture = (name: string) =>
      JSON.stringify(fixturePath(`vm-external/cross-cycle/${name}.mjs`));
    const mod = await loadModule({
      codeContent: [
        `import { fromB } from ${fixture('b')};`,
        `import { throughD } from ${fixture('c')};`,
        'export default [fromB(), throughD()];',
      ].join('\n'),
      distPath: '/virtual/dist/cross-branch-cycle.mjs',
      testPath: __filename,
      rstestContext: {},
      assetFiles: {},
      interopDefault: true,
      vmContext,
    });

    expect(mod.default).toEqual(['b:c', 'c']);
  });

  it('should serialize concurrent dynamic imports of cyclic roots', async () => {
    const vmContext = vm.createContext({});
    const executor = getVmExternalModules(vmContext);

    const [fromB, fromC] = await Promise.all([
      executor.import(
        fixturePath('vm-external/cross-cycle/b.mjs'),
        true,
        false,
      ),
      executor.import(
        fixturePath('vm-external/cross-cycle/c.mjs'),
        true,
        false,
      ),
    ]);

    expect((fromB as { fromB: () => string }).fromB()).toBe('b:c');
    expect((fromC as { throughD: () => string }).throughD()).toBe('c');
  });

  it('should reject unsupported external formats instead of host-evaluating them', async () => {
    const vmContext = vm.createContext({});
    const executor = getVmExternalModules(vmContext);

    await expect(
      executor.import(
        fixturePath('vm-external/module-semantics/unsupported.custom'),
        true,
        false,
      ),
    ).rejects.toMatchObject({ code: 'ERR_UNKNOWN_FILE_EXTENSION' });
  });

  it('should not pollute the namespace of a real native ESM module with only named exports', async () => {
    const mod = await loadModule({
      codeContent: [
        `import * as m from ${JSON.stringify(fixturePath('namedOnly.mjs'))};`,
        'export default m;',
      ].join('\n'),
      distPath: '/virtual/dist/entry.mjs',
      testPath: __filename,
      rstestContext: {},
      assetFiles: {},
      interopDefault: false,
    });

    expect(Object.keys(mod.default).sort()).toEqual(['bar', 'foo']);
    expect('default' in mod.default).toBe(false);
    expect(mod.default.foo).toBe('foo-val');
    expect(mod.default.bar).toBe('bar-val');
  });

  it('should resolve external ESM after Node native TypeScript loader is used', async () => {
    await import(fixturePath('nativeTsLoader.ts'));

    const mod = await loadModule({
      codeContent: [
        `import { foo } from ${JSON.stringify(fixturePath('namedOnly.mjs'))};`,
        'export default foo;',
      ].join('\n'),
      distPath: '/virtual/dist/entry.mjs',
      testPath: __filename,
      rstestContext: {},
      assetFiles: {},
      interopDefault: false,
    });

    expect(mod.default).toBe('foo-val');
  });

  it('should resolve bare static imports from the test path', async () => {
    const testPath = fixturePath('bare-parent/index.test.ts');
    const distPath = '/virtual/dist/.rstest-temp/bare-parent_index~test~ts.mjs';

    const mod = await loadModule({
      codeContent: [
        "import { value } from '#fixture-pkg';",
        'export default value;',
      ].join('\n'),
      distPath,
      testPath,
      rstestContext: {},
      assetFiles: {},
      interopDefault: false,
    });

    expect(mod.default).toBe('fixture-pkg-value');
  });

  it('should preserve the real default export of a real native ESM module', async () => {
    const mod = await loadModule({
      codeContent: [
        `import * as m from ${JSON.stringify(fixturePath('defaultAndNamed.mjs'))};`,
        'export default m;',
      ].join('\n'),
      distPath: '/virtual/dist/entry.mjs',
      testPath: __filename,
      rstestContext: {},
      assetFiles: {},
      interopDefault: false,
    });

    expect(Object.keys(mod.default).sort()).toEqual(['default', 'foo']);
    expect(mod.default.default).toEqual({ marker: 'real-default' });
    expect(mod.default.foo).toBe('foo-val');
  });

  // Regression: https://github.com/web-infra-dev/rstest/issues/1376
  // Under `isolate: false` the pool has no environment affinity, so a reused
  // worker can serve project A, then B, then A again. `clearModuleCache(keep)`
  // must accumulate every project's runtime chunk — keeping only the latest id
  // would let B's teardown evict A's runtime chunk and re-evaluate A's shared
  // modules on its next file.
  it('keeps every reused project runtime chunk across files', async () => {
    const g = globalThis as Record<string, any>;
    g.__evalA = 0;
    g.__evalB = 0;
    g.__evalEntry = 0;

    const runtimeA = '/virtual/dist/runtimeA.mjs';
    const runtimeB = '/virtual/dist/runtimeB.mjs';
    const entry = '/virtual/dist/entry.mjs';

    // Each module bumps its global counter when its body runs, so a cached
    // (kept) module returns the same `default` while an evicted one re-runs.
    const load = (distPath: string, counter: string) =>
      loadModule({
        codeContent: [
          `globalThis.${counter} += 1;`,
          `export default globalThis.${counter};`,
        ].join('\n'),
        distPath,
        testPath: distPath,
        rstestContext: {},
        assetFiles: {},
        interopDefault: false,
      });

    // Project A's first file: load its runtime chunk and a (never-kept) entry.
    await load(runtimeA, '__evalA');
    await load(entry, '__evalEntry');
    clearModuleCache(runtimeA);

    // Project B runs on the same worker; its teardown must NOT evict A.
    await load(runtimeB, '__evalB');
    clearModuleCache(runtimeB);

    // Project A's next file: its runtime chunk is still cached (state shared),
    // while the entry — never kept — was re-evaluated.
    expect((await load(runtimeA, '__evalA')).default).toBe(1);
    expect((await load(runtimeB, '__evalB')).default).toBe(1);
    expect((await load(entry, '__evalEntry')).default).toBe(2);

    delete g.__evalA;
    delete g.__evalB;
    delete g.__evalEntry;
  });

  it('reuses evaluated shared chunks and reloads entry and failed chunks across files', async () => {
    const g = globalThis as Record<string, any>;
    g.__evaluated = [];
    g.__failShared = true;

    const runtime = '/virtual/dist/runtime.mjs';
    const shared = '/virtual/dist/shared.mjs';
    const failing = '/virtual/dist/failing.mjs';
    const setup = '/virtual/dist/setup.mjs';
    const entry = '/virtual/dist/entry.mjs';

    const load = (distPath: string, body = '') =>
      loadModule({
        codeContent: `${body}\nglobalThis.__evaluated.push('${distPath}');`,
        distPath,
        runtimeDistPath: runtime,
        testPath: distPath,
        rstestContext: {},
        assetFiles: {
          [shared]: `globalThis.__evaluated.push('${shared}');`,
        },
        interopDefault: false,
      });
    const loadFailing = () =>
      load(failing, "if (globalThis.__failShared) throw new Error('failed');");
    const loadFile = async () => {
      await load(setup, "import './shared.mjs';");
      await load(entry, "import './shared.mjs';");
    };

    try {
      await loadFile();
      await expect(loadFailing()).rejects.toThrow('failed');
      expect(g.__evaluated).toEqual([shared, setup, entry]);

      clearModuleCache(runtime, undefined, [entry, setup]);
      g.__evaluated = [];
      g.__failShared = false;

      await loadFile();
      await loadFailing();
      expect(g.__evaluated).toEqual([setup, entry, failing]);
    } finally {
      delete g.__evaluated;
      delete g.__failShared;
    }
  });

  it('evicts specified entry assets while keeping runtime and shared chunks across files', async () => {
    const runtime = '/virtual/dist/runtime.mjs';
    const shared = '/virtual/dist/shared.mjs';
    const entry = '/virtual/dist/entry.mjs';

    await loadModule({
      codeContent: 'export default 1;',
      distPath: entry,
      runtimeDistPath: runtime,
      testPath: entry,
      rstestContext: {},
      assetFiles: {
        [runtime]: Buffer.from('export {};'),
        [shared]: Buffer.from('export const x = 1;'),
        [entry]: Buffer.from('export default 1;'),
      },
      interopDefault: false,
    });

    clearModuleCache(runtime, [entry, runtime]);

    const remaining = getLoadedAssetFiles();
    expect(remaining[entry]).toBeUndefined();
    expect(remaining[runtime]).toBeDefined();
    expect(remaining[shared]).toBeDefined();
  });

  it('evicts specified CJS entry assets while keeping runtime and shared chunks across files', () => {
    const runtime = '/virtual/dist/runtime.cjs';
    const shared = '/virtual/dist/shared.cjs';
    const entry = '/virtual/dist/entry.cjs';

    try {
      loadCjsModule({
        codeContent: 'module.exports = 1;',
        distPath: entry,
        runtimeDistPath: runtime,
        testPath: entry,
        rstestContext: {},
        assetFiles: {
          [runtime]: Buffer.from('module.exports = {};'),
          [shared]: Buffer.from('module.exports = 1;'),
          [entry]: Buffer.from('module.exports = 1;'),
        },
        interopDefault: false,
      });

      clearCjsModuleCache(runtime, [entry, runtime]);

      const remaining = getLoadedCjsAssetFiles();
      expect(remaining[entry]).toBeUndefined();
      expect(remaining[runtime]).toBeDefined();
      expect(remaining[shared]).toBeDefined();
    } finally {
      clearCjsModuleCache();
    }
  });

  it('populates import.meta.url, filename, and dirname for test and runtime modules', async () => {
    const testPath = resolve('/virtual/tests/meta.test.ts');
    const distPath = resolve('/virtual/dist/entry.mjs');
    const runtimeDistPath = resolve('/virtual/dist/rstest-runtime.mjs');

    for (const [targetDistPath, expectedPath] of [
      [distPath, testPath],
      [runtimeDistPath, runtimeDistPath],
    ] as const) {
      const mod = await loadModule({
        codeContent:
          'export default { url: import.meta.url, filename: import.meta.filename, dirname: import.meta.dirname };',
        distPath: targetDistPath,
        testPath,
        runtimeDistPath,
        rstestContext: {},
        assetFiles: {},
        interopDefault: false,
      });

      expect(mod.default).toEqual({
        url: pathToFileURL(expectedPath).href,
        filename: expectedPath,
        dirname: dirname(expectedPath),
      });
    }
  });

  it('should only inject sourceURL in Bun runtime', async () => {
    const originalBunVersion = process.versions.bun;

    try {
      Reflect.deleteProperty(process.versions, 'bun');
      expect(shouldInjectSourceURL()).toBe(false);

      process.versions.bun = originalBunVersion ?? '1.0.0';
      expect(shouldInjectSourceURL()).toBe(true);
    } finally {
      if (originalBunVersion === undefined) {
        Reflect.deleteProperty(process.versions, 'bun');
      } else {
        process.versions.bun = originalBunVersion;
      }
    }
  });

  describe('staggered external linking', () => {
    const withTempFiles = async (
      prefix: string,
      files: Record<string, string>,
      run: (file: (name: string) => string) => Promise<void>,
    ) => {
      const directory = mkdtempSync(join(tmpdir(), prefix));
      try {
        for (const [name, content] of Object.entries(files)) {
          writeFileSync(join(directory, name), content);
        }
        await run((name) => join(directory, name));
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    };

    it.for(['esm-first', 'cjs-first'] as const)(
      'avoids require(esm) race across 3+ sibling externals in %s order',
      async (order) => {
        await withTempFiles(
          `rstest-require-esm-${order}-`,
          {
            'first.mjs': "export const first = 'ok';\n",
            'shared.mjs': `export const marker = { order: ${JSON.stringify(order)} };\n`,
            'esm-consumer.mjs':
              "import { marker } from './shared.mjs';\nexport const fromEsm = marker;\n",
            'cjs-consumer.cjs':
              "const { marker } = require('./shared.mjs');\nmodule.exports = { fromCjs: marker };\n",
          },
          async (file) => {
            const imports =
              order === 'esm-first'
                ? [
                    `import { first } from ${JSON.stringify(file('first.mjs'))};`,
                    `import { fromEsm } from ${JSON.stringify(file('esm-consumer.mjs'))};`,
                    `import cjs from ${JSON.stringify(file('cjs-consumer.cjs'))};`,
                  ]
                : [
                    `import { first } from ${JSON.stringify(file('first.mjs'))};`,
                    `import cjs from ${JSON.stringify(file('cjs-consumer.cjs'))};`,
                    `import { fromEsm } from ${JSON.stringify(file('esm-consumer.mjs'))};`,
                  ];

            const mod = await loadModule({
              codeContent: [
                ...imports,
                'export default { first, fromEsm, fromCjs: cjs.fromCjs };',
              ].join('\n'),
              distPath: `/virtual/dist/require-esm-${order}.mjs`,
              testPath: __filename,
              rstestContext: {},
              assetFiles: {},
              interopDefault: true,
            });

            expect(mod.default.first).toBe('ok');
            expect(mod.default.fromEsm).toBe(mod.default.fromCjs);
            expect(mod.default.fromEsm.order).toBe(order);
          },
        );
      },
    );

    it('avoids require(esm) race when CJS consumer is loaded transitively through an ESM external', async () => {
      await withTempFiles(
        'rstest-require-esm-transitive-',
        {
          'shared.mjs': "export const shared = { source: 'transitive' };\n",
          'middle.mjs': "export { shared } from './shared.mjs';\n",
          'esm-a.mjs':
            "import { shared } from './middle.mjs';\nexport const fromA = shared;\n",
          'cjs-dep.cjs':
            "const { shared } = require('./shared.mjs');\nmodule.exports = { shared };\n",
          'esm-b.mjs':
            "import cjsDep from './cjs-dep.cjs';\nexport const fromB = cjsDep.shared;\n",
        },
        async (file) => {
          const mod = await loadModule({
            codeContent: [
              `import { fromA } from ${JSON.stringify(file('esm-a.mjs'))};`,
              `import { fromB } from ${JSON.stringify(file('esm-b.mjs'))};`,
              'export default { fromA, fromB };',
            ].join('\n'),
            distPath: '/virtual/dist/require-esm-transitive.mjs',
            testPath: __filename,
            rstestContext: {},
            assetFiles: {},
            interopDefault: true,
          });

          expect(mod.default.fromA).toBe(mod.default.fromB);
          expect(mod.default.fromA.source).toBe('transitive');
        },
      );
    });

    it('does not deadlock cooperative sibling external top-level await', async () => {
      await withTempFiles(
        'rstest-sibling-tla-',
        {
          'gate.mjs': [
            'let release;',
            'export const gate = new Promise((resolve) => {',
            '  release = resolve;',
            '});',
            "export const openGate = () => release('opened');",
          ].join('\n'),
          'waiter.mjs': [
            "import { gate } from './gate.mjs';",
            'let timer;',
            'export const result = await Promise.race([',
            '  gate,',
            '  new Promise((_, reject) => {',
            "    timer = setTimeout(() => reject(new Error('sibling TLA deadlocked')), 2_000);",
            '  }),',
            ']).finally(() => clearTimeout(timer));',
          ].join('\n'),
          'opener.mjs': [
            "import { openGate } from './gate.mjs';",
            'openGate();',
            'export const opened = true;',
          ].join('\n'),
        },
        async (file) => {
          const mod = await loadModule({
            codeContent: [
              `import { result } from ${JSON.stringify(file('waiter.mjs'))};`,
              `import { opened } from ${JSON.stringify(file('opener.mjs'))};`,
              'export default { result, opened };',
            ].join('\n'),
            distPath: '/virtual/dist/sibling-tla.mjs',
            testPath: __filename,
            rstestContext: {},
            assetFiles: {},
            interopDefault: false,
          });

          expect(mod.default).toEqual({ result: 'opened', opened: true });
        },
      );
    });

    it('avoids require(esm) race across sibling and nested local chunks', async () => {
      await withTempFiles(
        'rstest-cross-chunk-race-',
        {
          'shared.mjs': "export const marker = { scope: 'cross-chunk' };\n",
          'esm-consumer.mjs':
            "import { marker } from './shared.mjs';\nexport const fromEsm = marker;\n",
          'cjs-consumer.cjs':
            "const { marker } = require('./shared.mjs');\nmodule.exports = { fromCjs: marker };\n",
        },
        async (file) => {
          const mod = await loadModule({
            codeContent: [
              "import { fromEsm } from './nested/esm-chunk.mjs';",
              "import { fromCjs } from './nested/cjs-chunk.mjs';",
              'export default { fromEsm, fromCjs };',
            ].join('\n'),
            distPath: '/virtual/dist/cross-chunk-entry.mjs',
            testPath: __filename,
            rstestContext: {},
            assetFiles: {
              '/virtual/dist/nested/esm-chunk.mjs':
                "export { fromEsm } from './esm-leaf.mjs';\n",
              '/virtual/dist/nested/esm-leaf.mjs': `export { fromEsm } from ${JSON.stringify(file('esm-consumer.mjs'))};\n`,
              '/virtual/dist/nested/cjs-chunk.mjs': [
                `import cjs from ${JSON.stringify(file('cjs-consumer.cjs'))};`,
                'export const fromCjs = cjs.fromCjs;',
              ].join('\n'),
            },
            interopDefault: true,
          });

          expect(mod.default.fromEsm).toBe(mod.default.fromCjs);
          expect(mod.default.fromEsm.scope).toBe('cross-chunk');
        },
      );
    });

    it('keeps static imports actual and preserves dynamic mock and importActual behavior', async () => {
      await withTempFiles(
        'rstest-mock-import-actual-',
        {
          'shared.mjs': "export const value = 'actual';\n",
          'esm-consumer.mjs':
            "import { value } from './shared.mjs';\nexport const label = value;\n",
          'cjs-consumer.cjs':
            "const { value } = require('./shared.mjs');\nmodule.exports = { label: value };\n",
        },
        async (file) => {
          const esmPath = file('esm-consumer.mjs');
          const runtimeDistPath = '/virtual/dist/mock-runtime.mjs';

          await loadModule({
            codeContent: [
              `import.meta[${JSON.stringify(RSTEST_REGISTER_MOCK_LOOKUP)}]((request) => {`,
              `  if (request === ${JSON.stringify(esmPath)}) {`,
              "    return { exports: { __esModule: true, label: 'mocked' }, record: {} };",
              '  }',
              '});',
              'export {};',
            ].join('\n'),
            distPath: runtimeDistPath,
            runtimeDistPath,
            testPath: __filename,
            rstestContext: {},
            assetFiles: {},
            interopDefault: true,
          });

          const mod = await loadModule({
            codeContent: [
              `import { label as staticActual } from ${JSON.stringify(esmPath)} with { rstest: 'importActual' };`,
              `import cjs from ${JSON.stringify(file('cjs-consumer.cjs'))};`,
              `const dynamicMocked = await import(${JSON.stringify(esmPath)});`,
              `const dynamicActual = await import(${JSON.stringify(esmPath)}, { with: { rstest: 'importActual' } });`,
              'export default {',
              '  staticActual,',
              '  fromCjs: cjs.label,',
              '  dynamicMocked: dynamicMocked.label,',
              '  dynamicActual: dynamicActual.label,',
              '};',
            ].join('\n'),
            distPath: '/virtual/dist/mock-entry.mjs',
            runtimeDistPath,
            testPath: __filename,
            rstestContext: {},
            assetFiles: {},
            interopDefault: true,
          });

          expect(mod.default).toEqual({
            staticActual: 'actual',
            fromCjs: 'actual',
            dynamicMocked: 'mocked',
            dynamicActual: 'actual',
          });
        },
      );
    });

    it('does not stall subsequent siblings or emit unhandled rejections when an earlier external fails', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      let resolveSibling!: () => void;
      const siblingLoaded = new Promise<void>((resolve) => {
        resolveSibling = resolve;
      });
      const g = globalThis as Record<string, unknown>;
      g.__onSiblingLoaded = resolveSibling;
      process.on('unhandledRejection', onUnhandled);

      try {
        await withTempFiles(
          'rstest-external-reject-',
          {
            'failing.mjs': "throw new Error('external boom');\n",
            'sibling.mjs':
              "globalThis.__onSiblingLoaded?.();\nexport const ok = 'ok';\n",
          },
          async (file) => {
            await expect(
              loadModule({
                codeContent: [
                  `import ${JSON.stringify(file('failing.mjs'))};`,
                  `import ${JSON.stringify(file('missing.mjs'))};`,
                  `import ${JSON.stringify(file('sibling.mjs'))};`,
                  'export default true;',
                ].join('\n'),
                distPath: '/virtual/dist/failing-entry.mjs',
                testPath: __filename,
                rstestContext: {},
                assetFiles: {},
                interopDefault: false,
              }),
            ).rejects.toThrow(/external boom|missing\.mjs/);

            let timer: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([
              siblingLoaded,
              new Promise((_, reject) => {
                timer = setTimeout(
                  () =>
                    reject(
                      new Error('subsequent sibling stalled after failure'),
                    ),
                  2_000,
                );
              }),
            ]).finally(() => clearTimeout(timer));

            // Flush a turn so Node emits any delayed unhandledRejection events.
            await new Promise((resolve) => setImmediate(resolve));
            expect(unhandled).toEqual([]);
          },
        );
      } finally {
        process.off('unhandledRejection', onUnhandled);
        delete g.__onSiblingLoaded;
      }
    });
  });
});
