import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';
import type { RsbuildPlugin, Rspack } from '@rsbuild/core';

/**
 * Where a static import of a package that did not resolve lives in the
 * importer. Rspack keeps the location on the module graph, and the source map
 * Rstest asks for is `nosources-source-map`, so the line has to be copied out
 * before that map drops the source text.
 */
type ImportLocation = {
  file: string;
  line: number;
  column: number;
};

type LocatedRequest = {
  request: string;
  location: ImportLocation;
};

type DependencyWithLocation = {
  type?: string;
  request?: string;
  loc?: { start?: { line?: number; column?: number } } | null;
};

type ModuleWithSource = Rspack.Module & {
  originalSource?: () => {
    source: () => string | Buffer;
    map: () => { sources?: Array<string | null> } | null;
  } | null;
};

const STATIC_IMPORT = /^(?:esm import|cjs require)$/;

/**
 * The call Rspack emits for an unresolved external. It is a statement on its
 * own: `require("aaa")` in a CommonJS bundle, and
 * `__rspack_createRequire_require("aaa")` in an ESM one. A mock factory writes
 * its `require` inside an expression, so that call does not match and the
 * error it throws keeps the factory's line.
 */
const GENERATED_REQUIRE =
  /(^[ \t]*)((?:__rspack_createRequire_require|require)\(("(?:[^"\\]|\\.)+"|'(?:[^'\\]|\\.)+')\))/gm;

const escapeRegExp = (value: string): string =>
  value.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

/** The request of an external module, which has no resource path of its own. */
const externalRequest = (module: Rspack.Module): string | undefined => {
  const readable = module.readableIdentifier?.('');
  const match = /^external "(.+)"$/.exec(readable ?? '');
  if (match?.[1]) return match[1];
  const identifier = module.identifier?.() ?? '';
  const fromIdentifier = /external "(.+)"/.exec(identifier);
  return fromIdentifier?.[1];
};

const dependencyRequest = (
  module: Rspack.Module,
  dependency: DependencyWithLocation,
): string | undefined => {
  if (dependency.request) return dependency.request;
  return externalRequest(module);
};

/**
 * The importer's original position for a generated location. Without a source
 * map the generated position is the source position, which is what a plain
 * `.js` importer has.
 */
const originalLocation = (
  module: ModuleWithSource,
  line: number,
  column: number,
): ImportLocation | undefined => {
  const source = module.originalSource?.();
  if (!source) return;
  let map: { sources?: Array<string | null> } | null = null;
  try {
    map = source.map();
  } catch {
    map = null;
  }
  const file = map?.sources?.find((item): item is string => Boolean(item));
  if (!map || !file) {
    const owned = module.nameForCondition?.();
    if (!owned) return;
    return { file: owned, line, column: column + 1 };
  }
  let traced: ReturnType<typeof originalPositionFor>;
  try {
    traced = originalPositionFor(new TraceMap(map as never), {
      line,
      column,
    });
  } catch {
    return { file, line, column: column + 1 };
  }
  if (traced.line == null) return { file, line, column: column + 1 };
  return {
    file: traced.source ?? file,
    line: traced.line,
    column: (traced.column ?? column) + 1,
  };
};

/**
 * One location per unresolved request: the earliest static import. A dynamic
 * `import()` already carries its own stack frame, so it is not recorded.
 */
export const collectUnresolvedImportLocations = (
  compilation: Rspack.Compilation,
): LocatedRequest[] => {
  const located = new Map<string, ImportLocation>();
  for (const module of compilation.modules) {
    const request = externalRequest(module);
    if (!request || located.has(request)) continue;
    let earliest: ImportLocation | undefined;
    let connections: Array<{
      originModule?: Rspack.Module | null;
      dependency?: DependencyWithLocation;
    }> = [];
    try {
      connections = compilation.moduleGraph.getIncomingConnections(module);
    } catch {
      continue;
    }
    for (const connection of connections) {
      const dependency = connection.dependency;
      const origin = connection.originModule as ModuleWithSource | null;
      if (!origin || !dependency || !STATIC_IMPORT.test(dependency.type ?? '')) {
        continue;
      }
      if (dependencyRequest(module, dependency) !== request) continue;
      const start = dependency.loc?.start;
      if (start?.line == null) continue;
      const location = originalLocation(origin, start.line, start.column ?? 0);
      if (!location) continue;
      if (
        !earliest ||
        location.line < earliest.line ||
        (location.line === earliest.line && location.column < earliest.column)
      ) {
        earliest = location;
      }
    }
    if (earliest) located.set(request, earliest);
  }
  return [...located].map(([requested, location]) => ({
    request: requested,
    location,
  }));
};

const quote = (value: string): string => JSON.stringify(value);

type RequireReplacement = {
  start: number;
  end: number;
  replacement: string;
};

const findGeneratedRequireReplacements = (
  source: string,
  located: readonly LocatedRequest[],
): RequireReplacement[] => {
  if (!located.length) return [];
  const byRequest = new Map(located.map((item) => [item.request, item.location]));
  const replacements: RequireReplacement[] = [];
  GENERATED_REQUIRE.lastIndex = 0;
  for (let match = GENERATED_REQUIRE.exec(source); match; match = GENERATED_REQUIRE.exec(source)) {
    const [, indent, call, literal] = match;
    if (indent == null || call == null || literal == null) continue;
    let request: string;
    try {
      request = JSON.parse(literal) as string;
    } catch {
      continue;
    }
    const location = byRequest.get(request);
    if (!location) continue;
    const start = match.index + indent.length;
    replacements.push({
      start,
      end: start + call.length,
      replacement: `__rstest_missing_module(${quote(request)},${quote(location.file)},${location.line},${location.column},()=>${call})`,
    });
  }
  return replacements;
};

/** Prefix the generated call with a lazy thunk so a failure names the static import. */
export const prefixGeneratedRequires = (
  source: string,
  located: readonly LocatedRequest[],
): string => {
  const replacements = findGeneratedRequireReplacements(source, located);
  if (!replacements.length) return source;
  let result = '';
  let cursor = 0;
  for (const item of replacements) {
    result += source.slice(cursor, item.start) + item.replacement;
    cursor = item.end;
  }
  return result + source.slice(cursor);
};

const HELPER_NAME = '__rstest_missing_module';

export const helperBanner = (): string =>
  `var ${HELPER_NAME}=function(request,file,line,column,load){try{return load();}catch(error){if(error&&typeof error==="object"){var stack=error.stack;if(typeof stack==="string"&&stack.indexOf(file+":"+line+":"+column)===-1){var lines=stack.split("\\n");lines.splice(1,0,"    at "+file+":"+line+":"+column);error.stack=lines.join("\\n");}}throw error;}};`;

const alreadyWrapped = (source: string): boolean =>
  source.startsWith(`var ${HELPER_NAME}=`);

const assetSource = (asset: { source: () => string | Buffer }): string => {
  const content = asset.source();
  return typeof content === 'string' ? content : content.toString('utf8');
};

/**
 * Attach the static import location to the runtime error of an unresolved
 * external. The module is left external so a mock can still supply it; only
 * the generated call is wrapped, so an error thrown inside a mock factory
 * keeps the factory's own frame.
 */
class ExternalImportLocationPlugin {
  apply(compiler: Rspack.Compiler) {
    compiler.hooks.thisCompilation.tap(
      'Rstest:ExternalImportLocation',
      (compilation) => {
        compilation.hooks.processAssets.tap(
          {
            name: 'Rstest:ExternalImportLocation',
            // Run before source maps are emitted so ReplaceSource keeps mappings aligned.
            stage: compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_OPTIMIZE - 1,
          },
          (assets) => {
            const located = collectUnresolvedImportLocations(compilation);
            if (!located.length) return;
            const pattern = new RegExp(
              `(?:__rspack_createRequire_require|require)\\((?:${located
                .map((item) => escapeRegExp(quote(item.request)))
                .join('|')})\\)`,
            );
            for (const name of Object.keys(assets)) {
              if (!name.endsWith('.js') && !name.endsWith('.mjs')) continue;
              const asset = compilation.getAsset(name);
              if (!asset) continue;
              const source = assetSource(asset.source);
              if (alreadyWrapped(source) || !pattern.test(source)) continue;
              const replacements = findGeneratedRequireReplacements(source, located);
              if (!replacements.length) continue;
              const next = new compiler.webpack.sources.ReplaceSource(asset.source);
              next.insert(0, helperBanner());
              for (const item of replacements) {
                next.replace(item.start, item.end - 1, item.replacement);
              }
              compilation.updateAsset(name, next);
            }
          },
        );
      },
    );
  }
}

export const pluginExternalImportLocation: RsbuildPlugin = {
  name: 'rstest:external-import-location',
  setup: (api) => {
    api.modifyRspackConfig((config) => {
      config.plugins ??= [];
      config.plugins.push(new ExternalImportLocationPlugin());
    });
  },
};
