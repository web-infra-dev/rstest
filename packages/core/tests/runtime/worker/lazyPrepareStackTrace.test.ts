import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from '@rstest/core';
import { createLazyPrepareStackTrace } from '../../../src/runtime/worker/lazyPrepareStackTrace';
import {
  extractEvalOriginLeafSource,
  resolveSourceMapKey,
} from '../../../src/runtime/worker/sourceMapLookup';
import { createSourceMapPrepareStackTrace } from '../../../src/runtime/worker/sourceMapSupport';
import { compressSourceMap } from '../../../src/utils/assetFiles';

describe('createLazyPrepareStackTrace', () => {
  const originalPrepareStackTrace = Error.prepareStackTrace;

  afterEach(() => {
    Error.prepareStackTrace = originalPrepareStackTrace;
  });

  const createInstaller = (
    formatter: NonNullable<typeof Error.prepareStackTrace>,
  ) => {
    let installCount = 0;
    const install = () => {
      installCount += 1;
      Error.prepareStackTrace = formatter;
      return Error.prepareStackTrace;
    };
    return { install, getCount: () => installCount };
  };

  it('installs only when the first stack is formatted', () => {
    const { install, getCount } = createInstaller(
      (error) => `mapped:${error.message}`,
    );
    Error.prepareStackTrace = createLazyPrepareStackTrace(install);

    expect(getCount()).toBe(0);
    expect(new Error('first').stack).toBe('mapped:first');
    expect(new Error('second').stack).toBe('mapped:second');
    expect(getCount()).toBe(1);
  });

  it('skips install when shouldUseSourceMaps returns false and installs later when true', () => {
    const { install, getCount } = createInstaller(
      (error) => `mapped:${error.message}`,
    );
    let mayMap = false;
    Error.prepareStackTrace = createLazyPrepareStackTrace(
      install,
      () => mayMap,
    );

    const unmappedStack = new Error('unmapped').stack!;
    expect(getCount()).toBe(0);
    expect(unmappedStack.startsWith('Error: unmapped\n    at ')).toBe(true);

    mayMap = true;
    expect(new Error('mapped').stack).toBe('mapped:mapped');
    expect(getCount()).toBe(1);

    mayMap = false;
    expect(
      new Error('unmapped-2').stack!.startsWith('Error: unmapped-2\n    at '),
    ).toBe(true);
  });

  it('keeps a user wrapper installed after it', () => {
    const { install } = createInstaller((error) => `mapped:${error.message}`);
    Error.prepareStackTrace = createLazyPrepareStackTrace(install);

    const previous = Error.prepareStackTrace!;
    const wrapper: NonNullable<typeof Error.prepareStackTrace> = (
      error,
      stack,
    ) => `wrapped(${previous(error, stack)})`;
    Error.prepareStackTrace = wrapper;

    expect(new Error('first').stack).toBe('wrapped(mapped:first)');
    expect(Error.prepareStackTrace).toBe(wrapper);
    expect(new Error('second').stack).toBe('wrapped(mapped:second)');
    expect(Error.prepareStackTrace).toBe(wrapper);
  });

  it('retries after the first install throws', () => {
    let attempts = 0;
    const install = () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error('install failed');
      }
      Error.prepareStackTrace = (error) => `mapped:${error.message}`;
      return Error.prepareStackTrace;
    };
    Error.prepareStackTrace = createLazyPrepareStackTrace(install);

    expect(() => new Error('first').stack).toThrow('install failed');
    expect(attempts).toBe(1);

    expect(new Error('second').stack).toBe('mapped:second');
    expect(attempts).toBe(2);
  });

  it('does not install when a user replaces the formatter outright', () => {
    const { install, getCount } = createInstaller(
      (error) => `mapped:${error.message}`,
    );
    Error.prepareStackTrace = createLazyPrepareStackTrace(install);
    Error.prepareStackTrace = (error) => `user:${error.message}`;

    expect(new Error('first').stack).toBe('user:first');
    expect(getCount()).toBe(0);
  });
});

describe('sourceMapLookup', () => {
  it('resolves exact keys, percent-encoded file URLs, spaces, and Windows pathe-normalized keys', () => {
    const spacedPath = path.resolve(
      tmpdir(),
      'dir with spaces',
      'bundle.test.mjs',
    );
    const posixWinKey = 'C:/repo/dist/.rstest-temp/example.test.mjs';
    const maps = {
      [spacedPath]: '{}',
      [posixWinKey]: '{}',
    };

    expect(resolveSourceMapKey(maps, spacedPath)).toBe(spacedPath);
    expect(resolveSourceMapKey(maps, pathToFileURL(spacedPath).href)).toBe(
      spacedPath,
    );
    expect(
      resolveSourceMapKey(
        maps,
        'C:\\repo\\dist\\.rstest-temp\\example.test.mjs',
      ),
    ).toBe(posixWinKey);
    expect(resolveSourceMapKey(maps, 'hasOwnProperty')).toBeUndefined();
  });

  it('extracts leaf source from nested eval origins', () => {
    expect(
      extractEvalOriginLeafSource(
        'eval at outer (eval at inner (/repo/a.js:4:2))',
      ),
    ).toBe('/repo/a.js');
  });
});

