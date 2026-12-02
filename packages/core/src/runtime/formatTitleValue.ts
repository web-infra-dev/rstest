import { type NewPlugin, plugins } from '@vitest/pretty-format-v5';
import { format, stringify } from '@vitest/utils/display';
import { inspect, truncateString } from '@vitest/utils-v5/display';

// React serializers flatten children before formatting them. Use their leaf representation
// on the preview path so nested arrays are never traversed just to get the component name.
function reactTitlePlugin(plugin: NewPlugin): NewPlugin {
  return {
    test: plugin.test,
    serialize(value, config, indentation, _depth, refs, printer) {
      return plugin.serialize(
        value,
        config,
        indentation,
        config.maxDepth,
        refs,
        printer,
      );
    },
  };
}

const titlePlugins = [
  reactTitlePlugin(plugins.ReactTestComponent),
  reactTitlePlugin(plugins.ReactElement),
  plugins.DOMElement,
  plugins.DOMCollection,
  plugins.Immutable,
  plugins.AsymmetricMatcher,
];
const jsonBudgetExceeded = Symbol();
const SearchParams = globalThis.URLSearchParams;
// Boxed primitives carry their value in an internal slot that pretty-format cannot display.
const scalarPrototypes = new Set<object | null>([
  null,
  Object.prototype,
  Number.prototype,
  Boolean.prototype,
  BigInt.prototype,
  Symbol.prototype,
  String.prototype,
]);

function formatJson(value: unknown, limit: number): string {
  let remaining = limit + 1;
  function boundedValue(this: unknown, key: string, item: unknown): unknown {
    if (
      item === undefined ||
      typeof item === 'function' ||
      typeof item === 'symbol'
    ) {
      // JSON omits these object fields but keeps array slots as null.
      if (!Array.isArray(this)) return undefined;
      item = null;
    }
    // JSON visits shared children once per path. Stop before it expands the whole graph.
    if (
      --remaining < 0 ||
      key.length > limit ||
      (ArrayBuffer.isView(item) &&
        'length' in item &&
        Number(item.length) > limit)
    ) {
      throw jsonBudgetExceeded;
    }
    return typeof item === 'string' ? item.slice(0, limit + 1) : item;
  }
  try {
    const json =
      JSON.stringify(value, limit ? boundedValue : undefined) ?? 'undefined';
    return limit ? truncateString(json, limit) : json;
  } catch (error) {
    if (error === jsonBudgetExceeded) return '…';
    return limit ? truncateString('[Circular]', limit) : '[Circular]';
  }
}

function formatOriginal(specifier: string, value: unknown): string {
  switch (specifier) {
    case '$':
      return value === null ? 'null' : String(value?.toString());
    case '%d':
    case '%i':
      return typeof value === 'bigint'
        ? `${value}n`
        : String(
            specifier === '%i'
              ? Number.parseInt(String(value), 10)
              : Number(value),
          );
    case '%f':
      return String(Number.parseFloat(String(value)));
    default:
      try {
        return format(specifier, value);
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        return stringify(value, 10, { min: true });
      }
  }
}

function usesObjectToString(value: object): boolean {
  const method = value.toString;
  if (typeof method !== 'function' || method === Object.prototype.toString)
    return true;
  // The worker and test can have different Object prototypes in a VM pool.
  let proto = Object.getPrototypeOf(value);
  while (proto && Object.getPrototypeOf(proto))
    proto = Object.getPrototypeOf(proto);
  return method === proto?.toString;
}

// Keep the old spelling of flat data (including array properties) without walking a
// graph or invoking accessors. Nested objects go straight to the bounded printer.
function isSmallScalarRecord(value: object, limit: number): boolean {
  const indexed = Array.isArray(value) || ArrayBuffer.isView(value);
  const proto = Object.getPrototypeOf(value);
  if (!indexed && !scalarPrototypes.has(proto)) return false;
  if (
    (indexed || proto === String.prototype) &&
    'length' in value &&
    Number(value.length) > limit
  )
    return false;
  const keys = Reflect.ownKeys(value);
  let remaining = limit - keys.length;
  if (remaining < 0 || Object.hasOwn(value, Symbol.toStringTag)) return false;
  return keys.every((key) => {
    if (typeof key === 'string' && key.length > limit) return false;
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !('value' in desc)) return false;
    const item: unknown = desc.value;
    if (typeof item === 'string') remaining -= item.length;
    return (
      remaining >= 0 &&
      (item === null ||
        (typeof item !== 'object' && typeof item !== 'function'))
    );
  });
}

