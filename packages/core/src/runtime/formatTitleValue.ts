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
    while (proto && Object.getPrototypeOf(proto)) {
      proto = Object.getPrototypeOf(proto);
    }
    return method === proto?.toString;
  } catch {
    return true;
  }
}

function isTypedArray(value: object): value is ArrayLike<number | bigint> {
  return ArrayBuffer.isView(value) && 'length' in value;
}

function unboxJsonPrimitive(value: object): unknown {
  if (value instanceof Number) return Number(value);
  if (value instanceof String) return String(value);
  if (value instanceof Boolean) return Boolean.prototype.valueOf.call(value);
  // Cross-realm primitive wrappers (e.g. VM pool): check prototype constructor
  // without reading Symbol.toStringTag or invoking arbitrary getters.
  const proto = Object.getPrototypeOf(value);
  const ctor = proto
    ? Object.getOwnPropertyDescriptor(proto, 'constructor')?.value
    : undefined;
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
    items: Iterable<string>,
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
        const before = chars;
        const next = iter.next();
        if (next.done) break;
        const childSpent = before - chars;
        const sepCost = parts.length > 0 ? 2 : 0;
        chars -= Math.max(0, next.value.length + sepCost - childSpent);
        parts.push(next.value);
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
    function* entries() {
      for (const key of keys) {
        if (omitted && typeof key === 'string' && omitted.has(key)) continue;
        const desc = Object.getOwnPropertyDescriptor(obj, key);
        if (!desc?.enumerable) continue;
        steps--;
        yield `${keyText(key)}: ${descValue(desc, depth)}`;
      }
    }
    return formatList(prefix, '{', '}', entries());
  };

  const isDomNode = (obj: object): boolean => {
    if (typeof Node === 'function' && obj instanceof Node) return true;
    const ownNodeType = Object.getOwnPropertyDescriptor(obj, 'nodeType');
    if (ownNodeType && !('value' in ownNodeType)) return false;
    let proto = Object.getPrototypeOf(obj);
    while (proto && Object.getPrototypeOf(proto) !== null) {
      const ctor = Object.getOwnPropertyDescriptor(proto, 'constructor')?.value;
      if (
        typeof ctor === 'function' &&
        (ctor.name === 'Node' || DOM_NODE_CTOR_RE.test(ctor.name))
      ) {
        return true;
      }
      proto = Object.getPrototypeOf(proto);
    }
    return false;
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
      if (tag === '[object Error]' || obj instanceof Error) {
        const err = obj as Error;
        const name = err.name || 'Error';
        const msg = err.message
          ? `: ${truncateString(err.message, Math.max(4, chars - name.length - 2))}`
          : '';
        const extra = formatProps(obj, '', depth, OMITTED_ERROR_KEYS);
        return extra === '{}' ? `${name}${msg}` : `${name}${msg} ${extra}`;
      }

      if (isTypedArray(obj)) {
        const view = obj;
        const name =
          typeof Buffer === 'function' && Buffer.isBuffer(obj)
            ? 'Buffer'
            : ctorName(obj) || tag.slice(8, -1);
        function* items() {
          for (let i = 0; i < view.length; i++) {
            steps--;
            const raw = view[i]!;
            yield typeof raw === 'bigint' ? `${raw}n` : String(raw);
          }
        }
        return formatList(name, '[', ']', items());
      }

      if (Array.isArray(obj)) {
        const arr = obj;
        function* items() {
          for (let i = 0; i < arr.length; i++) {
            const desc = Object.getOwnPropertyDescriptor(arr, i);
            steps--;
            yield desc ? descValue(desc, depth) : '';
          }
          try {
            for (const key of Reflect.ownKeys(arr)) {
              if (
                key === 'length' ||
                (typeof key === 'string' && /^(?:0|[1-9]\d*)$/.test(key))
              ) {
                continue;
              }
              const desc = Object.getOwnPropertyDescriptor(arr, key);
              if (!desc?.enumerable) continue;
              steps--;
              yield `${keyText(key)}: ${descValue(desc, depth)}`;
            }
          } catch {
            // Ignore proxy ownKeys errors after indexed items are formatted.
          }
        }
        return formatList('', '[', ']', items());
      }

      if (tag === '[object Map]' || tag === '[object URLSearchParams]') {
        const prefix = tag === '[object Map]' ? 'Map' : 'URLSearchParams ';
        function* entries() {
          for (const [k, v] of obj as Iterable<[unknown, unknown]>) {
            yield `${visit(k, depth + 1)} => ${visit(v, depth + 1)}`;
          }
        }
        return formatList(prefix, '{', '}', entries());
      }

      if (tag === '[object Set]') {
        function* items() {
          for (const item of obj as Iterable<unknown>) {
            yield visit(item, depth + 1);
          }
        }
        return formatList('Set', '{', '}', items());
      }

      if (tag === '[object Headers]' || tag === '[object FormData]') {
        const prefix = `${tag.slice(8, -1)} `;
        function* entries() {
          for (const [k, v] of obj as Iterable<[unknown, unknown]>) {
            const text =
              typeof v === 'string'
                ? v
                : String((v as { name?: unknown })?.name ?? v);
            yield `${keyText(String(k))}: ${formatStringLiteral(text, Math.max(4, chars))}`;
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
    if (
      seen.has(array) ||
      !Array.isArray(Object.getPrototypeOf(array)) ||
      Object.hasOwn(array, 'join') ||
      Object.hasOwn(array, 'toString') ||
      Symbol.toPrimitive in array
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
  const seen = new Set<object>();

  const push = (chunk: string) => {
    out += chunk;
    if (out.length > MAX_TITLE_VALUE_LENGTH) throw BUDGET_SIGNAL;
  };

  const write = (
    input: unknown,
    key: string,
    allowToJSON: boolean,
  ): boolean => {
    if (--steps < 0) throw BUDGET_SIGNAL;
    if (
      allowToJSON &&
      input !== null &&
      (typeof input === 'object' ||
        typeof input === 'function' ||
        typeof input === 'bigint')
    ) {
      const toJSON = (input as { toJSON?: unknown }).toJSON;
      if (typeof toJSON === 'function') {
        return write(toJSON.call(input, key), key, false);
      }
    }
    if (input !== null && typeof input === 'object') {
      input = unboxJsonPrimitive(input);
    }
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
      const remaining = MAX_TITLE_VALUE_LENGTH - out.length + 2;
      if (input.length > remaining) {
        push(JSON.stringify(input.slice(0, Math.max(1, remaining))));
        throw BUDGET_SIGNAL;
      }
      push(JSON.stringify(input));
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
        for (let i = 0; i < input.length; i++) {
          if (i > 0) push(',');
          if (!write(input[i], String(i), true)) push('null');
        }
        push(']');
        return true;
      }
      push('{');
      let wroteAny = false;
      for (const prop of Reflect.ownKeys(input)) {
        if (typeof prop !== 'string') continue;
        if (--steps < 0) throw BUDGET_SIGNAL;
        const desc = Object.getOwnPropertyDescriptor(input, prop);
        if (!desc?.enumerable) continue;
        const val =
          'value' in desc
            ? desc.value
            : (input as Record<string, unknown>)[prop];
        if (
          val === undefined ||
          typeof val === 'symbol' ||
          (typeof val === 'function' &&
            typeof (val as { toJSON?: unknown }).toJSON !== 'function')
        ) {
          continue;
        }
        const checkpoint = out.length;
        push(`${wroteAny ? ',' : ''}${JSON.stringify(prop)}:`);
        if (write(val, prop, true)) wroteAny = true;
        else out = out.slice(0, checkpoint);
      }
      push('}');
      return true;
    } finally {
      seen.delete(input);
    }
  };

  try {
    return write(value, '', true) ? out : 'undefined';
  } catch (error) {
    if (error === BUDGET_SIGNAL) {
      return out.length >= MAX_TITLE_VALUE_LENGTH
        ? truncateString(out, MAX_TITLE_VALUE_LENGTH)
        : `${out}…`;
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
        if (Object.hasOwn(value, 'join') || Object.hasOwn(value, 'toString')) {
          try {
            return truncateString(String(value), MAX_TITLE_VALUE_LENGTH);
          } catch {
            // Fall through to bounded preview.
          }
        } else {
          const joined = joinBoundedArray(value);
          if (joined !== undefined) return joined;
        }
      } else if (isTypedArray(value) && !Object.hasOwn(value, 'toString')) {
        return joinBoundedTypedArray(value);
      } else if (specifier === '$' || !usesObjectToString(value)) {
        try {
          const coerced = value.toString();
          if (typeof coerced === 'string') {
            return truncateString(coerced, MAX_TITLE_VALUE_LENGTH);
          }
        } catch {
          // Fall through to bounded preview when toString throws or is absent.
        }
      }
      return formatBoundedValue(value);
    }
    default:
      return truncateString(String(value ?? ''), MAX_TITLE_VALUE_LENGTH);
  }
}