describe('createSourceMapPrepareStackTrace', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const makeFrame = (overrides: {
    fileName?: string | null;
    line?: number | null;
    column?: number | null;
    functionName?: string | null;
    typeName?: string | null;
    methodName?: string | null;
    isToplevel?: boolean;
    isEval?: boolean;
    evalOrigin?: string;
    text?: string;
  }): NodeJS.CallSite =>
    ({
      isNative: () => false,
      isEval: () => overrides.isEval ?? false,
      isToplevel: () => overrides.isToplevel ?? true,
      isConstructor: () => false,
      getFileName: () => overrides.fileName ?? null,
      getLineNumber: () => overrides.line ?? null,
      getColumnNumber: () => overrides.column ?? null,
      getFunctionName: () => overrides.functionName ?? null,
      getTypeName: () => overrides.typeName ?? null,
      getMethodName: () => overrides.methodName ?? null,
      getEvalOrigin: () => overrides.evalOrigin,
      toString: () =>
        overrides.text ??
        `${overrides.functionName ?? 'fn'} (${overrides.fileName ?? '<anonymous>'}:${overrides.line ?? 0}:${overrides.column ?? 0})`,
    }) as unknown as NodeJS.CallSite;

  it('maps bundled frames, nested eval origins, and avoids redundant [as method] suffixes', () => {
    const repoRoot = path.resolve(tmpdir(), 'rstest-sm-unit-repo');
    const bundlePath = path.join(
      repoRoot,
      'dist',
      '.rstest-temp',
      'example.test.mjs',
    );
    const expectedSrcPath = path.resolve(repoRoot, 'src', 'example.test.ts');
    const rawMap = JSON.stringify({
      version: 3,
      sources: ['../../src/example.test.ts'],
      names: ['boom'],
      // Line 10, col 4 -> source 0, line 39 (0-based 38), col 2 (0-based 2, 1-based 3)
      mappings: ';;;;;;;;;IAsCE',
    });
    const sourceMaps = {
      [bundlePath]: compressSourceMap(rawMap),
    };
    const prepare = createSourceMapPrepareStackTrace(() => sourceMaps);

    const sameMethodFrame = makeFrame({
      fileName: bundlePath,
      line: 10,
      column: 5,
      functionName: 'run',
      typeName: 'Box',
      methodName: 'run',
      isToplevel: false,
    });
    const aliasedMethodFrame = makeFrame({
      fileName: bundlePath,
      line: 10,
      column: 5,
      functionName: 'impl',
      typeName: 'Box',
      methodName: 'alias',
      isToplevel: false,
    });
    const nestedEvalFrame = makeFrame({
      fileName: null,
      line: 1,
      column: 2,
      functionName: 'evalFn',
      isEval: true,
      evalOrigin: `eval at outer (eval at inner (${bundlePath}:10:5))`,
    });

    const zeroLineFrame = makeFrame({
      fileName: bundlePath,
      line: 0,
      column: 1,
      functionName: 'zeroLine',
      text: `zeroLine (${bundlePath}:0:1)`,
    });

    const formatted = prepare(new Error('boom'), [
      sameMethodFrame,
      aliasedMethodFrame,
      nestedEvalFrame,
      zeroLineFrame,
    ]);
    expect(formatted).toBe(
      'Error: boom\n' +
        `    at Box.run (${expectedSrcPath}:39:3)\n` +
        `    at Box.impl [as alias] (${expectedSrcPath}:39:3)\n` +
        `    at evalFn (eval at outer (eval at inner (${expectedSrcPath}:39:3)), <anonymous>:1:2)\n` +
        `    at zeroLine (${bundlePath}:0:1)`,
    );
  });

  it('supports indexed sectioned source maps via AnyMap', () => {
    const repoRoot = path.resolve(tmpdir(), 'rstest-sm-indexed-repo');
    const bundlePath = path.join(repoRoot, 'dist', 'indexed.mjs');
    const expectedSrcPath = path.resolve(repoRoot, 'src', 'part.ts');
    const indexedMap = JSON.stringify({
      version: 3,
      sections: [
        {
          offset: { line: 9, column: 0 },
          map: {
            version: 3,
            sources: ['../src/part.ts'],
            names: [],
            mappings: 'IAsCE',
          },
        },
      ],
    });
    const prepare = createSourceMapPrepareStackTrace(() => ({
      [bundlePath]: compressSourceMap(indexedMap),
    }));

    const frame = makeFrame({
      fileName: bundlePath,
      line: 10,
      column: 5,
      functionName: 'fromSection',
    });
    expect(prepare(new Error('indexed'), [frame])).toBe(
      `Error: indexed\n    at fromSection (${expectedSrcPath}:39:3)`,
    );
  });

  it('resolves external disk sidecar and base64 inline source maps and skips known env bundles', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'rstest-sm-external-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'dist'), { recursive: true });

    const mapObj = {
      version: 3,
      sources: ['../src/lib.ts'],
      names: [],
      // Line 1, col 0 -> source 0, line 42 (0-based 41), col 6 (0-based 6, 1-based 7)
      mappings: 'AAyCM',
    };
    const sidecarJs = path.join(dir, 'dist', 'sidecar.js');
    const sidecarMap = path.join(dir, 'dist', 'sidecar.js.map');
    writeFileSync(sidecarMap, JSON.stringify(mapObj));
    writeFileSync(
      sidecarJs,
      'exports.fail = () => { throw new Error("sidecar"); };\n//# sourceMappingURL=sidecar.js.map\n',
    );

    const inlineJs = path.join(dir, 'dist', 'inline.js');
    const b64 = Buffer.from(JSON.stringify(mapObj)).toString('base64');
    writeFileSync(
      inlineJs,
      `exports.fail = () => { throw new Error("inline"); };\n//# sourceMappingURL=data:application/json;charset=utf-8;base64,${b64}\n`,
    );

    const envBundle = path.join(dir, 'dist', 'env.mjs');
    writeFileSync(
      envBundle,
      'export const x = 1;\n//# sourceMappingURL=sidecar.js.map\n',
    );

    const expectedSrc = path.resolve(dir, 'src', 'lib.ts');
    const prepare = createSourceMapPrepareStackTrace(
      () => ({}),
      () => ({ path: envBundle, url: pathToFileURL(envBundle).href }),
    );

    const sidecarFrame = makeFrame({
      fileName: sidecarJs,
      line: 1,
      column: 1,
      functionName: 'fromSidecar',
    });
    const inlineFrame = makeFrame({
      fileName: inlineJs,
      line: 1,
      column: 1,
      functionName: 'fromInline',
    });
    const envFrame = makeFrame({
      fileName: envBundle,
      line: 1,
      column: 1,
      functionName: 'fromEnv',
      text: `fromEnv (${envBundle}:1:1)`,
    });

    expect(
      prepare(new Error('ext'), [sidecarFrame, inlineFrame, envFrame]),
    ).toBe(
      'Error: ext\n' +
        `    at fromSidecar (${expectedSrc}:42:7)\n` +
        `    at fromInline (${expectedSrc}:42:7)\n` +
        `    at fromEnv (${envBundle}:1:1)`,
    );
  });

  it('falls back to build-cached worker source maps for cross-file callbacks and drops them on rebuild', () => {
    const repoRoot = path.resolve(tmpdir(), 'rstest-sm-reuse-repo');
    const fileABundle = path.join(repoRoot, 'dist', '.rstest-temp', 'a.mjs');
    const expectedV1Src = path.resolve(repoRoot, 'src', 'a-v1.ts');
    const expectedV2Src = path.resolve(repoRoot, 'src', 'a-v2.ts');

    const mapV1 = compressSourceMap(
      JSON.stringify({
        version: 3,
        sources: ['../../src/a-v1.ts'],
        names: [],
        mappings: 'AAyCM',
      }),
    );
    const mapV2 = compressSourceMap(
      JSON.stringify({
        version: 3,
        sources: ['../../src/a-v2.ts'],
        names: [],
        mappings: 'AAyCM',
      }),
    );

    const backing = new Map<string, Buffer>([[fileABundle, mapV1]]);
    let cachedReader = { get: (key: string) => backing.get(key) };

    const prepare = createSourceMapPrepareStackTrace(
      () => ({}),
      undefined,
      () => cachedReader,
    );

    const frame = makeFrame({
      fileName: fileABundle,
      line: 1,
      column: 1,
      functionName: 'fromFileA',
    });

    expect(prepare(new Error('reuse-v1'), [frame])).toBe(
      `Error: reuse-v1\n    at fromFileA (${expectedV1Src}:42:7)`,
    );

    // Simulating a rebuild rotates the reader identity and replaces cached bytes.
    backing.set(fileABundle, mapV2);
    cachedReader = { get: (key: string) => backing.get(key) };
    expect(prepare(new Error('reuse-v2'), [frame])).toBe(
      `Error: reuse-v2\n    at fromFileA (${expectedV2Src}:42:7)`,
    );
  });
});
