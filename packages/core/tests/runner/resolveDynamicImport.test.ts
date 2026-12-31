import { withTempDir } from '../helpers/tempDir';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { join } from 'pathe';
import {
  clearModuleCache as clearEsModuleCache,
  loadModule as loadEsModule,
} from '../../src/runtime/worker/loadEsModule';
import {
  clearModuleCache as clearCjsModuleCache,
  loadModule as loadCjsModule,
} from '../../src/runtime/worker/loadModule';
import {
  createImportMetaResolve,
  finalizeDynamicImport,
  resolveImportSpecifier,
} from '../../src/runtime/worker/resolveDynamicImport';
import {
  importMetaHook,
  RSTEST_DYNAMIC_IMPORT_HOOK,
} from '../../src/runtime/worker/runtimeHooks';
import { loadVmExternalModules } from '../../src/runtime/worker/vm/externalModulesLoader';

const getFederationFallbackCode = () => {
  const source = readFileSync(
    join(__dirname, '../../src/core/plugins/federationRuntimeCode.js'),
    'utf-8',
  );
  const start = source.indexOf('//#region federation dynamic import fallback');
  const end = source.indexOf('//#endregion', start);

  return source.slice(start, end + '//#endregion'.length);
};

describe('createImportMetaResolve', () => {
  it('uses the VM resolver while preserving parent URLs and resolver identity', async () => {
    await loadVmExternalModules();
    const context = createContext({});
    const VmError = runInContext('Error', context);
    await withTempDir('rstest-meta-resolve-vm-', async (dir) => {
      const origin = join(dir, 'source.mjs');
      const getResolve = createImportMetaResolve(context);
      const resolve = getResolve(origin);
      expect(getResolve(origin)).toBe(resolve);
      const parent = pathToFileURL(join(dir, 'nested', 'entry.mjs'));
      expect(resolve('./missing.json', parent)).toBe(
        new URL('./missing.json', parent).href,
      );
      expect(() => resolve('@rstest/definitely-not-installed')).toThrow(
        VmError,
      );
      expect(() =>
        resolveImportSpecifier({
          specifier: '@rstest/definitely-not-installed',
          origin,
          testPath: origin,
          vmContext: context,
        }),
      ).toThrow(VmError);
    });
  });

  it('keeps resolver identity local to each loaded bundle', async () => {
    await withTempDir('rstest-meta-resolve-', async (dir) => {
      const origin = join(dir, 'source.mjs');
      const getResolve = createImportMetaResolve();
      const resolve = getResolve(origin);
      expect(getResolve(origin)).toBe(resolve);
      expect(createImportMetaResolve()(origin)).not.toBe(resolve);
      expect(resolve('./not-created.json')).toBe(
        pathToFileURL(join(dir, 'not-created.json')).href,
      );
    });
  });
});

describe('resolveImportSpecifier', () => {
  const testPath = '/virtual/tests/runtime.test.ts';

  it('normalizes bare builtins to their `node:` canonical form', () => {
    // Already-prefixed builtins are unchanged (no double prefix).
    expect(
      resolveImportSpecifier({
        specifier: 'node:fs',
        origin: undefined,
        testPath,
      }),
    ).toBe('node:fs');
    // Bare builtins are normalized so `import('path')` and `import('node:path')`
    // share one SyntheticModule cache key on the returnModule path.
    expect(
      resolveImportSpecifier({
        specifier: 'path',
        origin: undefined,
        testPath,
      }),
    ).toBe('node:path');
    // Slash subpaths (e.g. `fs/promises`) are builtins too.
    expect(
      resolveImportSpecifier({
        specifier: 'fs/promises',
        origin: undefined,
        testPath,
      }),
    ).toBe('node:fs/promises');
  });

  it('returns a file:// href for absolute specifiers (Windows-safe)', () => {
    const abs = '/abs/dir/foo.mjs';
    expect(
      resolveImportSpecifier({ specifier: abs, origin: undefined, testPath }),
    ).toBe(pathToFileURL(abs).href);
  });
});

describe('finalizeDynamicImport — node: interop skip', () => {
  // Regression for the drift this module collapsed: the `node:` interop-skip
  // used to live only on the ESM loader, so a CJS `import('node:fs')` was
  // interop-wrapped (a Proxy) while the ESM path returned the real namespace.
  // A builtin namespace must come back un-wrapped, so the result is identity-
  // equal to a direct `import()` rather than a synthetic interop Proxy.
  it('does not interop-wrap a node: builtin namespace', async () => {
    const ns = await import('node:path');
    const result = await finalizeDynamicImport({
      modulePath: 'node:path',
      importAttributes: {},
      interopDefault: true,
    });

    expect(result).toBe(ns);
  });
});

