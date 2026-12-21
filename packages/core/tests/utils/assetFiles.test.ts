import {
  compressSourceMap,
  decompressSourceMap,
  getAssetText,
  prepareAssetFilesForIPC,
} from '../../src/utils/assetFiles';

describe('asset files', () => {
  it('keeps buffers for Node worker transports', () => {
    const content = Buffer.from([0, 0xff, 0x80, 0x41]);
    const assetFiles = { '/asset.bin': content };

    expect(prepareAssetFilesForIPC(assetFiles, 'forks')).toBe(assetFiles);
  });

  it('uses JSON-safe strings for Bun forks', () => {
    const originalBunVersion = process.versions.bun;
    process.versions.bun = originalBunVersion ?? '1.0.0';

    try {
      expect(
        prepareAssetFilesForIPC(
          {
            '/entry.js': Buffer.from('export default 1'),
            '/asset.bin': Buffer.from([0, 0xff, 0x80, 0x41]),
          },
          'forks',
        ),
      ).toEqual({
        '/entry.js': 'export default 1',
        '/asset.bin': {
          encoding: 'base64',
          data: Buffer.from([0, 0xff, 0x80, 0x41]).toString('base64'),
        },
      });
    } finally {
      if (originalBunVersion === undefined) {
        Reflect.deleteProperty(process.versions, 'bun');
      } else {
        process.versions.bun = originalBunVersion;
      }
    }
  });

  it('keeps buffers for Bun threads', () => {
    const originalBunVersion = process.versions.bun;
    process.versions.bun = originalBunVersion ?? '1.0.0';
    const assetFiles = {
      '/asset.bin': Buffer.from([0, 0xff, 0x80, 0x41]),
    };

    try {
      expect(prepareAssetFilesForIPC(assetFiles, 'threads')).toBe(assetFiles);
    } finally {
      if (originalBunVersion === undefined) {
        Reflect.deleteProperty(process.versions, 'bun');
      } else {
        process.versions.bun = originalBunVersion;
      }
    }
  });

  it('keeps buffers for Bun VM threads', () => {
    const originalBunVersion = process.versions.bun;
    process.versions.bun = originalBunVersion ?? '1.0.0';
    const assetFiles = {
      '/asset.bin': Buffer.from([0, 0xff, 0x80, 0x41]),
    };

    try {
      expect(prepareAssetFilesForIPC(assetFiles, 'vmThreads')).toBe(assetFiles);
    } finally {
      if (originalBunVersion === undefined) {
        Reflect.deleteProperty(process.versions, 'bun');
      } else {
        process.versions.bun = originalBunVersion;
      }
    }
  });

  it('normalizes thread and Bun payloads when reading asset text', () => {
    const backing = Uint8Array.from([
      1,
      2,
      ...Buffer.from('export default 2'),
      3,
    ]);
    const threadContent = backing.subarray(2, backing.length - 1);
    const assetFiles = {
      '/thread.js': threadContent,
      '/bun.js': {
        encoding: 'base64' as const,
        data: Buffer.from('export default 3').toString('base64'),
      },
      '/entry.js': Buffer.from('export default 1'),
    };

    expect(getAssetText(assetFiles, '/thread.js')).toBe('export default 2');
    expect(getAssetText(assetFiles, '/bun.js')).toBe('export default 3');
    expect(getAssetText(assetFiles, '/entry.js')).toBe('export default 1');
  });

  it('preserves canonical bytes across text reads', () => {
    const content = Buffer.from([0xff, 0x80, 0x41]);
    const assetFiles = { '/asset.bin': content };

    expect(getAssetText(assetFiles, '/asset.bin')).toBe('\ufffd\ufffdA');
    expect(assetFiles['/asset.bin']).toBe(content);
  });

  it('round-trips source maps through raw deflate', () => {
    const raw = `{"version":3,"sources":["src/中文/🧪.ts"],"mappings":"${'AAAA;'.repeat(50)}"}`;
    const compressed = compressSourceMap(raw);
    const slice = Uint8Array.from([0xde, 0xad, ...compressed, 0xef]).subarray(
      2,
      2 + compressed.byteLength,
    );

    expect(compressed.byteLength).toBeLessThan(Buffer.byteLength(raw));
    expect(compressed.buffer.byteLength).toBe(compressed.byteLength);
    expect(decompressSourceMap(compressed)).toBe(raw);
    expect(decompressSourceMap(compressSourceMap(Buffer.from(raw)))).toBe(raw);
    expect(decompressSourceMap(slice)).toBe(raw);
    expect(decompressSourceMap(raw)).toBe(raw);
  });
});
