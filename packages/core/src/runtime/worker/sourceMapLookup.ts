import { fileURLToPath } from 'node:url';
import { normalize } from 'pathe';
import type { SourceMapContent, WorkerSourceMaps } from '../../types/worker';

export type EnvironmentBundleInfo = {
  path: string;
  url: string;
};

export type CachedSourceMapReader = {
  get: (key: string) => SourceMapContent | undefined;
};

const EVAL_ORIGIN_RE = /^eval at ([^(]+) \((.+):(\d+):(\d+)\)$/;
const NESTED_EVAL_ORIGIN_RE = /^eval at ([^(]+) \((.+)\)$/;

const hasSourceMap = (sourceMaps: WorkerSourceMaps, key: string): boolean =>
  Object.hasOwn(sourceMaps, key) && Boolean(sourceMaps[key]?.length);

export const toFilePath = (source: string): string | undefined => {
  if (source.startsWith('file://')) {
    try {
      return fileURLToPath(source);
    } catch {
      return undefined;
    }
  }
  return source;
};

export const isProvablyUnmappedSource = (
  source: string,
  envBundle: EnvironmentBundleInfo | undefined,
): boolean => {
  if (source.startsWith('node:')) {
    return true;
  }
  if (!envBundle) {
    return false;
  }
  if (source === envBundle.path || source === envBundle.url) {
    return true;
  }
  const filePath = toFilePath(source);
  return Boolean(
    filePath &&
    (filePath === envBundle.path ||
      normalize(filePath) === normalize(envBundle.path)),
  );
};

/**
 * Resolves a V8 CallSite filename or `file://` URL against a source-map lookup,
 * accounting for `pathe`'s POSIX-normalized Windows keys (`C:/...`) alongside
 * native OS paths and percent-encoded `file://` URLs.
 */
export const resolveSourceMapEntry = <T>(
  getEntry: (key: string) => T | undefined,
  source: string,
): { key: string; value: T } | undefined => {
  const exact = getEntry(source);
  if (exact !== undefined) {
    return { key: source, value: exact };
  }
  const filePath = toFilePath(source);
  if (filePath && filePath !== source) {
    const byPath = getEntry(filePath);
    if (byPath !== undefined) {
      return { key: filePath, value: byPath };
    }
  }
  const target = filePath ?? source;
  const normalized = normalize(target);
  if (normalized !== target) {
    const byNormalized = getEntry(normalized);
    if (byNormalized !== undefined) {
      return { key: normalized, value: byNormalized };
    }
  }
  return undefined;
};

export const resolveSourceMapKey = (
  sourceMaps: WorkerSourceMaps,
  source: string,
): string | undefined =>
  resolveSourceMapEntry(
    (key) => (hasSourceMap(sourceMaps, key) ? key : undefined),
    source,
  )?.key;

export const parseEvalOrigin = (
  origin: string,
):
  | {
      kind: 'leaf';
      prefix: string;
      source: string;
      line: number;
      column: number;
    }
  | { kind: 'nested'; prefix: string; inner: string }
  | undefined => {
  const leaf = EVAL_ORIGIN_RE.exec(origin);
  if (leaf) {
    return {
      kind: 'leaf',
      prefix: leaf[1]!,
      source: leaf[2]!,
      line: Number(leaf[3]),
      column: Number(leaf[4]),
    };
  }
  const nested = NESTED_EVAL_ORIGIN_RE.exec(origin);
  if (nested) {
    return {
      kind: 'nested',
      prefix: nested[1]!,
      inner: nested[2]!,
    };
  }
  return undefined;
};

export const extractEvalOriginLeafSource = (
  origin: string,
): string | undefined => {
  let current = origin;
  for (let depth = 0; depth < 32; depth += 1) {
    const parsed = parseEvalOrigin(current);
    if (!parsed) return undefined;
    if (parsed.kind === 'leaf') return parsed.source;
    current = parsed.inner;
  }
  return undefined;
};
