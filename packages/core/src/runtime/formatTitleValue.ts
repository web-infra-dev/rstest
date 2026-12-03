// Bounded guardrails for parameterized test titles (`test.each`, `test.for`,
// `describe.each`, `describe.for`). Keeps normal titles intact while preventing
// exponential DAG expansion, wide-object getter side effects, and giant outputs.
const MAX_TITLE_VALUE_LENGTH = 500;
const MAX_DEPTH = 2;
const MAX_ITEMS = 20;
const MAX_STEPS = 256;

const REACT_ELEMENT = Symbol.for('react.element');
const REACT_TRANSITIONAL_ELEMENT = Symbol.for('react.transitional.element');
const CIRCULAR_SIGNAL = Symbol('circular');
const BUDGET_SIGNAL = Symbol('budget');
const DOM_NODE_CTOR_RE =
  /^(?:(?:HTML|SVG)\w*)?Element$|^Text$|^Comment$|^DocumentFragment$/;

const OMITTED_ERROR_KEYS = new Set([
  'name',
  'message',
  'stack',
  'cause',
  'line',
  'column',
  'fileName',
  'lineNumber',
  'columnNumber',
  'number',
  'description',
  'sourceURL',
]);

function truncateString(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let end = limit - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `${text.slice(0, end)}…`;
}