describe('federation dynamic import fallback', () => {
  it('resolves relative specifiers against the injected origin', async () => {
    await withTempDir('rstest-federation-import-', async (dir) => {
      const depPath = join(dir, 'dep.mjs');
      const origin = join(dir, 'source.mjs');
      writeFileSync(depPath, 'export const marker = "from-origin";');

      const runtimeGlobal = {
        __rstest_federation__: true,
      } as {
        __rstest_federation__: boolean;
        __rstest_dynamic_import__?: (
          specifier: string,
          importAttributes: ImportCallOptions,
          origin?: string,
        ) => Promise<{ marker: string }>;
      };

      new Function('globalThis', getFederationFallbackCode())(runtimeGlobal);

      const mod = await runtimeGlobal.__rstest_dynamic_import__?.(
        './dep.mjs',
        {},
        origin,
      );

      expect(mod?.marker).toBe('from-origin');
    });
  });

  it('resolves bare specifiers against the injected origin', async () => {
    await withTempDir('rstest-federation-import-', async (dir) => {
      const packageDir = join(dir, 'node_modules', 'origin-only-pkg');
      mkdirSync(packageDir, { recursive: true });
      writeFileSync(
        join(packageDir, 'package.json'),
        JSON.stringify({ main: 'index.mjs' }),
      );
      writeFileSync(
        join(packageDir, 'index.mjs'),
        'export const marker = "from-origin-package";',
      );

      const runtimeGlobal = {
        __rstest_federation__: true,
      } as {
        __rstest_federation__: boolean;
        __rstest_dynamic_import__?: (
          specifier: string,
          importAttributes: ImportCallOptions,
          origin?: string,
        ) => Promise<{ marker: string }>;
      };

      new Function('globalThis', getFederationFallbackCode())(runtimeGlobal);

      const mod = await runtimeGlobal.__rstest_dynamic_import__?.(
        'origin-only-pkg',
        {},
        join(dir, 'src', 'source.mjs'),
      );

      expect(mod?.marker).toBe('from-origin-package');
    });
  });
});

describe('builtin spelling is canonicalized on the returnModule (link) path', () => {
  // `import x from 'path'` and `import x from 'node:path'` must link to the
  // SAME vm.SyntheticModule, matching Node where both resolve to one module.
  // asModule's smCache is keyed by the resolved id, so resolveImportSpecifier
  // has to hand both spellings the same `node:` id — otherwise the two would
  // become distinct module instances on the link / importModuleDynamically path.
  afterEach(() => {
    clearCjsModuleCache();
  });

  const link = (specifier: string) =>
    finalizeDynamicImport({
      modulePath: resolveImportSpecifier({
        specifier,
        origin: undefined,
        testPath: '/virtual/tests/runtime.test.ts',
      }),
      importAttributes: {},
      interopDefault: true,
      returnModule: true,
    });

  it('bare and node: spelling share one synthetic module', async () => {
    expect(await link('path')).toBe(await link('node:path'));
  });
});

describe('node: dynamic import is consistent across both worker loaders', () => {
  afterEach(() => {
    clearEsModuleCache();
    clearCjsModuleCache();
  });

  it('CJS loader returns the raw node: namespace', async () => {
    const exported = loadCjsModule({
      codeContent: `module.exports = ${RSTEST_DYNAMIC_IMPORT_HOOK}('node:path');`,
      distPath: '/virtual/dist/entry.js',
      testPath: '/virtual/tests/runtime.test.ts',
      rstestContext: {},
      assetFiles: {},
      interopDefault: true,
    });

    expect(await exported).toBe(await import('node:path'));
  });

  it('ESM loader returns the raw node: namespace', async () => {
    const mod = await loadEsModule({
      codeContent: [
        `const path = await ${importMetaHook(RSTEST_DYNAMIC_IMPORT_HOOK)}('node:path');`,
        'export default path;',
      ].join('\n'),
      distPath: '/virtual/dist/entry.mjs',
      testPath: '/virtual/tests/runtime.test.ts',
      rstestContext: {},
      assetFiles: {},
      interopDefault: true,
    });

    expect(mod.default).toBe(await import('node:path'));
  });
});