function useOriginalForObject(
  specifier: string,
  value: object,
  limit: number,
): boolean {
  try {
    if (SearchParams && value instanceof SearchParams) {
      // Native query parameters are internal slots. Keep distinct short query strings in titles.
      if (
        Object.getPrototypeOf(value) !== SearchParams.prototype ||
        Reflect.ownKeys(value).length
      )
        return false;
      for (const [key, item] of SearchParams.prototype.entries.call(value)) {
        limit -= key.length + item.length + 2;
        if (limit < 0) return false;
      }
      return true;
    }
    if (specifier === '%s' || specifier === '$') {
      if (Array.isArray(value)) {
        if (Object.hasOwn(value, 'join') || Object.hasOwn(value, 'toString'))
          return true;
      } else if (
        !ArrayBuffer.isView(value) &&
        (specifier === '$' || !usesObjectToString(value))
      ) {
        return true;
      }
    }
    return isSmallScalarRecord(value, limit);
  } catch {
    // A proxy may refuse reflection or lack the native slots of its target.
    return false;
  }
}

// Array#join expands shared children once per occurrence. Charge both the text
// and the slots visited: even a deeply nested singleton can join to an empty string.
function joinShortArray(
  row: unknown[],
  remainingChars: number,
): string | undefined {
  let remainingSlots = 128;
  function join(value: unknown): string | undefined {
    if (!Array.isArray(value)) {
      if (
        value != null &&
        (typeof value === 'object' ||
          typeof value === 'function' ||
          typeof value === 'symbol')
      )
        return;
      const text = String(value ?? '');
      remainingChars -= text.length;
      return remainingChars >= 0 ? text : undefined;
    }

    const length = value.length;
    remainingSlots -= length;
    remainingChars -= Math.max(0, length - 1);
    if (
      remainingSlots < 0 ||
      remainingChars < 0 ||
      !Array.isArray(Object.getPrototypeOf(value)) ||
      Symbol.toPrimitive in value ||
      Object.hasOwn(value, 'toString') ||
      Object.hasOwn(value, 'join')
    )
      return;

    const parts: string[] = [];
    for (let index = 0; index < length; index++) {
      const slot = Object.getOwnPropertyDescriptor(value, index);
      if (slot ? !('value' in slot) : index in value) return;
      const part = join(value[index]);
      if (part === undefined) return;
      parts.push(part);
    }
    return parts.join(',');
  }
  try {
    return join(row);
  } catch {
    // A proxy can reject inspection and still support the bounded printer.
    return undefined;
  }
}

export function formatTitleValue(
  specifier: string,
  value: unknown,
  limit: number,
): string {
  if (specifier === '%j') return formatJson(value, limit);
  if (specifier === '%s' && typeof value === 'string') return value;
  if (!limit) return formatOriginal(specifier, value);

  const inspectObject = specifier === '%o' || specifier === '%O';
  if (typeof value === 'string' && inspectObject) {
    return truncateString(
      formatOriginal(specifier, value.slice(0, limit + 1)),
      limit,
    );
  }

  if (
    value !== null &&
    typeof value === 'object' &&
    (inspectObject || specifier === '%s' || specifier === '$') &&
    !useOriginalForObject(specifier, value, limit)
  ) {
    if (specifier === '%s' && Array.isArray(value)) {
      const joined = joinShortArray(value, limit);
      if (joined !== undefined) return joined;
    }
    const result = inspect(value, {
      truncate: limit,
      // Bound the first pass, before the printer decides whether to reduce its output.
      maxDepth: 2,
      maxWidth: Math.ceil(limit / 2),
      callToJSON: false,
      // A shared graph can also contain the same very long string at every leaf.
      plugins: [
        {
          test: (item) => typeof item === 'string' && item.length > limit,
          serialize: (item: string) => format('%o', item.slice(0, limit + 1)),
        },
        ...titlePlugins,
      ],
      escapeString: true,
    });
    return truncateString(result, limit);
  }
  return truncateString(formatOriginal(specifier, value), limit);
}
