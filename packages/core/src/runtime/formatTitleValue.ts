import {
  format as prettyFormat,
  type NewPlugin,
  plugins,
} from '@vitest/pretty-format';
import { format, stringify } from '@vitest/utils/display';

function truncateString(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let end = limit - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return text.slice(0, end) + '…';
}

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

// In pretty-format v4 maxWidth applies to collections, but ordinary objects need
// their own bound. Stop before reading the next property once the preview is full.
const nativePreviewTags = new Set([
  '[object Arguments]',
  '[object ArrayBuffer]',
  '[object Date]',
  '[object Error]',
  '[object Map]',
  '[object RegExp]',
  '[object Set]',
  '[object Symbol]',
  '[object WeakMap]',
  '[object WeakSet]',
]);
const recordPreview: NewPlugin = {
  test: (value) =>
    value !== null &&
    typeof value === 'object' &&
    value !== globalThis &&
    !Array.isArray(value) &&
    !ArrayBuffer.isView(value) &&
    !nativePreviewTags.has(Object.prototype.toString.call(value)),
  serialize(
    value: Record<PropertyKey, unknown>,
    config,
    indentation,
    depth,
    refs,
    print,
  ) {
    if (refs.includes(value)) return '[Circular]';
    const ctor = Object.getPrototypeOf(value)?.constructor;
    const name = (typeof ctor === 'function' && ctor.name) || 'Object';
    if (depth >= config.maxDepth) return `[${name}]`;
    const prefix = name === 'Object' ? '' : `${name} `;
    // Fetch collections store their fields in internal slots and expose them in iteration order.
    const fields = isFetchCollection(value)
      ? fetchTitleFields(value)
      : Reflect.ownKeys(value);
    // Count omissions only when checking every key fits within the preview width.
    const countedKeys =
      Array.isArray(fields) && fields.length <= config.maxWidth
        ? fields.filter((key) =>
            Object.prototype.propertyIsEnumerable.call(value, key),
          )
        : undefined;
    const parents = [...refs, value];
    const entries: string[] = [];
    let length = prefix.length + 4;
    let truncated = false;
    for (const field of countedKeys ?? fields) {
      if (field === undefined || entries.length >= config.maxWidth) {
        truncated = true;
        break;
      }
      const key = Array.isArray(field) ? field[0] : field;
      const descriptor: PropertyDescriptor | undefined = Array.isArray(field)
        ? { value: field[1], enumerable: true }
        : Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor?.enumerable) continue;
      if (
        length + (typeof key === 'string' ? key.length : 0) + 2 >
        config.maxOutputLength
      ) {
        truncated = true;
        break;
      }
      const keyText =
        typeof key === 'string' && /^[A-Z_]\w*$/i.test(key)
          ? key
          : print(key, config, indentation, depth + 1, parents);
      const child = descriptor.value;
      let text: string;
      if ('value' in descriptor) {
        text = print(child, config, indentation, depth + 1, parents);
      } else {
        text = descriptor.get
          ? descriptor.set
            ? '[Getter/Setter]'
            : '[Getter]'
          : '[Setter]';
      }
      let entry = `${keyText}: ${text}`;
      if (
        !entries.length &&
        length + entry.length > config.maxOutputLength &&
        child &&
        typeof child === 'object'
      ) {
        entry = `${keyText}: [${Object.prototype.toString.call(child).slice(8, -1)}]`;
      }
      if (length + entry.length > config.maxOutputLength) {
        truncated = true;
        break;
      }
      entries.push(entry);
      length += entry.length + 2;
    }
    if (truncated)
      entries.push(
        countedKeys ? `…(${countedKeys.length - entries.length})` : '…',
      );
    return entries.length
      ? `${prefix}{ ${entries.join(', ')} }`
      : prefix + '{}';
  },
};

function isFetchCollection(
  value: unknown,
): value is Iterable<[string, string | File]> {
  return (
    (typeof Headers !== 'undefined' && value instanceof Headers) ||
    (typeof FormData !== 'undefined' && value instanceof FormData)
  );
}

function* fetchTitleFields(
  collection: Iterable<[string, string | File]>,
): Generator<[string, string] | undefined> {
  try {
    for (const [key, entry] of collection) {
      yield [key, typeof entry === 'string' ? entry : entry.name];
    }
  } catch {
    // A proxied collection can pass instanceof while its native iterator rejects the receiver.
    yield undefined;
  }
}

