import { isUtf8 } from 'node:buffer';
import { createRequire } from 'node:module';
import type { PoolWorkerKind } from '../pool/types';
import type {
  AssetFileContent,
  AssetFiles,
  SourceMapContent,
} from '../types/worker';
import { isBun } from './helper';

type BinaryAssetFileContent = Exclude<AssetFileContent, string>;

const textCache = new WeakMap<BinaryAssetFileContent, string>();

const toBuffer = (content: BinaryAssetFileContent): Buffer => {
  if ('encoding' in content) {
    return Buffer.from(content.data, 'base64');
  }
  if (Buffer.isBuffer(content)) {
    return content;
  }
  return Buffer.from(content.buffer, content.byteOffset, content.byteLength);
};

export const supportsBinaryWorkerIPC = (workerKind: PoolWorkerKind): boolean =>
  workerKind === 'threads' || workerKind === 'vmThreads' || !isBun();

export const prepareAssetFilesForIPC = (
  assetFiles: Record<string, Buffer>,
  workerKind: PoolWorkerKind,
): AssetFiles => {
  if (supportsBinaryWorkerIPC(workerKind)) {
    return assetFiles;
  }

  return Object.fromEntries(
    Object.entries(assetFiles).map(([name, content]) => [
      name,
      isUtf8(content)
        ? content.toString('utf8')
        : { encoding: 'base64', data: content.toString('base64') },
    ]),
  );
};

export const getAssetText = (assetFiles: AssetFiles, name: string): string => {
  const content = assetFiles[name]!;
  if (typeof content === 'string') {
    return content;
  }

  const cached = textCache.get(content);
  if (cached !== undefined) {
    return cached;
  }

  const text = toBuffer(content).toString('utf8');
  textCache.set(content, text);
  return text;
};

type Zlib = typeof import('node:zlib');

let cachedZlib: Zlib | undefined;

// Load `node:zlib` on first use so workers that never format a stack trace
// skip initializing it at startup.
const getZlib = (): Zlib => {
  // `createRequire` returns `any`; narrow to the Node builtin module type.
  cachedZlib ??= createRequire(import.meta.url)('node:zlib') as Zlib;
  return cachedZlib;
};

export const compressSourceMap = (source: Buffer | string): Buffer => {
  const compressed = getZlib().deflateRawSync(source, { level: 1 });
  if (compressed.buffer.byteLength === compressed.length) {
    return compressed;
  }

  // Cached maps outlive the compression call. Don't retain the full zlib
  // output chunk or clone its underlying pool into each worker thread.
  const result = Buffer.allocUnsafeSlow(compressed.length);
  result.set(compressed);
  return result;
};

// Do not memoize inflated strings: VM workers cache compressed bytes against
// `workerCacheLimit`, and retaining inflated strings would bypass that budget.
export const decompressSourceMap = (content: SourceMapContent): string =>
  typeof content === 'string'
    ? content
    : getZlib().inflateRawSync(content).toString('utf8');

export function parseInlineSourceMapStr(code: string): string | null {
  // match the inline source map comment (format may be `//# sourceMappingURL=data:...`)
  const inlineSourceMapRegex =
    /\/\/# sourceMappingURL=data:application\/json(?:;charset=utf-8)?;base64,(.+)\s*$/m;
  const match = inlineSourceMapRegex.exec(code);

  if (!match?.[1]) {
    return null;
  }

  try {
    const base64Data = match[1];
    const decodedStr = Buffer.from(base64Data, 'base64').toString('utf-8');
    return decodedStr;
  } catch {
    return null;
  }
}
