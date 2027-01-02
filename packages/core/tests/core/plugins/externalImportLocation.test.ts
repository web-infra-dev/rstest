import { describe, expect, it } from '@rstest/core';
import type { Rspack } from '@rsbuild/core';
import {
  collectUnresolvedImportLocations,
  helperBanner,
  prefixGeneratedRequires,
} from '../../../src/core/plugins/externalImportLocation';

type GraphModule = {
  readable: string;
  name?: string;
  source?: string;
  map?: { sources: string[]; mappings: string; names: string[] };
  incoming: Array<{
    type: string;
    request?: string;
    line?: number;
    column?: number;
  }>;
};

const moduleOf = (graph: GraphModule): Rspack.Module =>
  ({
    readableIdentifier: () => graph.readable,
    identifier: () => graph.readable,
    nameForCondition: () => graph.name,
    originalSource: graph.source
      ? () => ({
          source: () => graph.source,
          map: () =>
            graph.map
              ? {
                  version: 3,
                  file: 'bundle.js',
                  sources: graph.map.sources,
                  sourcesContent: [graph.source],
                  names: graph.map.names,
                  mappings: graph.map.mappings,
                }
              : null,
        })
      : () => null,
  }) as unknown as Rspack.Module;

const compilationOf = (modules: GraphModule[]): Rspack.Compilation => {
  const built = modules.map(moduleOf);
  const importer = built.find((module) => !module.readableIdentifier('').startsWith('external '));
  return {
    modules: built,
    moduleGraph: {
      getIncomingConnections: (target: Rspack.Module) => {
        const graph = modules[built.indexOf(target)];
        return (graph?.incoming ?? []).map((connection) => ({
          originModule: importer,
          dependency: {
            type: connection.type,
            request: connection.request,
            loc:
              connection.line == null
                ? null
                : { start: { line: connection.line, column: connection.column } },
          },
        }));
      },
    },
  } as unknown as Rspack.Compilation;
};

describe('unresolved external import location', () => {
  it('keeps the earliest static import and ignores a dynamic import', () => {
    const compilation = compilationOf([
      {
        readable: 'test/index.test.ts',
        name: '/repo/test/index.test.ts',
        source: "import aaa from 'aaa';\n",
        incoming: [],
      },
      {
        readable: 'external "aaa"',
        incoming: [
          { type: 'esm import', line: 2, column: 0 },
          { type: 'import()', line: 8, column: 4 },
        ],
      },
    ]);

    expect(collectUnresolvedImportLocations(compilation)).toEqual([
      { request: 'aaa', location: { file: '/repo/test/index.test.ts', line: 2, column: 1 } },
    ]);
  });

  it('maps the generated position through the importer source map', () => {
    // `AAAA` maps generated 1:0 to source 1:0. Rspack dependency lines are
    // already 1-based while columns are 0-based.
    const compilation = compilationOf([
      {
        readable: 'src/adapter.ts',
        name: '/repo/src/adapter.ts',
        source: "import missing from 'aaa';\n",
        map: { sources: ['src/adapter.ts'], names: [], mappings: 'AAAA' },
        incoming: [],
      },
      {
        readable: 'external "aaa"',
        incoming: [{ type: 'esm import', line: 1, column: 0 }],
      },
    ]);

    expect(collectUnresolvedImportLocations(compilation)).toEqual([
      { request: 'aaa', location: { file: 'src/adapter.ts', line: 1, column: 1 } },
    ]);
  });

  it('prefixes the generated require and leaves a factory require untouched', () => {
    const located = [
      { request: 'aaa', location: { file: 'test/index.test.ts', line: 8, column: 1 } },
    ];
    const source = [
      'const factory = () => require("aaa");',
      '__rspack_createRequire_require("aaa");',
      'require("bbb");',
    ].join('\n');

    const next = prefixGeneratedRequires(source, located);

    expect(next).toContain('const factory = () => require("aaa");');
    expect(next).toContain(
      '__rstest_missing_module("aaa","test/index.test.ts",8,1,()=>__rspack_createRequire_require("aaa"))',
    );
    expect(next).toContain('require("bbb");');
    expect(next).not.toContain('__rstest_missing_module("bbb"');
  });

  it('evaluates rewritten requires lazily and returns object exports', () => {
    const rewritten = prefixGeneratedRequires('require("aaa");\n', [
      { request: 'aaa', location: { file: 'test/index.test.ts', line: 8, column: 1 } },
    ]);
    expect(rewritten).toContain('()=>require("aaa")');
    const run = new Function('require', `${helperBanner()}${rewritten}`) as (
      req: (id: string) => unknown,
    ) => unknown;

    // A plain object export must not throw TypeError (calling the export as a function).
    expect(() => run(() => ({ ok: true }))).not.toThrow();

    const thrown = (() => {
      try {
        run(() => {
          throw Object.assign(new Error('Cannot find module "aaa"'), {
            code: 'MODULE_NOT_FOUND',
          });
        });
      } catch (error) {
        return error as Error & { code?: string };
      }
    })();
    expect(thrown?.code).toBe('MODULE_NOT_FOUND');
    expect(thrown?.stack?.split('\n')[1]).toBe('    at test/index.test.ts:8:1');
  });

  it('keeps the error a mock factory throws on its own line', () => {
    const source = prefixGeneratedRequires(
      'function factory(){ require("aaa"); }\nrequire("aaa");\n',
      [{ request: 'aaa', location: { file: 'test/index.test.ts', line: 8, column: 1 } }],
    );
    const load = new Function(
      `${helperBanner()}${source}; return { factory, missing: __rstest_missing_module };`,
    ) as () => {
      factory: () => void;
      missing: (
        request: string,
        file: string,
        line: number,
        column: number,
        load: () => unknown,
      ) => unknown;
    };
    const { factory, missing } = load();

    const fromFactory = (() => {
      try {
        factory();
      } catch (error) {
        return error as Error;
      }
    })();
    expect(fromFactory.stack).not.toContain('test/index.test.ts:8:1');

    const fromImport = (() => {
      try {
        missing('aaa', 'test/index.test.ts', 8, 1, () => {
          throw Object.assign(new Error('Cannot find module "aaa"'), {
            code: 'MODULE_NOT_FOUND',
          });
        });
      } catch (error) {
        return error as Error & { code?: string };
      }
    })();
    expect(fromImport.code).toBe('MODULE_NOT_FOUND');
    expect(fromImport.stack?.split('\n')[1]).toBe(
      '    at test/index.test.ts:8:1',
    );
  });
});
