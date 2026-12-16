import { describe, expect, it } from '@rstest/core';
import {
  decodeCommandArgs,
  decodeCommandValue,
  encodeCommandArgs,
  encodeCommandValue,
  readCommandLocatorIr,
} from '../src/commandCodec';
import type { BrowserLocatorIR } from '../src/rpcProtocol';

const jsonRoundTrip = <T>(value: T): T =>
  JSON.parse(JSON.stringify(value)) as T;

describe('browser command wire codec', () => {
  it('preserves undefined argument positions and object properties across JSON', () => {
    const encodedArgs = encodeCommandArgs([
      1,
      undefined,
      'middle',
      undefined,
      { a: undefined, b: 2 },
    ]);
    const decoded = decodeCommandArgs(jsonRoundTrip(encodedArgs));

    expect(decoded).toHaveLength(5);
    expect(decoded[0]).toBe(1);
    expect(decoded[1]).toBeUndefined();
    expect(decoded[2]).toBe('middle');
    expect(decoded[3]).toBeUndefined();
    expect(decoded[4]).toEqual({ a: undefined, b: 2 });
    expect('a' in (decoded[4] as Record<string, unknown>)).toBe(true);

    const decodedUndefined = decodeCommandValue(
      jsonRoundTrip(encodeCommandValue(undefined)),
    );
    expect(decodedUndefined).toBeUndefined();
  });

  it('round-trips Buffer and Uint8Array payloads as Uint8Array including large buffers', () => {
    const empty = Buffer.alloc(0);
    const allBytes = Buffer.from(
      Array.from({ length: 256 }, (_, index) => index),
    );
    const large = new Uint8Array(100_000);
    for (let i = 0; i < large.length; i++) {
      large[i] = i % 251;
    }

    const encoded = encodeCommandValue({
      empty,
      allBytes,
      large,
      nested: [Buffer.from([0x89, 0x50, 0x4e, 0x47])],
    });
    const decoded = decodeCommandValue(jsonRoundTrip(encoded)) as {
      empty: Uint8Array;
      allBytes: Uint8Array;
      large: Uint8Array;
      nested: Uint8Array[];
    };

    expect(decoded.empty).toBeInstanceOf(Uint8Array);
    expect(decoded.empty.byteLength).toBe(0);
    expect(decoded.allBytes).toBeInstanceOf(Uint8Array);
    expect(Array.from(decoded.allBytes)).toEqual(Array.from(allBytes));
    expect(decoded.large).toBeInstanceOf(Uint8Array);
    expect(decoded.large.byteLength).toBe(100_000);
    expect(decoded.large[99_999]).toBe(99_999 % 251);
    expect(decoded.nested[0]).toBeInstanceOf(Uint8Array);
    expect(Array.from(decoded.nested[0]!)).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  it('round-trips Rstest Locator IR directly and inside nested objects/arrays', () => {
    const fakeLocator = { __fakeLocator: true };
    const ir: BrowserLocatorIR = {
      steps: [
        { type: 'getByTestId', text: { type: 'string', value: 'chart' } },
      ],
    };

    const encoded = encodeCommandArgs([fakeLocator, { target: fakeLocator }], {
      encodeLocator: (value) => (value === fakeLocator ? ir : undefined),
    });
    const [direct, wrapped] = decodeCommandArgs(jsonRoundTrip(encoded)) as [
      unknown,
      { target: unknown },
    ];

    expect(readCommandLocatorIr(direct)).toEqual(ir);
    expect(readCommandLocatorIr(wrapped.target)).toEqual(ir);
    expect(readCommandLocatorIr({ steps: [] })).toBeUndefined();
    expect(readCommandLocatorIr(null)).toBeUndefined();
  });

  it('escapes user plain objects that contain the internal wire tag key', () => {
    const userPayload = {
      __rstest_command_wire__: 'bytes',
      base64: 'not-really-bytes',
      nested: { __rstest_command_wire__: 'undefined', keep: 1 },
    };

    const decoded = decodeCommandValue(
      jsonRoundTrip(encodeCommandValue(userPayload)),
    );
    expect(decoded).toEqual(userPayload);
  });

  it('preserves own __proto__ properties without mutating object prototypes', () => {
    const parsed = JSON.parse(
      '{"__proto__":{"polluted":1},"ok":true}',
    ) as Record<string, unknown>;
    const decoded = decodeCommandValue(
      jsonRoundTrip(encodeCommandValue(parsed)),
    ) as Record<string, unknown>;

    expect(Object.prototype.hasOwnProperty.call(decoded, '__proto__')).toBe(
      true,
    );
    expect(
      Object.getOwnPropertyDescriptor(decoded, '__proto__')?.value,
    ).toEqual({ polluted: 1 });
    expect(Object.getPrototypeOf(decoded)).toBe(Object.prototype);
    expect(decoded.polluted).toBeUndefined();
    expect(decoded.ok).toBe(true);

    const escaped = JSON.parse(
      '{"__rstest_command_wire__":"bytes","__proto__":{"nested":2}}',
    ) as Record<string, unknown>;
    const decodedEscaped = decodeCommandValue(
      jsonRoundTrip(encodeCommandValue(escaped)),
    ) as Record<string, unknown>;

    expect(
      Object.prototype.hasOwnProperty.call(decodedEscaped, '__proto__'),
    ).toBe(true);
    expect(
      Object.getOwnPropertyDescriptor(decodedEscaped, '__proto__')?.value,
    ).toEqual({ nested: 2 });
    expect(Object.getPrototypeOf(decodedEscaped)).toBe(Object.prototype);
    expect(decodedEscaped.__rstest_command_wire__).toBe('bytes');
  });

  it('supports shared DAG object references and rejects circular or non-serializable values', () => {
    const shared = { ok: true };
    const decodedShared = decodeCommandArgs(
      jsonRoundTrip(encodeCommandArgs([shared, shared])),
    );
    expect(decodedShared).toEqual([{ ok: true }, { ok: true }]);

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => encodeCommandValue(circular)).toThrow(/circular reference/);

    expect(() => encodeCommandValue(() => {})).toThrow(/function/);
    expect(() => encodeCommandValue(Symbol('s'))).toThrow(/symbol/);
    expect(() => encodeCommandValue(1n)).toThrow(/bigint/);
    expect(() => encodeCommandValue(/abc/)).toThrow(/unsupported object/);
    expect(() => encodeCommandValue(new Map())).toThrow(/unsupported object/);

    const iso = '2026-01-02T03:04:05.000Z';
    expect(
      decodeCommandValue(jsonRoundTrip(encodeCommandValue(new Date(iso)))),
    ).toBe(iso);
  });
});