describe('VM bundled dynamic import adaptation', () => {
  it('adapts bundled JSON without relaxing external JSON attribute checks', async () => {
    const { getVmExternalModules } = await loadVmExternalModules();
    const context = createContext({});
    const loader = getVmExternalModules(context);
    await withTempDir('rstest-json-interop-', async (dir) => {
      const modulePath = pathToFileURL(join(dir, 'data.json')).href;
      writeFileSync(join(dir, 'data.json'), '{"greeting":"Hello"}');
      await expect(
        loader.import(modulePath, true, false),
      ).rejects.toMatchObject({
        code: 'ERR_IMPORT_ATTRIBUTE_MISSING',
      });
      const result = await finalizeDynamicImport({
        modulePath,
        importAttributes: {},
        interopDefault: true,
        vmContext: context,
      });
      expect(result).toEqual({
        greeting: 'Hello',
        default: { greeting: 'Hello' },
      });
      const external = await loader.import(modulePath, true, false, {
        type: 'json',
      });
      expect(Object.keys(Object(external))).toEqual(['default']);
      expect(external).toHaveProperty('default', result.default);
      await expect(
        loader.import(modulePath, true, false),
      ).rejects.toMatchObject({
        code: 'ERR_IMPORT_ATTRIBUTE_MISSING',
      });
    });
  });

  it.each(['bundled-first', 'external-first'] as const)(
    'exposes named JSON exports on VM links (%s) without leaking to external JSON imports',
    async (order) => {
      const { getVmExternalModules } = await loadVmExternalModules();
      const context = createContext({});
      const loader = getVmExternalModules(context);
      await withTempDir('rstest-json-link-', async (dir) => {
        const modulePath = pathToFileURL(join(dir, 'data.json')).href;
        writeFileSync(join(dir, 'data.json'), '{"greeting":"Hello"}');

        const loadExternal = () =>
          loader.import(modulePath, true, false, { type: 'json' });
        const external =
          order === 'external-first' ? await loadExternal() : undefined;

        const linked = await finalizeDynamicImport({
          modulePath,
          importAttributes: {},
          interopDefault: true,
          returnModule: true,
          vmContext: context,
        });
        const linkedAgain = await finalizeDynamicImport({
          modulePath,
          importAttributes: {},
          interopDefault: true,
          returnModule: true,
          vmContext: context,
        });

        const externalNamespace = Object(external ?? (await loadExternal()));

        expect(linkedAgain).toBe(linked);
        expect(Object.keys(linked.namespace).sort()).toEqual([
          'default',
          'greeting',
        ]);
        expect(linked.namespace.greeting).toBe('Hello');
        expect(linked.namespace.default).toBe(externalNamespace.default);
        expect(Object.keys(externalNamespace)).toEqual(['default']);
        await expect(
          loader.import(modulePath, true, false),
        ).rejects.toMatchObject({
          code: 'ERR_IMPORT_ATTRIBUTE_MISSING',
        });
      });
    },
  );

  it.each(['native', 'vm'] as const)(
    'preserves array own properties and null default on %s JSON links',
    async (mode) => {
      const vmContext = mode === 'vm' ? createContext({}) : undefined;
      await withTempDir(`rstest-json-${mode}-`, async (dir) => {
        const arrayPath = pathToFileURL(join(dir, 'array.json')).href;
        writeFileSync(join(dir, 'array.json'), '["a","b"]');
        const nullPath = pathToFileURL(join(dir, 'null.json')).href;
        writeFileSync(join(dir, 'null.json'), 'null');

        const arrayLinked = await finalizeDynamicImport({
          modulePath: arrayPath,
          importAttributes: {},
          interopDefault: true,
          returnModule: true,
          vmContext,
        });
        expect(Object.keys(arrayLinked.namespace).sort()).toEqual([
          '0',
          '1',
          'default',
          'length',
        ]);
        expect(arrayLinked.namespace.length).toBe(2);
        expect(arrayLinked.namespace[0]).toBe('a');
        expect(arrayLinked.namespace[1]).toBe('b');
        expect(arrayLinked.namespace.default).toEqual(['a', 'b']);

        if (vmContext) {
          const { getVmExternalModules } = await loadVmExternalModules();
          const external = Object(
            await getVmExternalModules(vmContext).import(
              arrayPath,
              true,
              false,
              { type: 'json' },
            ),
          );
          expect(arrayLinked.namespace.default).toBe(external.default);
          expect(Object.keys(external)).toEqual(['default']);
        }

        const nullLinked = await finalizeDynamicImport({
          modulePath: nullPath,
          importAttributes: {},
          interopDefault: true,
          returnModule: true,
          vmContext,
        });
        expect(Object.keys(nullLinked.namespace)).toEqual(['default']);
        expect(nullLinked.namespace.default).toBeNull();
      });
    },
  );

  it.each([true, false])(
    'preserves CJS graph exports with interopDefault %s',
    async (interopDefault) => {
      const { getVmExternalModules } = await loadVmExternalModules();
      const context = createContext({});
      const loader = getVmExternalModules(context);
      await withTempDir('rstest-cjs-interop-', async (dir) => {
        const file = join(dir, 'source.cjs');
        writeFileSync(
          file,
          'Object.defineProperty(exports, "__esModule", { value: true }); exports.default = "inner"; exports.named = 42;',
        );
        const modulePath = pathToFileURL(file).href;
        const graphModule = await loader.import(
          modulePath,
          interopDefault,
          true,
        );
        const result = await finalizeDynamicImport({
          modulePath,
          importAttributes: {},
          interopDefault,
          vmContext: context,
        });
        expect(result.default).toEqual(
          interopDefault ? 'inner' : { default: 'inner', named: 42 },
        );
        expect(
          Object.getOwnPropertyDescriptor(result, '__esModule')?.enumerable,
        ).toBe(!interopDefault);
        const linked = await finalizeDynamicImport({
          modulePath,
          importAttributes: {},
          interopDefault,
          returnModule: true,
          vmContext: context,
        });
        expect(linked).toBe(graphModule);
        expect(Object.keys(linked.namespace)).toContain('__esModule');
      });
    },
  );
});