function formatStringLiteral(text: string, maxLength: number): string {
  const bodyLimit = Math.max(1, maxLength - 2);
  const sliced = text.length > bodyLimit ? text.slice(0, bodyLimit + 1) : text;
  const escaped = JSON.stringify(sliced)
    .slice(1, -1)
    .replace(/\\(["\\])/g, (m, ch) => (ch === '"' ? '"' : m))
    .replace(/'/g, "\\'");
  if (text.length <= bodyLimit && escaped.length <= bodyLimit) {
    return `'${escaped}'`;
  }
  let end = Math.min(escaped.length, bodyLimit - 1);
  let backslashes = 0;
  while (
    end - 1 - backslashes >= 0 &&
    escaped[end - 1 - backslashes] === '\\'
  ) {
    backslashes++;
  }
  if (backslashes % 2 === 1) end--;
  const last = escaped.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `'${escaped.slice(0, end)}…'`;
}

function usesObjectToString(value: object): boolean {
  try {
    const method = (value as { toString?: unknown }).toString;
    if (typeof method !== 'function' || method === Object.prototype.toString) {
      return true;
    }
    let proto = Object.getPrototypeOf(value);
    for (let depth = 0; proto && depth < MAX_STEPS; depth++) {
      const parent = Object.getPrototypeOf(proto);
      if (parent === null) return method === proto.toString;
      proto = parent;
    }
    return false;
  } catch {
    return true;
  }
}

interface NodeBufferLike extends Uint8Array {
  toString(encoding?: string, start?: number, end?: number): string;
  toJSON?: unknown;
}

interface NodeBufferCtor {
  isBuffer(value: unknown): value is NodeBufferLike;
  prototype: { toString: unknown; toJSON: unknown };
}

function getBufferCtor(): NodeBufferCtor | undefined {
  const ctor = (globalThis as { Buffer?: NodeBufferCtor }).Buffer;
  return typeof ctor?.isBuffer === 'function' ? ctor : undefined;
}

function isTypedArray(value: object): value is ArrayLike<number | bigint> {
  return ArrayBuffer.isView(value) && 'length' in value;
}

// null means the chain ended; undefined means deeper methods are unknown.
function findInPrototypeChain(
  current: object | null,
  matches: (proto: object) => boolean,
): object | null | undefined {
  for (let depth = 0; current && depth < MAX_STEPS; depth++) {
    if (matches(current)) return current;
    current = Object.getPrototypeOf(current);
  }
  return current === null ? null : undefined;
}

function findPropertyOwner(obj: object, prop: PropertyKey) {
  return findInPrototypeChain(obj, (proto) => Object.hasOwn(proto, prop));
}

function usesDefaultArrayStringification(value: unknown[]): boolean {
  try {
    const toStringOwner = findPropertyOwner(value, 'toString');
    // An unknown method may be the native join; keep the preview bounded.
    if (toStringOwner === undefined) return true;
    return (
      toStringOwner !== null &&
      Array.isArray(toStringOwner) &&
      findPropertyOwner(value, 'join') === toStringOwner
    );
  } catch {
    return false;
  }
}

function usesDefaultTypedArrayStringification(value: object): boolean {
  try {
    const toStringOwner = findPropertyOwner(value, 'toString');
    if (toStringOwner === undefined) return true;
    if (!toStringOwner || findPropertyOwner(value, 'join') !== toStringOwner) {
      return false;
    }
    const proto = Object.getPrototypeOf(toStringOwner);
    if (!proto || Object.getPrototypeOf(proto) !== null) return false;
    const ctor = Object.getOwnPropertyDescriptor(
      toStringOwner,
      'constructor',
    )?.value;
    return typeof ctor === 'function' && ctor.name === 'TypedArray';
  } catch {
    return false;
  }
}

function formatBoundedBuffer(value: object): string | undefined {
  const BufferCtor = getBufferCtor();
  if (!BufferCtor?.isBuffer(value)) return undefined;
  try {
    if (value.toString !== BufferCtor.prototype.toString) {
      return undefined;
    }
    // UTF-8 uses at most 3 bytes per UTF-16 code unit (BMP) and 2 bytes per
    // code unit for 4-byte supplementary characters, so (limit + 1) * 3 bytes
    // always contains enough decoded code units before any split trailing byte.
    const maxBytes = (MAX_TITLE_VALUE_LENGTH + 1) * 3;
    const text =
      value.byteLength > maxBytes
        ? value.toString('utf8', 0, maxBytes)
        : value.toString('utf8');
    return truncateString(text, MAX_TITLE_VALUE_LENGTH);
  } catch {
    return undefined;
  }
}

function unboxJsonPrimitive(value: object): unknown {
  // Check prototype constructors (same-realm, cross-realm VM, and subclasses)
  // without reading Symbol.toStringTag or invoking arbitrary getters, then
  // verify the native internal slot via *.prototype.valueOf so Proxies and
  // fake subclasses stay objects just like JSON.stringify.
  let proto = Object.getPrototypeOf(value);
  for (let depth = 0; proto && depth < MAX_STEPS; depth++) {
    const parent = Object.getPrototypeOf(proto);
    if (parent === null) break;
    const ctor = Object.getOwnPropertyDescriptor(proto, 'constructor')?.value;
    const name = typeof ctor === 'function' ? ctor.name : '';
    if (name === 'Number') {
      try {
        Number.prototype.valueOf.call(value);
        return Number(value);
      } catch {
        return value;
      }
    }
    if (name === 'String') {
      try {
        String.prototype.valueOf.call(value);
        return String(value);
      } catch {
        return value;
      }
    }
    if (name === 'Boolean') {
      try {
        return Boolean.prototype.valueOf.call(value);
      } catch {
        return value;
      }
    }
    if (name === 'BigInt') {
      try {
        return BigInt.prototype.valueOf.call(value);
      } catch {
        return value;
      }
    }
    proto = parent;
  }
  return value;
}

function formatBoundedValue(root: unknown): string {
  let chars = MAX_TITLE_VALUE_LENGTH;
  let steps = MAX_STEPS;
  const seen = new Set<object>();

  const keyText = (key: PropertyKey) =>
    typeof key === 'string'
      ? /^[A-Z_$][\w$]*$/i.test(key)
        ? key
        : formatStringLiteral(key, Math.min(chars, 80))
      : `[${truncateString(String(key), 64)}]`;

  const descValue = (desc: PropertyDescriptor, depth: number) =>
    'value' in desc
      ? visit(desc.value, depth + 1)
      : desc.get
        ? desc.set
          ? '[Getter/Setter]'
          : '[Getter]'
        : '[Setter]';

  const ctorName = (obj: object) => {
    try {
      const proto = Object.getPrototypeOf(obj);
      if (!proto || Object.getPrototypeOf(proto) === null) return '';
      const ctor = proto.constructor;
      return typeof ctor === 'function' && ctor.name && ctor.name !== 'Object'
        ? ctor.name
        : '';
    } catch {
      return '';
    }
  };

  const formatList = (
    prefix: string,
    open: string,
    close: string,
    items: Iterable<() => string>,
  ) => {
    const parts: string[] = [];
    let truncated = false;
    chars -= prefix.length + open.length + close.length;
    try {
      const iter = items[Symbol.iterator]();
      while (true) {
        if (parts.length >= MAX_ITEMS || steps <= 0 || chars <= 4) {
          if (!iter.next().done) truncated = true;
          break;
        }
        const next = iter.next();
        if (next.done) break;
        const before = chars;
        const item = next.value();
        const childSpent = before - chars;
        const sepCost = parts.length > 0 ? 2 : 0;
        chars -= Math.max(0, item.length + sepCost - childSpent);
        parts.push(item);
      }
    } catch {
      truncated = true;
    }
    if (truncated) parts.push('…');
    return parts.length
      ? `${prefix}${open} ${parts.join(', ')} ${close}`
      : `${prefix}${open}${close}`;
  };

  const formatProps = (
    obj: object,
    prefix: string,
    depth: number,
    omitted?: Set<string>,
  ) => {
    let keys: PropertyKey[];
    try {
      keys = Reflect.ownKeys(obj);
    } catch {
      return `${prefix}{ … }`;
    }
    function* entries(): Iterable<() => string> {
      for (const key of keys) {
        if (omitted && typeof key === 'string' && omitted.has(key)) continue;
        if (steps <= 0) {
          yield () => '…';
          return;
        }
        steps--;
        const desc = Object.getOwnPropertyDescriptor(obj, key);
        if (!desc?.enumerable) continue;
        yield () => `${keyText(key)}: ${descValue(desc, depth)}`;
      }
    }
    return formatList(prefix, '{', '}', entries());
  };

  const isDomNode = (obj: object): boolean => {
    const nodePrototype = typeof Node === 'function' ? Node.prototype : null;
    const ownNodeType = Object.getOwnPropertyDescriptor(obj, 'nodeType');
    const checkName = !ownNodeType || 'value' in ownNodeType;
    return Boolean(
      findInPrototypeChain(Object.getPrototypeOf(obj), (proto) => {
        if (proto === nodePrototype) return true;
        if (!checkName) return false;
        const ctor = Object.getOwnPropertyDescriptor(
          proto,
          'constructor',
        )?.value;
        return (
          typeof ctor === 'function' &&
          (ctor.name === 'Node' || DOM_NODE_CTOR_RE.test(ctor.name)) &&
          Object.getPrototypeOf(proto) !== null
        );
      }),
    );
  };

  const formatSpecial = (obj: object): string | null => {
    try {
      const reactTag = Object.getOwnPropertyDescriptor(obj, '$$typeof')?.value;
      if (
        reactTag === REACT_ELEMENT ||
        reactTag === REACT_TRANSITIONAL_ELEMENT
      ) {
        const type = Object.getOwnPropertyDescriptor(obj, 'type')?.value;
        const name =
          typeof type === 'string'
            ? type
            : typeof type === 'function'
              ? (type as { displayName?: string }).displayName ||
                type.name ||
                'Component'
              : 'Element';
        return `<${truncateString(name, 64)} … />`;
      }
      if (!isDomNode(obj)) return null;
      const node = obj as {
        nodeType?: unknown;
        tagName?: unknown;
        nodeValue?: unknown;
        childNodes?: { length: number };
        attributes?: { length: number };
      };
      const nodeType = node.nodeType;
      if (nodeType === 1 && typeof node.tagName === 'string') {
        const tag = node.tagName.toLowerCase();
        return node.childNodes?.length || node.attributes?.length
          ? `<${tag} … />`
          : `<${tag} />`;
      }
      if (nodeType === 3) {
        return truncateString(String(node.nodeValue ?? ''), Math.max(1, chars));
      }
      if (nodeType === 8) {
        return `<!--${truncateString(String(node.nodeValue ?? ''), Math.max(1, chars - 7))}-->`;
      }
      if (nodeType === 11) {
        return node.childNodes?.length
          ? '<DocumentFragment … />'
          : '<DocumentFragment />';
      }
    } catch {
      return null;
    }
    return null;
  };

  const visit = (value: unknown, depth: number): string => {
    if (steps <= 0 || chars <= 0) return '…';
    steps--;
    if (value === null || value === undefined) return String(value);
    if (typeof value === 'boolean') return String(value);
    if (typeof value === 'number') {
      return Object.is(value, -0) ? '-0' : String(value);
    }
    if (typeof value === 'bigint') {
      return `${truncateString(value.toString(), Math.max(2, chars - 1))}n`;
    }
    if (typeof value === 'string') {
      return formatStringLiteral(value, Math.max(4, chars));
    }
    if (typeof value === 'symbol') {
      return truncateString(value.toString(), Math.max(4, chars));
    }
    if (typeof value === 'function') {
      return value.name
        ? `[Function: ${truncateString(value.name, 64)}]`
        : '[Function]';
    }

    if (typeof value !== 'object') return String(value);

    const obj = value;
    if (seen.has(obj)) return '[Circular]';
    const special = formatSpecial(obj);
    if (special !== null) return special;

    let tag = '[object Object]';
    try {
      const ownTagDesc = Object.getOwnPropertyDescriptor(
        obj,
        Symbol.toStringTag,
      );
      if (!ownTagDesc || 'value' in ownTagDesc) {
        tag = Object.prototype.toString.call(obj);
      }
    } catch {
      // Proxy getOwnPropertyDescriptor / toStringTag trap may throw.
    }

    try {
      if (tag === '[object Date]') {
        const t = Date.prototype.getTime.call(obj);
        return Number.isNaN(t)
          ? 'Invalid Date'
          : Date.prototype.toISOString.call(obj);
      }
      if (tag === '[object RegExp]') {
        return truncateString(
          RegExp.prototype.toString.call(obj),
          Math.max(4, chars),
        );
      }
      if (tag === '[object Number]') {
        const n = Number.prototype.valueOf.call(obj);
        return `[Number: ${Object.is(n, -0) ? '-0' : String(n)}]`;
      }
      if (tag === '[object Boolean]') {
        return `[Boolean: ${String(Boolean.prototype.valueOf.call(obj))}]`;
      }
      if (tag === '[object BigInt]') {
        return `[BigInt: ${truncateString(BigInt.prototype.valueOf.call(obj).toString(), Math.max(2, chars - 10))}n]`;
      }
      if (tag === '[object String]') {
        return `[String: ${formatStringLiteral(String.prototype.valueOf.call(obj), Math.max(4, chars - 10))}]`;
      }
      if (tag === '[object URL]' && typeof URL === 'function') {
        return `URL ${formatStringLiteral(URL.prototype.toString.call(obj), Math.max(4, chars - 4))}`;
      }
    } catch {
      // Forged Symbol.toStringTag on a non-native object; fall through to properties.
    }
    if (
      tag === '[object Promise]' ||
      tag === '[object WeakMap]' ||
      tag === '[object WeakSet]'
    ) {
      return `${tag.slice(8, -1)}{…}`;
    }
    if (depth > MAX_DEPTH) {
      return `[${ctorName(obj) || tag.slice(8, -1) || 'Object'}]`;
    }

    seen.add(obj);
    try {
      let isError = tag === '[object Error]';
      if (!isError) {
        try {
          isError = Boolean(
            findInPrototypeChain(
              Object.getPrototypeOf(obj),
              (proto) => proto === Error.prototype,
            ),
          );
        } catch {
          // Proxy getPrototypeOf trap may throw.
        }
      }
      if (isError) {
        let name = 'Error';
        let msg = '';
        try {
          const err = obj as { name?: unknown; message?: unknown };
          if (err.name) name = truncateString(String(err.name), 64);
          if (err.message) {
            msg = `: ${truncateString(String(err.message), Math.max(4, chars - name.length - 2))}`;
          }
        } catch {
          // Ignore hostile name/message getters on Error-tagged objects.
        }
        const extra = formatProps(obj, '', depth, OMITTED_ERROR_KEYS);
        return extra === '{}' ? `${name}${msg}` : `${name}${msg} ${extra}`;
      }

      if (isTypedArray(obj)) {
        const view = obj;
        const BufferCtor = getBufferCtor();
        const name = BufferCtor?.isBuffer(obj)
          ? 'Buffer'
          : ctorName(obj) || tag.slice(8, -1);
        function* items(): Iterable<() => string> {
          for (let i = 0; i < view.length; i++) {
            yield () => {
              steps--;
              const raw = view[i]!;
              return typeof raw === 'bigint' ? `${raw}n` : String(raw);
            };
          }
        }
        return formatList(name, '[', ']', items());
      }

      if (Array.isArray(obj)) {
        const arr = obj;
        function* items(): Iterable<() => string> {
          for (let i = 0; i < arr.length; i++) {
            yield () => {
              steps--;
              const desc = Object.getOwnPropertyDescriptor(arr, i);
              return desc ? descValue(desc, depth) : '';
            };
          }
          try {
            for (const key of Reflect.ownKeys(arr)) {
              if (
                key === 'length' ||
                (typeof key === 'string' && /^(?:0|[1-9]\d*)$/.test(key))
              ) {
                continue;
              }
              if (steps <= 0) {
                yield () => '…';
                return;
              }
              steps--;
              const desc = Object.getOwnPropertyDescriptor(arr, key);
              if (!desc?.enumerable) continue;
              yield () => `${keyText(key)}: ${descValue(desc, depth)}`;
            }
          } catch {
            // Ignore proxy ownKeys errors after indexed items are formatted.
          }
        }
        return formatList('', '[', ']', items());
      }

      if (tag === '[object Map]' || tag === '[object URLSearchParams]') {
        const prefix = tag === '[object Map]' ? 'Map' : 'URLSearchParams ';
        function* entries(): Iterable<() => string> {
          for (const [k, v] of obj as Iterable<[unknown, unknown]>) {
            yield () => `${visit(k, depth + 1)} => ${visit(v, depth + 1)}`;
          }
        }
        return formatList(prefix, '{', '}', entries());
      }

      if (tag === '[object Set]') {
        function* items(): Iterable<() => string> {
          for (const item of obj as Iterable<unknown>) {
            yield () => visit(item, depth + 1);
          }
        }
        return formatList('Set', '{', '}', items());
      }

      if (tag === '[object Headers]' || tag === '[object FormData]') {
        const prefix = `${tag.slice(8, -1)} `;
        function* entries(): Iterable<() => string> {
          for (const [k, v] of obj as Iterable<[unknown, unknown]>) {
            yield () => {
              steps--;
              const text =
                typeof v === 'string'
                  ? v
                  : String((v as { name?: unknown })?.name ?? v);
              return `${keyText(String(k))}: ${formatStringLiteral(text, Math.max(4, chars))}`;
            };
          }
        }
        return formatList(prefix, '{', '}', entries());
      }

      const name = ctorName(obj);
      return formatProps(obj, name ? `${name} ` : '', depth);
    } finally {
      seen.delete(obj);
    }
  };

  return truncateString(visit(root, 0), MAX_TITLE_VALUE_LENGTH);
}

function joinBoundedArray(root: unknown[]): string | undefined {
  let chars = MAX_TITLE_VALUE_LENGTH;
  let steps = MAX_STEPS;
  const seen = new Set<object>();

  const walk = (array: unknown[]): string | undefined => {
    // Array#join coerces nested values, while the title calls the root's toString directly.
    if (
      seen.has(array) ||
      (array !== root &&
        (Symbol.toPrimitive in array ||
          !usesDefaultArrayStringification(array)))
    ) {
      return undefined;
    }
    seen.add(array);
    try {
      const parts: string[] = [];
      for (let i = 0; i < array.length; i++) {
        if (--steps < 0 || chars < 0) return undefined;
        const desc = Object.getOwnPropertyDescriptor(array, i);
        if (desc ? !('value' in desc) : i in array) return undefined;
        const item = desc?.value;
        if (i > 0) {
          parts.push(',');
          if (--chars < 0) return undefined;
        }
        if (item == null) continue;
        if (Array.isArray(item)) {
          const nested = walk(item);
          if (nested === undefined) return undefined;
          parts.push(nested);
          continue;
        }
        if (
          typeof item === 'object' ||
          typeof item === 'function' ||
          typeof item === 'symbol'
        ) {
          return undefined;
        }
        const str = String(item);
        chars -= str.length;
        if (chars < 0) return undefined;
        parts.push(str);
      }
      return parts.join('');
    } catch {
      return undefined;
    } finally {
      seen.delete(array);
    }
  };

  return walk(root);
}

function joinBoundedTypedArray(view: ArrayLike<number | bigint>): string {
  let out = '';
  for (let i = 0; i < view.length; i++) {
    const part = i > 0 ? `,${view[i]}` : String(view[i]);
    if (out.length + part.length > MAX_TITLE_VALUE_LENGTH) {
      return truncateString(out + part, MAX_TITLE_VALUE_LENGTH);
    }
    out += part;
  }
  return out;
}

function formatBoundedJson(value: unknown): string {
  let out = '';
  let steps = MAX_STEPS;
  let remainingKeyChecks = MAX_STEPS;
  const seen = new Set<object>();

  const push = (chunk: string) => {
    out += chunk;
    if (out.length > MAX_TITLE_VALUE_LENGTH) throw BUDGET_SIGNAL;
  };

  const pushString = (text: string) => {
    const remaining = MAX_TITLE_VALUE_LENGTH - out.length;
    push(JSON.stringify(text.slice(0, remaining + 1)));
  };

  const unwrap = (input: unknown, key: string): unknown => {
    if (
      input !== null &&
      (typeof input === 'object' ||
        typeof input === 'function' ||
        typeof input === 'bigint')
    ) {
      const BufferCtor = getBufferCtor();
      if (
        BufferCtor?.isBuffer(input) &&
        input.byteLength > MAX_STEPS &&
        input.toJSON === BufferCtor.prototype.toJSON
      ) {
        return {
          type: 'Buffer',
          data: Array.from(input.subarray(0, MAX_STEPS + 1)),
        };
      }
      const toJSON = (input as { toJSON?: unknown }).toJSON;
      if (typeof toJSON === 'function') {
        input = toJSON.call(input, key);
      }
    }
    if (input !== null && typeof input === 'object') {
      input = unboxJsonPrimitive(input);
    }
    return input;
  };

  const write = (input: unknown): boolean => {
    if (--steps < 0) throw BUDGET_SIGNAL;
    if (
      input === undefined ||
      typeof input === 'function' ||
      typeof input === 'symbol'
    ) {
      return false;
    }
    if (input === null || typeof input === 'boolean') {
      push(String(input));
      return true;
    }
    if (typeof input === 'number') {
      push(Number.isFinite(input) ? String(input) : 'null');
      return true;
    }
    if (typeof input === 'string') {
      pushString(input);
      return true;
    }
    if (typeof input === 'bigint') {
      throw new TypeError('Do not know how to serialize a BigInt');
    }

    if (seen.has(input)) throw CIRCULAR_SIGNAL;
    seen.add(input);
    try {
      if (Array.isArray(input)) {
        push('[');
        const length = input.length;
        for (let i = 0; i < length; i++) {
          if (i > 0) push(',');
          if (!write(unwrap(input[i], String(i)))) push('null');
        }
        push(']');
        return true;
      }
      push('{');
      // Snapshot enumerability before getters run. If the keys cannot all fit,
      // leave room to inspect nested values in the prefix we actually serialize.
      const keys = Object.getOwnPropertyNames(input);
      const enumerableKeys: string[] = [];
      const truncated = keys.length > remainingKeyChecks;
      for (const key of keys) {
        if (truncated && remainingKeyChecks <= enumerableKeys.length) break;
        remainingKeyChecks--;
        if (Object.prototype.propertyIsEnumerable.call(input, key)) {
          enumerableKeys.push(key);
        }
      }
      let wroteAny = false;
      for (const prop of enumerableKeys) {
        if (--steps < 0) throw BUDGET_SIGNAL;
        const val = unwrap((input as Record<string, unknown>)[prop], prop);
        if (
          val === undefined ||
          typeof val === 'function' ||
          typeof val === 'symbol'
        ) {
          continue;
        }
        if (wroteAny) push(',');
        pushString(prop);
        push(':');
        write(val);
        wroteAny = true;
      }
      if (truncated) throw BUDGET_SIGNAL;
      push('}');
      return true;
    } finally {
      seen.delete(input);
    }
  };

  try {
    return write(unwrap(value, '')) ? out : 'undefined';
  } catch (error) {
    if (error === BUDGET_SIGNAL) {
      return truncateString(`${out}…`, MAX_TITLE_VALUE_LENGTH);
    }
    return '[Circular]';
  }
}

export function formatTitleValue(specifier: string, value: unknown): string {
  switch (specifier) {
    case '%c':
      return '';
    case '%d':
      return typeof value === 'bigint'
        ? `${truncateString(value.toString(), MAX_TITLE_VALUE_LENGTH - 1)}n`
        : String(Number(value));
    case '%i':
      return typeof value === 'bigint'
        ? `${truncateString(value.toString(), MAX_TITLE_VALUE_LENGTH - 1)}n`
        : String(Number.parseInt(String(value), 10));
    case '%f':
      return String(Number.parseFloat(String(value)));
    case '%j':
      return formatBoundedJson(value);
    case '%o':
    case '%O':
      return formatBoundedValue(value);
    case '$':
    case '%s': {
      if (value === null || value === undefined) return String(value);
      if (typeof value === 'string') {
        return truncateString(value, MAX_TITLE_VALUE_LENGTH);
      }
      if (typeof value === 'bigint') {
        const text = truncateString(
          value.toString(),
          MAX_TITLE_VALUE_LENGTH - 1,
        );
        return specifier === '%s' ? `${text}n` : text;
      }
      if (typeof value === 'number') {
        return specifier === '%s' && Object.is(value, -0)
          ? '-0'
          : String(value);
      }
      if (typeof value !== 'object') {
        return truncateString(String(value), MAX_TITLE_VALUE_LENGTH);
      }
      if (Array.isArray(value)) {
        if (usesDefaultArrayStringification(value)) {
          return joinBoundedArray(value) ?? formatBoundedValue(value);
        }
      } else if (isTypedArray(value)) {
        const bufferText = formatBoundedBuffer(value);
        if (bufferText !== undefined) return bufferText;
        if (usesDefaultTypedArrayStringification(value)) {
          return joinBoundedTypedArray(value);
        }
      } else if (specifier === '%s' && usesObjectToString(value)) {
        return formatBoundedValue(value);
      }

      let result: unknown;
      try {
        result = value.toString();
      } catch {
        return formatBoundedValue(value);
      }
      if (
        (result !== null && typeof result === 'object') ||
        typeof result === 'function'
      ) {
        return formatBoundedValue(value);
      }
      // Named fields accept a Symbol result via String(); %s uses implicit string conversion.
      return truncateString(
        specifier === '$' ? String(result) : `${result}`,
        MAX_TITLE_VALUE_LENGTH,
      );
    }
    default:
      return truncateString(String(value ?? ''), MAX_TITLE_VALUE_LENGTH);
  }
}
