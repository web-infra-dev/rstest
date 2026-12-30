import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createWorkerAssetCache,
  loadCachedAssets,
  loadTaskAssets,
} from '../../../../src/runtime/worker/vm/assetCache';
import { WorkerCache } from '../../../../src/runtime/worker/vm/cache';
import {
  compressSourceMap,
  decompressSourceMap,
} from '../../../../src/utils/assetFiles';

describe('WorkerCache', () => {
  it('evicts the least recently used assets by byte size', () => {
    const workerCache = new WorkerCache(150);
    const cache = createWorkerAssetCache(workerCache).assetFiles;

    cache.set('a', '1234');
    cache.set('b', '12');
    expect(cache.get('a')).toBe('1234');

    cache.set('c', '12');

    expect(cache.get('a')).toBe('1234');
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('c')).toBe('12');
  });

  it('does not retain an asset larger than the budget', () => {
    const cache = createWorkerAssetCache(new WorkerCache(78)).assetFiles;

    cache.set('large', '1234');

    expect(cache.get('large')).toBeUndefined();
  });

  it('accounts for metadata when a cached value has no content bytes', () => {
    const cache = new WorkerCache(64).namespace<string>('empty', () => 0);

    cache.set('value', '');

    expect(cache.get('value')).toBeUndefined();
  });

  it('clears entries when the budget changes', () => {
    const workerCache = new WorkerCache(80);
    const cache = createWorkerAssetCache(workerCache).assetFiles;
    cache.set('asset', '1234');

    workerCache.configure(160);

    expect(cache.get('asset')).toBeUndefined();
  });

  it('retains cache hits needed by a task while fetched assets update the LRU', async () => {
    const cache = createWorkerAssetCache(new WorkerCache(230));
    cache.sourceMaps.set('a', '');
    cache.sourceMaps.set('b', '');
    cache.assetFiles.set('a', 'aaaa');
    const getAssetsByEntry = rs.fn(async () => ({
      assetFiles: { b: 'bbbb' },
      sourceMaps: {},
    }));

    const assets = await loadCachedAssets(['a', 'b'], cache, getAssetsByEntry);

    expect(getAssetsByEntry).toHaveBeenCalledWith(['b'], []);
    expect(assets).toEqual({
      assetFiles: { a: 'aaaa', b: 'bbbb' },
      sourceMaps: {},
    });
    expect(cache.assetFiles.get('a')).toBeUndefined();
    expect(cache.assetFiles.get('b')).toBe('bbbb');
  });

  it('reuses loader assets outside the LRU budget and requests maps independently', async () => {
    const cache = createWorkerAssetCache(new WorkerCache(256));
    const shared = Buffer.alloc(512);
    const loaded = { shared, unrelated: 'other project' };
    cache.sourceMaps.set('entry', 'cached map');
    const fetch = rs.fn(async () => ({
      assetFiles: { entry: 'new entry' },
      sourceMaps: { shared: 'shared map' },
    }));

    const result = await loadCachedAssets(
      ['shared', 'entry'],
      cache,
      fetch,
      loaded,
    );

    expect(fetch).toHaveBeenCalledWith(['entry'], ['shared']);
    expect(result.assetFiles.shared).toBe(shared);
    expect(result.assetFiles).toEqual({ shared, entry: 'new entry' });
    expect(result.sourceMaps).toEqual({
      shared: 'shared map',
      entry: 'cached map',
    });
    expect(cache.assetFiles.get('entry')).toBeUndefined();
    expect(loaded).not.toHaveProperty('entry');
  });

  it('returns both cached and fetched source maps even if the cache evicts a hit', async () => {
    const cache = createWorkerAssetCache(new WorkerCache(100));
    cache.sourceMaps.set('a', 'first');

    const assets = await loadCachedAssets(['a', 'b'], cache, async () => ({
      assetFiles: { a: 'aaaa', b: 'bbbb' },
      sourceMaps: { b: 'second' },
    }));

    expect(assets.sourceMaps).toEqual({ a: 'first', b: 'second' });
    expect(cache.sourceMaps.get('a')).toBeUndefined();
    expect(cache.sourceMaps.get('b')).toBe('second');
  });

  it('stores missing source maps returned by the host as an empty sentinel', async () => {
    const cache = createWorkerAssetCache(new WorkerCache(256));
    const getAssetsByEntry = rs.fn(async () => ({
      assetFiles: {},
      // The host can return null for an asset without a source map at the IPC boundary.
      sourceMaps: { 'manifest.json': null },
    })) as unknown as Parameters<typeof loadCachedAssets>[2];

    const assets = await loadCachedAssets(
      ['manifest.json'],
      cache,
      getAssetsByEntry,
    );

    expect(assets.sourceMaps).toEqual({});
    expect(cache.sourceMaps.get('manifest.json')).toBe('');
  });

  it('caches compressed Uint8Array source maps by compressed byteLength', async () => {
    const rawMap = `{"version":3,"sources":["src/heavy.ts"],"mappings":"${'AAAA;'.repeat(160)}"}`;
    const compressed = compressSourceMap(rawMap);
    const budget = 300;
    expect(budget).toBeLessThan(Buffer.byteLength(rawMap));

    const cache = createWorkerAssetCache(new WorkerCache(budget));
    const loadAssets = rs.fn(async () => ({
      assetFiles: {},
      sourceMaps: { 'entry.js': compressed, 'empty.js': new Uint8Array(0) },
    }));
    const names = ['entry.js', 'empty.js'];

    const first = await loadCachedAssets(names, cache, loadAssets);
    expect(first.sourceMaps).toEqual({ 'entry.js': compressed });
    expect(decompressSourceMap(first.sourceMaps['entry.js']!)).toBe(rawMap);
    expect(cache.sourceMaps.get('empty.js')).toBe('');

    const second = await loadCachedAssets(names, cache, loadAssets);
    expect(loadAssets).toHaveBeenNthCalledWith(2, names, []);
    expect(second.sourceMaps).toEqual({ 'entry.js': compressed });
  });

  it('shares one byte budget across cache namespaces', () => {
    const workerCache = new WorkerCache(150);
    const assets = createWorkerAssetCache(workerCache).assetFiles;
    const compilation = workerCache.namespace<string>('compilation', (value) =>
      Buffer.byteLength(value),
    );
    assets.set('asset', '1234');

    compilation.set('setup', '1234');

    expect(assets.get('asset')).toBeUndefined();
    expect(compilation.get('setup')).toBe('1234');
  });
});

