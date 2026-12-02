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
const nodeInspect = Symbol.for('nodejs.util.inspect.custom');
const chaiInspect = Symbol.for('chai/inspect');
const SearchParams = globalThis.URLSearchParams;
const simpleBuiltins = new Set([
  '[object Date]',
  '[object Boolean]',
  '[object Number]',
  '[object BigInt]',
  '[object Symbol]',
  '[object WeakMap]',
  '[object WeakSet]',
]);
const omittedErrorFields = new Set([
  'stack',
  'line',
  'column',
  'fileName',
  'lineNumber',
  'columnNumber',
  'number',
  'description',
  'cause',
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

// Inspect data descriptors before using the original formatter. Charge shared children on
// every visit, since the formatter expands them once per path. The cap also bounds recursion
// for cycles and for unusually large configured title limits.
function canFormatOriginal(
  value: object,
  limit: number,
  joiningArray: boolean,
): boolean {
  let remaining = Math.min(limit, 128);
  let remainingText = limit;
  function fits(item: unknown): boolean {
    if (--remaining < 0) return false;
    if (typeof item === 'string') {
      remainingText -= item.length;
      return remainingText >= 0;
    }
    if (item === null || typeof item !== 'object')
      return typeof item !== 'function';

    const array = Array.isArray(item) || ArrayBuffer.isView(item);
    if (array && 'length' in item && Number(item.length) > remaining)
      return false;
    if (Object.hasOwn(item, Symbol.toStringTag)) return false;
    const type = Object.prototype.toString.call(item);
    if (type === '[object Map]' || type === '[object Set]') {
      const proto = Object.getPrototypeOf(item);
      if (
        !Object.hasOwn(proto, 'forEach') ||
        !Object.hasOwn(proto, 'size') ||
        Object.hasOwn(item, 'forEach') ||
        Object.hasOwn(item, 'size')
      )
        return false;
      if (type === '[object Map]') {
        for (const [key, entry] of Map.prototype.entries.call(item)) {
          if (!fits(key) || !fits(entry)) return false;
        }
      } else {
        for (const entry of Set.prototype.values.call(item)) {
          if (!fits(entry)) return false;
        }
      }
      return true;
    }
    if (
      SearchParams &&
      item instanceof SearchParams &&
      Object.getPrototypeOf(item) === SearchParams.prototype
    ) {
      // Native params keep their entries in internal slots. A shim or an instance with
      // an inspection hook can expose arbitrary state through its own properties.
      if (Reflect.ownKeys(item).length) return false;
      for (const [key, entry] of SearchParams.prototype.entries.call(item)) {
        if (!fits(key) || !fits(entry)) return false;
      }
      return true;
    }
    if (typeof HTMLElement === 'function' && item instanceof HTMLElement) {
      if (
        item.attributes.length + item.children.length > remaining ||
        nodeInspect in item ||
        chaiInspect in item ||
        'inspect' in item
      )
        return false;
      for (const attr of item.attributes) {
        if (!fits(attr.name) || !fits(attr.value)) return false;
      }
      for (const child of item.children) {
        if (!fits(child)) return false;
      }
      return true;
    }
    const error = type === '[object Error]';
    let keys: PropertyKey[];
    if (type === '[object Arguments]') {
      const { length } = item as IArguments;
      if (length > remaining) return false;
      // The original inspector formats the indexed slots, skipping callee and the iterator.
      keys = Array.from({ length }, (_, index) => index);
    } else {
      if (type === '[object Object]') {
        const proto = Object.getPrototypeOf(item);
        if (proto !== null && proto !== Object.prototype) {
          // A foreign Object.prototype would make the old inspector print an ordinary record as a class.
          if (
            Object.getPrototypeOf(proto) === null ||
            typeof Object.getOwnPropertyDescriptor(proto, 'constructor')
              ?.value !== 'function' ||
            Object.hasOwn(item, 'constructor') ||
            'inspect' in item ||
            nodeInspect in item ||
            chaiInspect in item
          )
            return false;
          // Array#join can call inherited coercion hooks even when all own fields are plain data.
          if (joiningArray) {
            if (Symbol.toPrimitive in item) return false;
            for (
              let owner = proto;
              Object.getPrototypeOf(owner) !== null;
              owner = Object.getPrototypeOf(owner)
            ) {
              if (--remaining < 0 || Object.hasOwn(owner, 'toString'))
                return false;
            }
          }
        }
      } else if (type === '[object String]') {
        if (String.prototype.valueOf.call(item).length > limit) return false;
      } else if (!array && !error && !simpleBuiltins.has(type)) {
        return false;
      }
      keys = Reflect.ownKeys(item);
    }
    if (keys.length > remaining) return false;
    return keys.every((key) => {
      // These engine-specific fields are never read by the original Error inspector.
      if (error && typeof key === 'string' && omittedErrorFields.has(key))
        return true;
      if (typeof key === 'string' && key.length > limit) return false;
      const desc = Object.getOwnPropertyDescriptor(item, key);
      return desc && 'value' in desc && fits(desc.value);
    });
  }
  try {
    return fits(value);
  } catch {
    // A proxy can expose working collection methods without having the native internal slots.
    return false;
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
    (inspectObject || specifier === '%s' || specifier === '$')
  ) {
    if (
      !inspectObject &&
      Array.isArray(value) &&
      (Object.hasOwn(value, 'join') || Object.hasOwn(value, 'toString'))
    ) {
      return truncateString(formatOriginal(specifier, value), limit);
    }
    const array = Array.isArray(value) || ArrayBuffer.isView(value);
    const needsPreview =
      array ||
      (SearchParams && value instanceof SearchParams) ||
      (specifier !== '$' && (inspectObject || usesObjectToString(value)));
    if (
      !needsPreview ||
      canFormatOriginal(value, limit, !inspectObject && Array.isArray(value))
    )
      return truncateString(formatOriginal(specifier, value), limit);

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