const titlePlugins: NewPlugin[] = [
  {
    test: (item) => typeof item === 'string',
    serialize: (item: string, config) =>
      format('%o', item.slice(0, config.maxOutputLength + 1)),
  },
  {
    // v4 treats newer typed arrays as records and enumerates every index.
    test: (value) => ArrayBuffer.isView(value) && 'length' in value,
    serialize(
      value: ArrayLike<unknown>,
      config,
      indentation,
      depth,
      refs,
      print,
    ) {
      const name = value.constructor.name;
      if (depth >= config.maxDepth) return `[${name}]`;
      const items = Array.prototype.slice.call(value, 0, config.maxWidth + 1);
      return `${name} ${print(items, config, indentation, depth, refs)}`;
    },
  },
  reactTitlePlugin(plugins.ReactTestComponent),
  reactTitlePlugin(plugins.ReactElement),
  {
    test: plugins.DOMElement.test,
    serialize(
      node: Element | DocumentFragment | CharacterData,
      config,
      indentation,
      depth,
      ...rest
    ) {
      let preview: object = node;
      if (node.nodeType === 3 || node.nodeType === 8) {
        preview = {
          nodeType: node.nodeType,
          data: (node.nodeValue ?? '').slice(0, config.maxOutputLength + 1),
        };
      } else if (depth < config.maxDepth) {
        // v4 copies every child and attribute before printing an element.
        const width =
          node.childNodes.length +
          ('attributes' in node
            ? node.attributes.length + (node.shadowRoot?.children.length ?? 0)
            : 0);
        if (width > config.maxWidth) depth = config.maxDepth;
      }
      return plugins.DOMElement.serialize(
        preview,
        config,
        indentation,
        depth,
        ...rest,
      );
    },
  },
  plugins.DOMCollection,
  plugins.Immutable,
  plugins.AsymmetricMatcher,
  recordPreview,
];
// v4 exposes the spacing inside compact arrays, maps and DOM nodes through
// the serializer config. Delegate the actual printing to the built-in printers.
const compactTitlePlugins: NewPlugin[] = [
  {
    test: () => true,
    serialize(value, config, indentation, depth, refs, print) {
      return print(
        value,
        { ...config, spacingOuter: ' ', plugins: titlePlugins },
        indentation,
        depth,
        refs,
      );
    },
  },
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
function canFormatOriginal(value: object, limit: number): boolean {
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
    if (
      Object.hasOwn(item, Symbol.toStringTag) ||
      Object.hasOwn(item, '$$typeof')
    )
      return false;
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
    const searchParams =
      SearchParams &&
      item instanceof SearchParams &&
      Object.getPrototypeOf(item) === SearchParams.prototype;
    // The native Node inspector groups repeated form fields according to the placeholder.
    // Browsers use the bounded entry preview so short fields stay visible there too.
    const nativeFetch =
      (type === '[object Headers]' || type === '[object FormData]') &&
      isFetchCollection(item) &&
      Object.getPrototypeOf(item) ===
        (type === '[object Headers]'
          ? Headers.prototype
          : FormData.prototype) &&
      nodeInspect in item;
    if (searchParams || nativeFetch) {
      const ownKeys = Reflect.ownKeys(item);
      if (
        ownKeys.some(
          (key) =>
            searchParams ||
            typeof key !== 'symbol' ||
            [nodeInspect, chaiInspect, Symbol.iterator].includes(key),
        )
      )
        return false;
      const entries = searchParams
        ? SearchParams.prototype.entries.call(item)
        : item;
      for (const [key, entry] of entries) {
        if (typeof entry !== 'string' || !fits(key) || !fits(entry))
          return false;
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

// Array#join expands shared children once per occurrence. Charge both the text
// and the slots visited: even a deeply nested singleton can join to an empty string.
function joinShortArray(
  row: unknown[],
  remainingChars: number,
): string | undefined {
  let remainingSlots = 128;
  const parts: (string | symbol)[] = [];
  function collect(value: unknown): boolean {
    if (!Array.isArray(value)) {
      if (value == null) return true;
      if (typeof value === 'object' || typeof value === 'function')
        return false;
      const part = typeof value === 'symbol' ? value : String(value);
      if (typeof part === 'string') remainingChars -= part.length;
      if (remainingChars < 0) return false;
      parts.push(part);
      return true;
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
      return false;

    for (let index = 0; index < length; index++) {
      const slot = Object.getOwnPropertyDescriptor(value, index);
      if (slot ? !('value' in slot) : index in value) return false;
      if (index) parts.push(',');
      if (!collect(value[index])) return false;
    }
    return true;
  }
  try {
    if (!collect(row)) return;
  } catch {
    // A proxy can reject inspection and still support the bounded printer.
    return undefined;
  }
  // Array#join itself reports a Symbol coercion error, as it does at limit zero.
  return parts.join('');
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
    if (!inspectObject && Array.isArray(value)) {
      if (Object.hasOwn(value, 'join') || Object.hasOwn(value, 'toString'))
        return truncateString(formatOriginal(specifier, value), limit);
      const joined = joinShortArray(value, limit);
      if (joined !== undefined) return joined;
    } else {
      const coerced =
        !inspectObject &&
        !ArrayBuffer.isView(value) &&
        !(SearchParams && value instanceof SearchParams) &&
        (specifier === '$' || !usesObjectToString(value));
      if (coerced || canFormatOriginal(value, limit))
        return truncateString(formatOriginal(specifier, value), limit);
    }

    const result = prettyFormat(value, {
      min: true,
      compareKeys: null,
      maxOutputLength: limit,
      maxDepth: 2,
      maxWidth: Math.ceil(limit / 2),
      callToJSON: false,
      plugins: compactTitlePlugins,
    });
    return truncateString(result, limit);
  }
  return truncateString(formatOriginal(specifier, value), limit);
}