it('reads bundled assets and their source maps from disk without requesting bytes from the host', async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(join(tmpdir(), 'rstest-worker-assets-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const external = join(directory, 'external.js');
  const externalMapPath = join(directory, 'external.js.map');
  const inline = join(directory, 'inline.js');
  const noMap = join(directory, 'plain.js');
  const inlineMap = '{"version":3,"sources":["inline.ts"]}';
  const externalMap = '{"version":3,"sources":["external.ts"]}';
  const inlineBundle = `//# sourceMappingURL=data:application/json;base64,${Buffer.from(inlineMap).toString('base64')}`;

  await Promise.all([
    writeFile(external, 'external bundle'),
    writeFile(externalMapPath, externalMap),
    writeFile(inline, inlineBundle),
    writeFile(noMap, 'plain bundle'),
  ]);

  const getAssetsByEntry = rs.fn();
  const assets = await loadTaskAssets(
    {
      assetNames: [external, inline, noMap],
      diskSourceMapPaths: {
        [external]: externalMapPath,
        [inline]: inline,
        [noMap]: noMap,
      },
      context: { pool: 'forks' },
    },
    undefined,
    { getAssetsByEntry },
  );

  expect(getAssetsByEntry).not.toHaveBeenCalled();
  expect(assets).toEqual({
    assetFiles: {
      [external]: Buffer.from('external bundle'),
      [inline]: Buffer.from(inlineBundle),
      [noMap]: Buffer.from('plain bundle'),
    },
    sourceMaps: { [external]: externalMap, [inline]: inlineMap },
  });
});

it('requests only the assets that a reused worker does not have', async () => {
  const getAssetsByEntry = rs.fn(
    async (names: string[] = [], _mapNames?: string[]) => ({
      assetFiles: Object.fromEntries(
        names.map((name) => [name, `code ${name}`]),
      ),
      sourceMaps: Object.fromEntries(
        names.map((name) => [name, `map ${name}`]),
      ),
    }),
  );
  const load = (assetNames: string[]) =>
    loadTaskAssets(
      { assetNames, context: { pool: 'forks', workerCacheLimit: 4096 } },
      undefined,
      { getAssetsByEntry },
    );

  await load(['vendor.js', 'first.js']);
  const second = await load(['vendor.js', 'second.js']);

  expect(getAssetsByEntry).toHaveBeenNthCalledWith(
    2,
    ['second.js'],
    ['second.js'],
  );
  expect(second).toEqual({
    assetFiles: {
      'vendor.js': 'code vendor.js',
      'second.js': 'code second.js',
    },
    sourceMaps: { 'vendor.js': 'map vendor.js', 'second.js': 'map second.js' },
  });
});

it('fetches an entry again once the loader drops it, keeping the missing source map sentinel', async () => {
  const getAssetsByEntry = rs.fn(async () => ({
    assetFiles: { 'entry.js': 'entry' },
    sourceMaps: {},
  }));
  const load = (loaded: Record<string, string>) =>
    loadTaskAssets(
      {
        assetNames: ['entry.js'],
        context: { pool: 'threads', workerCacheLimit: 1024 },
      },
      undefined,
      { getAssetsByEntry },
      loaded,
    );

  await load({});
  await load({ 'entry.js': 'entry' });
  expect(getAssetsByEntry).toHaveBeenCalledTimes(1);

  await load({});
  expect(getAssetsByEntry).toHaveBeenCalledTimes(2);
  expect(getAssetsByEntry).toHaveBeenLastCalledWith(['entry.js'], []);
});
