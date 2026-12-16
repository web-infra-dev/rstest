import type { BrowserLocatorIR } from './rpcProtocol';

const COMMAND_WIRE_TAG = '__rstest_command_wire__';
const BASE64_CHUNK_SIZE = 0x8000;

type CommandWireEnvelope =
  | { [COMMAND_WIRE_TAG]: 'undefined' }
  | { [COMMAND_WIRE_TAG]: 'bytes'; base64: string }
  | { [COMMAND_WIRE_TAG]: 'locator'; ir: BrowserLocatorIR }
  | { [COMMAND_WIRE_TAG]: 'escaped'; value: Record<string, unknown> };

const hostLocatorRegistry = new WeakMap<object, BrowserLocatorIR>();

const isCrossRealmPlainObject = (
  value: unknown,
): value is Record<string, unknown> => {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto === null) {
    return true;
  }
  return (
    Object.getPrototypeOf(proto) === null &&
    proto.constructor?.name === 'Object'
  );
};

const isUint8ArrayView = (value: unknown): value is Uint8Array =>
  ArrayBuffer.isView(value) &&
  Object.prototype.toString.call(value) === '[object Uint8Array]';

const hasOwn = (obj: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(obj, key);

const setOwnDataProperty = (
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void => {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    return;
  }
  target[key] = value;
};

const encodeBytesToBase64 = (bytes: Uint8Array): string => {
  const nativeToBase64 = (bytes as Uint8Array & { toBase64?: () => string })
    .toBase64;
  if (typeof nativeToBase64 === 'function') {
    return nativeToBase64.call(bytes);
  }
  if (typeof globalThis.Buffer === 'function') {
    return globalThis.Buffer.from(
      bytes.buffer,
      bytes.byteOffset,
      bytes.byteLength,
    ).toString('base64');
  }
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_SIZE) {
    const chunk = bytes.subarray(offset, offset + BASE64_CHUNK_SIZE);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
};

const decodeBase64ToBytes = (base64: string): Uint8Array => {
  const nativeFromBase64 = (
    Uint8Array as typeof Uint8Array & {
      fromBase64?: (value: string) => Uint8Array;
    }
  ).fromBase64;
  if (typeof nativeFromBase64 === 'function') {
    return nativeFromBase64(base64);
  }
  if (typeof globalThis.Buffer === 'function') {
    const buf = globalThis.Buffer.from(base64, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
};

const isWireEnvelope = (value: unknown): value is CommandWireEnvelope =>
  isCrossRealmPlainObject(value) &&
  hasOwn(value, COMMAND_WIRE_TAG) &&
  typeof value[COMMAND_WIRE_TAG] === 'string';

const isValidLocatorIr = (value: unknown): value is BrowserLocatorIR =>
  isCrossRealmPlainObject(value) && Array.isArray(value.steps);

const createHostLocatorToken = (ir: BrowserLocatorIR): object => {
  const token = Object.freeze({
    [Symbol.toStringTag]: 'RstestLocator',
  });
  hostLocatorRegistry.set(token, ir);
  return token;
};

/**
 * Extract the serialized Locator IR from an opaque token produced by
 * {@link decodeCommandValue} on the host.
 */
export const readCommandLocatorIr = (
  value: unknown,
): BrowserLocatorIR | undefined => {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  return hostLocatorRegistry.get(value);
};

export type EncodeCommandOptions = {
  encodeLocator?: (value: unknown) => BrowserLocatorIR | undefined;
};

const encodeValue = (
  value: unknown,
  options: EncodeCommandOptions,
  ancestors: Set<object>,
): unknown => {
  if (value === undefined) {
    return { [COMMAND_WIRE_TAG]: 'undefined' } satisfies CommandWireEnvelope;
  }
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (
    typeof value === 'function' ||
    typeof value === 'symbol' ||
    typeof value === 'bigint'
  ) {
    throw new TypeError(
      `Browser command payload cannot serialize ${typeof value} values.`,
    );
  }

  const locatorIr = options.encodeLocator?.(value);
  if (locatorIr) {
    return {
      [COMMAND_WIRE_TAG]: 'locator',
      ir: locatorIr,
    } satisfies CommandWireEnvelope;
  }

  if (isUint8ArrayView(value)) {
    return {
      [COMMAND_WIRE_TAG]: 'bytes',
      base64: encodeBytesToBase64(value),
    } satisfies CommandWireEnvelope;
  }

  if (typeof value !== 'object') {
    return value;
  }

  if (ancestors.has(value)) {
    throw new TypeError(
      'Browser command payload contains a circular reference.',
    );
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return Array.from(value, (item) => encodeValue(item, options, ancestors));
    }

    if (isCrossRealmPlainObject(value)) {
      const encoded: Record<string, unknown> = {};
      for (const key of Object.keys(value)) {
        setOwnDataProperty(
          encoded,
          key,
          encodeValue(value[key], options, ancestors),
        );
      }
      if (hasOwn(value, COMMAND_WIRE_TAG)) {
        return {
          [COMMAND_WIRE_TAG]: 'escaped',
          value: encoded,
        } satisfies CommandWireEnvelope;
      }
      return encoded;
    }

    const maybeToJson = (value as { toJSON?: unknown }).toJSON;
    if (typeof maybeToJson === 'function') {
      return encodeValue(maybeToJson.call(value), options, ancestors);
    }

    throw new TypeError(
      `Browser command payload cannot serialize unsupported object (${Object.prototype.toString.call(value)}).`,
    );
  } finally {
    ancestors.delete(value);
  }
};

export const encodeCommandValue = (
  value: unknown,
  options: EncodeCommandOptions = {},
): unknown => encodeValue(value, options, new Set());

export const encodeCommandArgs = (
  args: readonly unknown[],
  options: EncodeCommandOptions = {},
): unknown[] => {
  const ancestors = new Set<object>();
  return Array.from(args, (arg) => encodeValue(arg, options, ancestors));
};

const decodePlainObject = (
  obj: Record<string, unknown>,
): Record<string, unknown> => {
  const decoded: Record<string, unknown> = {};
  for (const key of Object.keys(obj)) {
    setOwnDataProperty(decoded, key, decodeCommandValue(obj[key]));
  }
  return decoded;
};

export const decodeCommandValue = (value: unknown): unknown => {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => decodeCommandValue(item));
  }

  if (isWireEnvelope(value)) {
    switch (value[COMMAND_WIRE_TAG]) {
      case 'undefined':
        return undefined;
      case 'bytes': {
        if (typeof value.base64 !== 'string') {
          throw new Error('Invalid browser command binary payload.');
        }
        return decodeBase64ToBytes(value.base64);
      }
      case 'locator': {
        if (!isValidLocatorIr(value.ir)) {
          throw new Error('Invalid browser command locator payload.');
        }
        return createHostLocatorToken(value.ir);
      }
      case 'escaped': {
        if (!isCrossRealmPlainObject(value.value)) {
          throw new Error('Invalid browser command escaped payload.');
        }
        return decodePlainObject(value.value);
      }
      default:
        throw new Error(
          `Unknown browser command wire tag: ${String(value[COMMAND_WIRE_TAG])}`,
        );
    }
  }

  if (isCrossRealmPlainObject(value)) {
    return decodePlainObject(value);
  }

  return value;
};

export const decodeCommandArgs = (args: unknown): unknown[] => {
  if (!Array.isArray(args)) {
    throw new Error('Invalid browser command arguments: expected an array.');
  }
  return args.map((arg) => decodeCommandValue(arg));
};
