// Bundled by the `worker_lazy_deps` lib into `worker-source-map-support.cjs`
// and required from `runInPool` on the first formatted stack trace that may
// require source mapping.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  AnyMap,
  type TraceMap,
  originalPositionFor,
} from '@jridgewell/trace-mapping';
import type { WorkerSourceMaps } from '../../types/worker';
import { decompressSourceMap } from '../../utils/assetFiles';
import { formatErrorHeader } from './lazyPrepareStackTrace';
import {
  type CachedSourceMapReader,
  type EnvironmentBundleInfo,
  isProvablyUnmappedSource,
  parseEvalOrigin,
  resolveSourceMapEntry,
  resolveSourceMapKey,
  toFilePath,
} from './sourceMapLookup';

type MappedPosition = {
  source: string;
  line: number;
  column: number;
  name: string | null;
};

type CachedTraceMap = {
  url: string;
  map: TraceMap;
};

const PROTOCOL_RE = /^\w+:\/\/[^/]*/;
const HAS_SCHEME_RE = /^\w+:\/\//;
const WINDOWS_DRIVE_URL_RE = /^\/\w:/;
const SOURCE_MAPPING_URL_RE =
  /(?:\/\/[@#][\s]*sourceMappingURL=([^\s'"]+)[\s]*$)|(?:\/\*[@#][\s]*sourceMappingURL=([^\s*'"]+)[\s]*(?:\*\/)[\s]*$)/gm;
const DATA_URL_BASE64_RE = /^data:application\/json[^,]+base64,/;

const MAX_CACHED_BUILD_TRACE_MAPS = 32;

// Keyed by the active `WorkerSourceMaps` reference so task switches and watch
// rebuilds naturally drop prior parsed maps without manual eviction.
const traceMapCacheByBundle = new WeakMap<
  WorkerSourceMaps,
  Map<string, CachedTraceMap | null>
>();
// Keyed by the active build's cached-map reader in reused non-VM workers
// (`isolate: false`), rotated on rebuild and LRU-capped to bound memory.
const traceMapCacheByBuild = new WeakMap<
  CachedSourceMapReader,
  Map<string, CachedTraceMap | null>
>();
const externalMapCache = new Map<string, CachedTraceMap | null>();

const supportRelativeURL = (file: string, url: string): string => {
  if (!file || HAS_SCHEME_RE.test(url)) {
    return url;
  }
  const dir = path.dirname(file);
  const match = PROTOCOL_RE.exec(dir);
  let protocol = match ? match[0] : '';
  const startPath = dir.slice(protocol.length);
  if (protocol && WINDOWS_DRIVE_URL_RE.test(startPath)) {
    protocol += '/';
    return (
      protocol +
      path.resolve(dir.slice(protocol.length), url).replace(/\\/g, '/')
    );
  }
  return protocol + path.resolve(dir.slice(protocol.length), url);
};

const getOrParseBundleTraceMap = (
  sourceMaps: WorkerSourceMaps,
  sourceKey: string,
): CachedTraceMap | null => {
  let cache = traceMapCacheByBundle.get(sourceMaps);
  if (!cache) {
    cache = new Map();
    traceMapCacheByBundle.set(sourceMaps, cache);
  }

  const cached = cache.get(sourceKey);
  if (cached !== undefined) {
    return cached;
  }

  const rawSourceMap = sourceMaps[sourceKey];
  if (!rawSourceMap?.length) {
    cache.set(sourceKey, null);
    return null;
  }

  try {
    const entry: CachedTraceMap = {
      url: sourceKey,
      map: new AnyMap(decompressSourceMap(rawSourceMap)),
    };
    cache.set(sourceKey, entry);
    return entry;
  } catch {
    cache.set(sourceKey, null);
    return null;
  }
};

const extractLastSourceMappingURL = (code: string): string | undefined => {
  if (!code.includes('sourceMappingURL=')) {
    return undefined;
  }
  SOURCE_MAPPING_URL_RE.lastIndex = 0;
  let lastMatch: RegExpExecArray | null = null;
  let match: RegExpExecArray | null;
  while ((match = SOURCE_MAPPING_URL_RE.exec(code)) !== null) {
    lastMatch = match;
  }
  return lastMatch ? (lastMatch[1] ?? lastMatch[2]) : undefined;
};

const loadExternalTraceMap = (fsPath: string): CachedTraceMap | null => {
  let fileContent: string;
  try {
    fileContent = readFileSync(fsPath, 'utf-8');
  } catch {
    return null;
  }

  const rawUrl = extractLastSourceMappingURL(fileContent);
  if (!rawUrl) {
    return null;
  }

  try {
    let rawMapJson: string;
    let mapUrl: string;
    if (DATA_URL_BASE64_RE.test(rawUrl)) {
      const base64 = rawUrl.slice(rawUrl.indexOf(',') + 1);
      rawMapJson = Buffer.from(base64, 'base64').toString('utf-8');
      mapUrl = fsPath;
    } else {
      const mapFsPath = toFilePath(supportRelativeURL(fsPath, rawUrl));
      if (!mapFsPath || HAS_SCHEME_RE.test(mapFsPath)) {
        return null;
      }
      rawMapJson = readFileSync(mapFsPath, 'utf-8');
      mapUrl = mapFsPath;
    }

    return {
      url: mapUrl,
      map: new AnyMap(rawMapJson),
    };
  } catch {
    return null;
  }
};

const getOrParseExternalTraceMap = (
  source: string,
  envBundle: EnvironmentBundleInfo | undefined,
): CachedTraceMap | null => {
  if (!source || isProvablyUnmappedSource(source, envBundle)) {
    return null;
  }

  const cached = externalMapCache.get(source);
  if (cached !== undefined) {
    return cached;
  }

  const fsPath = toFilePath(source);
  const entry =
    fsPath && !HAS_SCHEME_RE.test(fsPath) ? loadExternalTraceMap(fsPath) : null;
  externalMapCache.set(source, entry);
  return entry;
};

const getOrParseCachedBuildTraceMap = (
  cachedMaps: CachedSourceMapReader | undefined,
  source: string,
): CachedTraceMap | null => {
  if (!cachedMaps) {
    return null;
  }
  const resolved = resolveSourceMapEntry(cachedMaps.get, source);
  if (!resolved) {
    return null;
  }

  let cache = traceMapCacheByBuild.get(cachedMaps);
  if (!cache) {
    cache = new Map();
    traceMapCacheByBuild.set(cachedMaps, cache);
  }

  const cached = cache.get(resolved.key);
  if (cached !== undefined) {
    cache.delete(resolved.key);
    cache.set(resolved.key, cached);
    return cached;
  }

  let entry: CachedTraceMap | null;
  try {
    entry = {
      url: resolved.key,
      map: new AnyMap(decompressSourceMap(resolved.value)),
    };
  } catch {
    entry = null;
  }

  if (cache.size >= MAX_CACHED_BUILD_TRACE_MAPS) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(resolved.key, entry);
  return entry;
};

const mapSourcePosition = (
  sourceMaps: WorkerSourceMaps,
  cachedMaps: CachedSourceMapReader | undefined,
  envBundle: EnvironmentBundleInfo | undefined,
  source: string,
  line: number,
  column: number,
): MappedPosition | null => {
  if (line < 1) {
    return null;
  }
  const sourceKey = resolveSourceMapKey(sourceMaps, source);
  const cached = sourceKey
    ? getOrParseBundleTraceMap(sourceMaps, sourceKey)
    : (getOrParseCachedBuildTraceMap(cachedMaps, source) ??
      getOrParseExternalTraceMap(source, envBundle));
  if (!cached) {
    return null;
  }

  const original = originalPositionFor(cached.map, {
    line,
    column: Math.max(0, column),
  });
  if (
    original.source === null ||
    original.line === null ||
    original.column === null
  ) {
    return null;
  }

  return {
    source: supportRelativeURL(cached.url, original.source),
    line: original.line,
    column: original.column,
    name: original.name,
  };
};

const mapEvalOrigin = (
  sourceMaps: WorkerSourceMaps,
  cachedMaps: CachedSourceMapReader | undefined,
  envBundle: EnvironmentBundleInfo | undefined,
  origin: string,
): string => {
  const parsed = parseEvalOrigin(origin);
  if (!parsed) {
    return origin;
  }
  if (parsed.kind === 'leaf') {
    const mapped = mapSourcePosition(
      sourceMaps,
      cachedMaps,
      envBundle,
      parsed.source,
      parsed.line,
      parsed.column - 1,
    );
    if (mapped) {
      return `eval at ${parsed.prefix} (${mapped.source}:${mapped.line}:${mapped.column + 1})`;
    }
    return origin;
  }

  return `eval at ${parsed.prefix} (${mapEvalOrigin(sourceMaps, cachedMaps, envBundle, parsed.inner)})`;
};

const formatCallSiteWithOverrides = (
  frame: NodeJS.CallSite,
  fileName: string | null | undefined,
  lineNumber: number | null,
  columnNumber: number | null,
  evalOrigin: string | undefined,
  mappedFunctionName: string | null,
): string => {
  let fileLocation = '';
  if (!fileName && frame.isEval()) {
    fileLocation = `${evalOrigin ?? frame.getEvalOrigin() ?? ''}, `;
  }
  fileLocation += fileName || '<anonymous>';
  if (lineNumber != null) {
    fileLocation += `:${lineNumber}`;
    if (columnNumber) {
      fileLocation += `:${columnNumber}`;
    }
  }

  let line = '';
  const functionName = mappedFunctionName || frame.getFunctionName();
  let addSuffix = true;
  const isConstructor = frame.isConstructor();
  const isMethodCall = !(frame.isToplevel() || isConstructor);

  if (isMethodCall) {
    let typeName = frame.getTypeName();
    if (typeName === '[object Object]') {
      typeName = 'null';
    }
    const methodName = frame.getMethodName();
    if (functionName) {
      if (typeName && !functionName.startsWith(typeName)) {
        line += `${typeName}.`;
      }
      line += functionName;
      if (
        methodName &&
        methodName !== functionName &&
        !functionName.endsWith(`.${methodName}`)
      ) {
        line += ` [as ${methodName}]`;
      }
    } else {
      line += `${typeName}.${methodName || '<anonymous>'}`;
    }
  } else if (isConstructor) {
    line += `new ${functionName || '<anonymous>'}`;
  } else if (functionName) {
    line += functionName;
  } else {
    line += fileLocation;
    addSuffix = false;
  }

  if (addSuffix) {
    line += ` (${fileLocation})`;
  }
  return line;
};

export const createSourceMapPrepareStackTrace = (
  getSourceMaps: () => WorkerSourceMaps,
  getEnvironmentBundle?: () => EnvironmentBundleInfo | undefined,
  getCachedSourceMaps?: () => CachedSourceMapReader | undefined,
): NonNullable<typeof Error.prepareStackTrace> => {
  return (error, stack) => {
    const sourceMaps = getSourceMaps();
    const cachedMaps = getCachedSourceMaps?.();
    const envBundle = getEnvironmentBundle?.();
    const lines = new Array<string>(stack.length);
    let nextPosition: MappedPosition | null = null;

    // Walk outer-to-inner so a caller's mapped symbol name labels the callee frame.
    for (let i = stack.length - 1; i >= 0; i -= 1) {
      const frame = stack[i]!;
      if (frame.isNative()) {
        lines[i] = `\n    at ${frame}`;
        nextPosition = null;
        continue;
      }

      const source = frame.getFileName() || frame.getScriptNameOrSourceURL?.();
      if (source) {
        const line = frame.getLineNumber();
        const column = frame.getColumnNumber();
        const mapped =
          line != null && column != null
            ? mapSourcePosition(
                sourceMaps,
                cachedMaps,
                envBundle,
                source,
                line,
                column - 1,
              )
            : null;

        if (mapped) {
          lines[i] = `\n    at ${formatCallSiteWithOverrides(
            frame,
            mapped.source,
            mapped.line,
            mapped.column + 1,
            undefined,
            nextPosition?.name ?? null,
          )}`;
          nextPosition = mapped;
          continue;
        }

        lines[i] = nextPosition?.name
          ? `\n    at ${formatCallSiteWithOverrides(
              frame,
              source,
              line,
              column,
              undefined,
              nextPosition.name,
            )}`
          : `\n    at ${frame}`;
        nextPosition = null;
        continue;
      }

      const origin = frame.isEval() ? frame.getEvalOrigin() : undefined;
      if (origin) {
        const mappedOrigin = mapEvalOrigin(
          sourceMaps,
          cachedMaps,
          envBundle,
          origin,
        );
        if (mappedOrigin !== origin) {
          lines[i] = `\n    at ${formatCallSiteWithOverrides(
            frame,
            null,
            frame.getLineNumber(),
            frame.getColumnNumber(),
            mappedOrigin,
            nextPosition?.name ?? null,
          )}`;
          nextPosition = null;
          continue;
        }
      }

      lines[i] = `\n    at ${frame}`;
      nextPosition = null;
    }

    return formatErrorHeader(error) + lines.join('');
  };
};

export const install = (options: {
  getSourceMaps: () => WorkerSourceMaps;
  getEnvironmentBundle?: () => EnvironmentBundleInfo | undefined;
  getCachedSourceMaps?: () => CachedSourceMapReader | undefined;
}): void => {
  Error.prepareStackTrace = createSourceMapPrepareStackTrace(
    options.getSourceMaps,
    options.getEnvironmentBundle,
    options.getCachedSourceMaps,
  );
};
