import { readFile } from 'node:fs/promises';
import type {
  AssetFileContent,
  AssetFiles,
  RunWorkerOptions,
  RuntimeRPC,
  SourceMapContent,
  WorkerContext,
  WorkerSourceMaps,
} from '../../../types/worker';
import { parseInlineSourceMapStr } from '../../../utils/assetFiles';
import { isVmPoolType } from '../../../utils/workers';
import {
  type WorkerCache,
  type WorkerCacheNamespace,
  workerCache,
} from './cache';

const getContentSize = (content: AssetFileContent): number => {
  if (typeof content === 'string') {
    return Buffer.byteLength(content);
  }

  if ('encoding' in content) {
    return Math.floor((content.data.length * 3) / 4);
  }

  return content.byteLength;
};

const getSourceMapSize = (content: SourceMapContent): number =>
  typeof content === 'string' ? Buffer.byteLength(content) : content.byteLength;

const isNonEmptySourceMap = (content: unknown): content is SourceMapContent =>
  (typeof content === 'string' && content.length > 0) ||
  (content instanceof Uint8Array && content.byteLength > 0);

type WorkerAssetCache = {
  assetFiles: WorkerCacheNamespace<AssetFileContent>;
  sourceMaps: WorkerCacheNamespace<SourceMapContent>;
};

export const createWorkerAssetCache = (
  cache: WorkerCache,
): WorkerAssetCache => ({
  assetFiles: cache.namespace('asset', getContentSize),
  sourceMaps: cache.namespace('source-map', getSourceMapSize),
});

const workerAssetCache: WorkerAssetCache = createWorkerAssetCache(workerCache);

type LoadAssets = (
  names: string[],
  sourceMapNames?: string[],
) => ReturnType<RuntimeRPC['getAssetsByEntry']>;

const loadDiskAssets = async (
  names: string[],
  sourceMapNames: string[],
  sourceMapPaths: Record<string, string>,
): ReturnType<LoadAssets> => {
  const reads = new Map<string, Promise<Buffer>>();
  for (const name of names) {
    reads.set(name, readFile(name));
  }
  const [contents, mapEntries] = await Promise.all([
    Promise.all(reads.values()),
    Promise.all(
      sourceMapNames.map(async (name) => {
        const mapPath = sourceMapPaths[name];
        if (!mapPath) return null;

        const content = (
          await (reads.get(mapPath) ?? readFile(mapPath))
        ).toString('utf8');
        const map =
          mapPath === name ? parseInlineSourceMapStr(content) : content;
        return map === null ? null : ([name, map] as const);
      }),
    ),
  ]);
  return {
    assetFiles: Object.fromEntries(
      Array.from(reads.keys(), (name, i) => [name, contents[i]!]),
    ),
    sourceMaps: Object.fromEntries(
      mapEntries.filter((entry) => entry !== null),
    ),
  };
};

export const loadCachedAssets = async (
  assetNames: string[],
  cache: WorkerAssetCache,
  loadAssets: LoadAssets,
  loadedAssetFiles?: AssetFiles,
): Promise<{
  assetFiles: AssetFiles;
  sourceMaps: WorkerSourceMaps;
}> => {
  const assetFiles: AssetFiles = {};
  const sourceMaps: WorkerSourceMaps = {};
  const missingAssetNames: string[] = [];
  const missingSourceMapNames: string[] = [];

  for (const name of assetNames) {
    const asset = loadedAssetFiles
      ? Object.hasOwn(loadedAssetFiles, name)
        ? loadedAssetFiles[name]
        : undefined
      : cache.assetFiles.get(name);
    if (asset === undefined) {
      missingAssetNames.push(name);
    } else {
      assetFiles[name] = asset;
    }

    const sourceMap = cache.sourceMaps.get(name);
    if (sourceMap === undefined) {
      missingSourceMapNames.push(name);
    } else if (isNonEmptySourceMap(sourceMap)) {
      sourceMaps[name] = sourceMap;
    }
  }

  const fetched =
    missingAssetNames.length || missingSourceMapNames.length
      ? await loadAssets(missingAssetNames, missingSourceMapNames)
      : { assetFiles: {}, sourceMaps: {} };

  Object.assign(assetFiles, fetched.assetFiles);

  // Reused loaders retain shared chunks for dynamic imports. Evicting them
  // from a second cache would only make the worker fetch them again.
  if (!loadedAssetFiles) {
    for (const [name, content] of Object.entries(fetched.assetFiles)) {
      cache.assetFiles.set(name, content);
    }
  }
  for (const [name, content] of Object.entries(fetched.sourceMaps)) {
    const hasContent = isNonEmptySourceMap(content);
    if (hasContent) {
      sourceMaps[name] = content;
    }
    cache.sourceMaps.set(name, hasContent ? content : '');
  }
  for (const name of missingSourceMapNames) {
    if (!(name in fetched.sourceMaps)) {
      cache.sourceMaps.set(name, '');
    }
  }

  return { assetFiles, sourceMaps };
};

export const loadTaskAssets = async (
  options: Pick<
    RunWorkerOptions['options'],
    'assetNames' | 'diskSourceMapPaths'
  > & {
    context: Pick<WorkerContext, 'pool' | 'workerCacheLimit'>;
  },
  assets: RunWorkerOptions['options']['assets'],
  rpc: Pick<RuntimeRPC, 'getAssetsByEntry'>,
  loadedAssetFiles?: AssetFiles,
): Promise<NonNullable<RunWorkerOptions['options']['assets']>> => {
  const { assetNames, context, diskSourceMapPaths } = options;
  const { workerCacheLimit } = context;
  if (workerCacheLimit !== undefined || isVmPoolType(context.pool)) {
    workerCache.configure(workerCacheLimit ?? 0);
  }
  if (assets) {
    return assets;
  }

  // A worker can have narrower filesystem grants than the host.
  const loadAssets: LoadAssets =
    diskSourceMapPaths && !process.permission
      ? (files, mapNames = files) =>
          loadDiskAssets(files, mapNames, diskSourceMapPaths)
      : rpc.getAssetsByEntry;
  if (workerCacheLimit === undefined) {
    return loadAssets(assetNames);
  }

  return loadCachedAssets(
    assetNames,
    workerAssetCache,
    loadAssets,
    loadedAssetFiles,
  );
};
