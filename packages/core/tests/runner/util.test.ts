import { format as nodeFormat } from 'node:util';
import { runInNewContext } from 'node:vm';
import {
  formatName,
  formatTestError,
  formatTestErrors,
  resolveEachArgs,
} from '../../src/runtime/util';

describe('resolveEachArgs', () => {
  it('spreads every row when the whole table is arrays', () => {
    expect(
      resolveEachArgs([
        [1, 2],
        [3, 4],
      ]),
    ).toEqual([
      [1, 2],
      [3, 4],
    ]);
  });

  it('passes each row whole once any row is not an array', () => {
    expect(resolveEachArgs([null, 42, ['a']])).toEqual([[null], [42], [['a']]]);
    expect(resolveEachArgs([{ a: 1 }, { a: 2 }])).toEqual([
      [{ a: 1 }],
      [{ a: 2 }],
    ]);
  });

  it('treats a hole as a single undefined argument', () => {
    const sparse: (number[] | undefined)[] = [];
    sparse[0] = [1];
    sparse[2] = [2];
    expect(resolveEachArgs(sparse)).toEqual([[[1]], [undefined], [[2]]]);
  });

  it('returns no rows for an empty table', () => {
    expect(resolveEachArgs([])).toEqual([]);
  });
});

it('test formatName', () => {
  expect(formatName('test index %#', [1, 2, 3], 1)).toBe('test index 1');

  expect(formatName('test %i + %i -> %i', [1, 2, 3], 0)).toBe(
    'test 1 + 2 -> 3',
  );

  expect(formatName('%d and %i', [1.5, 1.5], 0)).toBe('1.5 and 1');
  expect(formatName('%d %i %f', ['1.5px', '1.5px', '1.5px'], 0)).toBe(
    'NaN 1 1.5',
  );
  expect(formatName('%d %f', ['', ''], 0)).toBe('0 NaN');
  expect(formatName('%d %i %f', [10n, 10n, 10n], 0)).toBe('10n 10n 10');

  expect(formatName('test $a', { a: 1 }, 0)).toBe('test 1');

  expect(formatName('test $a.b', { a: { b: 1 } }, 0)).toBe('test 1');

  expect(formatName('test $c', { a: { b: 1 } }, 0)).toBe('test undefined');

  expect(formatName('test $a.b', { a: null }, 0)).toBe('test undefined');

  expect(formatName('test $a', { a: null }, 0)).toBe('test null');

  expect(formatName('%j', { a: { b: 1 } }, 0)).toBe('{"a":{"b":1}}');
});

it('replaces row index tokens in the same pass as other placeholders', () => {
  expect(formatName('__rstest_escaped_%__ %% %s %# %$', ['row'], 4)).toBe(
    '__rstest_escaped_%__ % row 4 5',
  );
  expect(formatName('%%# %%$ %%%# %%%$ %s', ['value'], 4)).toBe(
    '%# %$ %4 %5 value',
  );
  expect(formatName('%%$foo %%%$foo %#$foo', { foo: 'bar' }, 4)).toBe(
    '%bar %5foo 4bar',
  );
  expect(formatName('$name%#', { name: 'case', name0: 'wrong' }, 0)).toBe(
    'case0',
  );
  expect(formatName('v$major.%#', { major: 1 }, 0)).toBe('v1.0');
  expect(formatName('v$major.%#', { major: '12' }, 0)).toBe('v12.0');
  expect(
    formatName('$item costs $%$', { item: 'apple', '1': 'wrong' }, 0),
  ).toBe('apple costs $1');
  expect(formatName('$a%#$b', { a: 'x', b: 'y' }, 0)).toBe('x0y');
  expect(formatName('$name%# $%$', ['row'], 0)).toBe('$name0 $1');
});

it('reads $ keys with letters outside ASCII in each names', () => {
  expect(formatName('$naïve', { naïve: 1 }, 0)).toBe('1');
  expect(formatName('$名前 is $年齢', { 名前: 'Ada', 年齢: 36 }, 0)).toBe(
    'Ada is 36',
  );
  expect(formatName('$café.price', { café: { price: 3 } }, 0)).toBe('3');
});

it('keeps text next to an ASCII key unless the full key exists', () => {
  expect(formatName('共$count个', { count: 3 }, 0)).toBe('共3个');
  expect(formatName('共$count个', { count: 3, count个: 7 }, 0)).toBe('共7');
  expect(formatName('$count个', { count: 3, count个: undefined }, 0)).toBe(
    'undefined',
  );
  expect(formatName('$missing个', {}, 0)).toBe('undefined');
  expect(formatName('$a和$b', { a: 1, b: 2 }, 0)).toBe('1和2');
});

it('reads a proxy-backed ASCII prefix once before a suffix', () => {
  let reads = 0;
  const task = new Proxy(
    {},
    {
      get(_, key) {
        if (key !== 'ms') return undefined;
        reads++;
        return 0;
      },
    },
  );
  expect(formatName('耗时$task.ms毫秒', { task }, 0)).toBe('耗时0毫秒');
  expect(reads).toBe(1);
});

it('reads a proxy-backed Unicode key once before another placeholder', () => {
  let reads = 0;
  const row = new Proxy(
    { na: 2, b: 3 },
    {
      get(target, key) {
        if (key !== 'naïve') return Reflect.get(target, key);
        reads++;
        return 1;
      },
    },
  );
  expect(formatName('$naïve$b', row, 0)).toBe('13');
  expect(reads).toBe(1);
});

it('keeps later placeholders when a dotted key cannot be resolved', () => {
  const title = '$task.ms毫秒和$count个';
  for (const row of [{}, { task: undefined }, { task: null }, { task: {} }]) {
    expect(formatName(title, { ...row, count: 3 }, 0)).toBe(
      'undefined毫秒和3个',
    );
  }
  expect(
    formatName('$missing个和$item.count个', { item: { count: 3 } }, 0),
  ).toBe('undefined个和3个');
});

it('keeps a Unicode key intact before the next placeholder', () => {
  const title = '$task.時間$count个';
  expect(formatName(title, { task: null, count: 3 }, 0)).toBe('undefined3个');
  expect(formatName(title, { task: { 時間: 4 }, count: 3 }, 0)).toBe('43个');
  expect(formatName('$naïve$b', { naïve: 1, na: 2, b: 3 }, 0)).toBe('13');
});

it('prefers a full key containing $ even when its value is undefined', () => {
  const task = { ms: 4, ms毫秒和$count个: undefined };
  expect(formatName('$task.ms毫秒和$count个', { task, count: 3 }, 0)).toBe(
    'undefined',
  );
});

it('reads a nested key with a suffix without invoking its parent getter twice', () => {
  let reads = 0;
  const row = {
    get task() {
      reads++;
      return { ms: 4 };
    },
  };
  expect(formatName('耗时$task.ms毫秒.', row, 0)).toBe('耗时4毫秒.');
  expect(reads).toBe(1);
});

it('leaves a period that ends the sentence out of the $ key', () => {
  expect(formatName('returns $value.', { value: 1 }, 0)).toBe('returns 1.');
  expect(formatName('$a.b. Next', { a: { b: 2 } }, 0)).toBe('2. Next');
});

it('formats %s, %o, %O and %c in each names like util.format', () => {
  class Named {
    toString() {
      return 'named';
    }
  }
  const values: unknown[] = [
    { a: 1 },
    'text',
    42,
    10n,
    -0,
    null,
    undefined,
    true,
    Symbol('s'),
  ];

  for (const value of values) {
    for (const specifier of ['%s', '%o', '%O']) {
      const template = `value ${specifier} end`;
      expect(formatName(template, [value], 0)).toBe(
        nodeFormat(template, value),
      );
    }
  }

  expect(formatName('value %s', [{ a: 1 }], 0)).toBe('value { a: 1 }');
  expect(formatName('value %o', [{ a: 1 }], 0)).toBe('value { a: 1 }');
  expect(formatName('value %O', [['a', 1]], 0)).toBe("value [ 'a', 1 ]");
  expect(formatName('value %O', [{ a: { b: 1 }, list: ['x'] }], 0)).toBe(
    "value { a: { b: 1 }, list: [ 'x' ] }",
  );
  expect(formatName('value %o', ['a'], 0)).toBe("value 'a'");
  // A custom `toString` is used for `%s`.
  expect(formatName('value %s', [new Named()], 0)).toBe('value named');
  // A row that is not an array is the only value.
  expect(formatName('value %o', { a: 1 }, 0)).toBe('value { a: 1 }');

  // `%c` takes its value and prints nothing.
  expect(formatName('%c%s styled', ['color: red', 'name'], 0)).toBe(
    'name styled',
  );
});

it('only substitutes placeholders from the original each name template', () => {
  const row = { price: '$10', label: '%s $price' };

  for (const specifier of ['%s', '%o', '%O']) {
    expect(formatName(`$price ${specifier} $label`, row, 0)).toBe(
      "$10 { price: '$10', label: '%s $price' } %s $price",
    );
  }
  expect(formatName('$price %j', row, 0)).toBe(
    '$10 {"price":"$10","label":"%s $price"}',
  );
  expect(formatName('$price %s', ['$10'], 0)).toBe('$price $10');
  expect(formatName('%%s %# %$ $price %o', row, 2)).toBe(
    "%s 2 3 $10 { price: '$10', label: '%s $price' }",
  );
});

it('formats circular collections without overflowing during each registration', () => {
  const map = new Map<string, unknown>();
  map.set('self', map);
  const set = new Set<unknown>();
  set.add(set);
  const array: unknown[] = [];
  array.push(array);

  for (const value of [map, set, array]) {
    for (const specifier of ['%o', '%O']) {
      expect(formatName(`value ${specifier}`, [value], 0)).toContain(
        '[Circular]',
      );
    }
  }
  expect(formatName('value %s', [map], 0)).toContain('[Circular]');
  expect(formatName('value %s', [set], 0)).toContain('[Circular]');
});

it('keeps normal descriptions and small structured values untruncated', () => {
  const longDesc =
    'should preserve readable parameterized test descriptions longer than 40 characters';
  expect(formatName('case: %s', [longDesc], 0)).toBe(`case: ${longDesc}`);
  expect(formatName('case: $desc', { desc: longDesc }, 0)).toBe(
    `case: ${longDesc}`,
  );

  const payload = { method: 'POST', path: '/api/v1/users', status: 201 };
  expect(formatName('%o', [payload], 0)).toBe(
    "{ method: 'POST', path: '/api/v1/users', status: 201 }",
  );
  expect(formatName('%j', [payload], 0)).toBe(JSON.stringify(payload));
});

it('bounds shared-reference DAGs without exponential expansion', () => {
  let graph: object = { value: 'leaf' };
  let reads = 0;
  for (let depth = 0; depth < 20; depth++) {
    const child = graph;
    graph = {
      get left() {
        reads++;
        return child;
      },
      get right() {
        reads++;
        return child;
      },
    };
  }

  for (const specifier of ['%s', '%o', '%O', '%j']) {
    reads = 0;
    const name = formatName(specifier, [graph], 0);
    expect(name.length).toBeLessThanOrEqual(500);
    expect(reads).toBeLessThan(150);
  }
  expect(formatName('%j', [graph], 0)).toMatch(/^\{"left":.*…$/);
});

it('truncates giant strings cleanly across specifiers', () => {
  const giant = 'a'.repeat(100_000);
  for (const [template, param] of [
    ['%s', [giant]],
    ['$text', { text: giant }],
    ['%o', [giant]],
    ['%j', [giant]],
  ] as const) {
    const out = formatName(template, param as any, 0);
    expect(out.length).toBeLessThanOrEqual(500);
    expect(out).toContain('…');
  }
  const quoted = formatName('%o', [giant], 0);
  expect(quoted.startsWith("'")).toBe(true);
  expect(quoted.endsWith("…'")).toBe(true);

  const emoji = '🔥'.repeat(300);
  const truncatedEmoji = formatName('%s', [emoji], 0);
  expect(truncatedEmoji.length).toBeLessThanOrEqual(500);
  expect(truncatedEmoji.endsWith('…')).toBe(true);
  // Ensure the final code unit before the ellipsis is not a lone high surrogate.
  const beforeEllipsis = truncatedEmoji.charCodeAt(truncatedEmoji.length - 2);
  expect(beforeEllipsis < 0xd800 || beforeEllipsis > 0xdbff).toBe(true);
});

it('stops reading wide objects without invoking getters', () => {
  let reads = 0;
  const wide: Record<string, unknown> = {};
  for (let i = 0; i < 1000; i++) {
    Object.defineProperty(wide, `k${i}`, {
      enumerable: true,
      get() {
        reads++;
        return i;
      },
    });
  }
  let inspected = 0;
  const observed = new Proxy(wide, {
    getOwnPropertyDescriptor(target, key) {
      inspected++;
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });

  const title = formatName('%o', [observed], 0);
  expect(reads).toBe(0);
  expect(inspected).toBeLessThan(30);
  expect(title).toContain('k0: [Getter]');
  expect(title.endsWith(', … }')).toBe(true);
  expect(title.length).toBeLessThanOrEqual(500);
});

it('shows accessor kinds without invoking getters', () => {
  const row = {
    get read() {
      throw new Error('unexpected getter');
    },
    set write(_v: string) {},
    get both() {
      throw new Error('unexpected getter');
    },
    set both(_v: string) {},
  };
  expect(formatName('%o', [row], 0)).toBe(
    '{ read: [Getter], write: [Setter], both: [Getter/Setter] }',
  );
});

it('formats built-in web and JS values without collapsing them to empty objects', () => {
  class Point {
    x = 1;
  }
  expect(formatName('%o', [new Point()], 0)).toBe('Point { x: 1 }');
  expect(formatName('%o', [new Map([['a', 1]])], 0)).toBe("Map{ 'a' => 1 }");
  expect(formatName('%o', [new Set([1, 'a'])], 0)).toBe("Set{ 1, 'a' }");
  expect(formatName('%o', [new Promise(() => {})], 0)).toBe('Promise{…}');
  expect(formatName('%o', [new URL('https://example.com/a')], 0)).toBe(
    "URL 'https://example.com/a'",
  );

  const longParams = new URLSearchParams(
    Array.from({ length: 30 }, (_, i) => [`k${i}`, `v${i}`]),
  );
  const paramsTitle = formatName('%o', [longParams], 0);
  expect(paramsTitle).toContain("URLSearchParams { 'k0' => 'v0'");
  expect(paramsTitle.endsWith(', … }')).toBe(true);

  const headers = new Headers({ 'x-id': 'abc' });
  expect(formatName('%o', [headers], 0)).toBe("Headers { 'x-id': 'abc' }");

  const form = new FormData();
  form.append('id', 'a');
  expect(formatName('%o', [form], 0)).toBe("FormData { id: 'a' }");

  const err = Object.assign(new Error('boom'), { code: 42 });
  expect(formatName('%o', [err], 0)).toBe('Error: boom { code: 42 }');

  const big = new BigInt64Array(1000);
  const bigTitle = formatName('%o', [big], 0);
  expect(bigTitle.startsWith('BigInt64Array[ 0n,')).toBe(true);
  expect(bigTitle.endsWith(', … ]')).toBe(true);
});

it('previews React elements and DOM-like nodes without traversing children', () => {
  let childReads = 0;
  const children = Array.from({ length: 100 }, (_, i) => String(i));
  Object.defineProperty(children, 0, {
    get() {
      childReads++;
      return '0';
    },
  });
  const reactEl = {
    $$typeof: Symbol.for('react.transitional.element'),
    type: function Panel() {},
    props: { children },
  };
  expect(formatName('%o', [reactEl], 0)).toBe('<Panel … />');
  expect(childReads).toBe(0);

  let domReads = 0;
  class HTMLDivElement {
    nodeType = 1;
    tagName = 'DIV';
    attributes = { length: 0 };
    childNodes = {
      length: 120,
      get 0() {
        domReads++;
        return null;
      },
    };
  }
  expect(formatName('%o', [new HTMLDivElement()], 0)).toBe('<div … />');
  expect(domReads).toBe(0);

  let nodeTypeReads = 0;
  const ordinaryWithNodeTypeGetter = {
    get nodeType() {
      nodeTypeReads++;
      return 0;
    },
    value: 1,
  };
  for (const specifier of ['%o', '%O']) {
    nodeTypeReads = 0;
    expect(formatName(specifier, [ordinaryWithNodeTypeGetter], 0)).toBe(
      '{ nodeType: [Getter], value: 1 }',
    );
    expect(nodeTypeReads).toBe(0);
  }
});

it('unboxes boxed primitive wrappers in %j while keeping the serialization budget', () => {
  expect(formatName('%j', [new Number(42)], 0)).toBe('42');
  expect(formatName('%j', [new Number(Number.NaN)], 0)).toBe('null');
  expect(formatName('%j', [new Boolean(false)], 0)).toBe('false');
  expect(formatName('%j', [new String('abc')], 0)).toBe('"abc"');
  expect(
    formatName(
      '%j',
      [{ n: new Number(42), b: new Boolean(false), s: new String('abc') }],
      0,
    ),
  ).toBe('{"n":42,"b":false,"s":"abc"}');

  const giantBoxed = new String('a'.repeat(100_000));
  const out = formatName('%j', [giantBoxed], 0);
  expect(out.length).toBeLessThanOrEqual(500);
  expect(out.startsWith('"aaaa')).toBe(true);
  expect(out.endsWith('…')).toBe(true);

  expect(formatName('%o', [new Number(42)], 0)).toBe('[Number: 42]');
  expect(formatName('%o', [new Boolean(false)], 0)).toBe('[Boolean: false]');
  expect(formatName('%o', [new String('abc')], 0)).toBe("[String: 'abc']");
});

it('handles nested arrays, custom array join, and bounded JSON previews', () => {
  expect(formatName('%s', [[['a'], ['b']]], 0)).toBe('a,b');
  expect(formatName('$labels', { labels: [['a'], ['b']] }, 0)).toBe('a,b');

  const custom = Object.assign(['ignored'], { join: () => 'joined' });
  expect(formatName('%s', [custom], 0)).toBe('joined');
  expect(formatName('$id', { id: custom }, 0)).toBe('joined');

  let deep: unknown = 'end';
  for (let i = 0; i < 10_000; i++) deep = [deep];
  expect(formatName('%s', [deep], 0)).toBe('[ [ [ [Array] ] ] ]');

  const wideJson = Object.fromEntries(
    Array.from({ length: 100 }, (_, i) => [`k${i}`, i]),
  );
  const jsonTitle = formatName('%j', [wideJson], 0);
  expect(jsonTitle.startsWith('{"k0":0,"k1":1,')).toBe(true);
  expect(jsonTitle.endsWith('…')).toBe(true);
  expect(jsonTitle.length).toBeLessThanOrEqual(500);

  const withToJson = {
    omit: { toJSON: () => undefined },
    slots: [undefined, { toJSON: (key: string) => key }],
  };
  expect(formatName('%j', [withToJson], 0)).toBe(JSON.stringify(withToJson));

  const circular: Record<string, unknown> = {};
  circular.self = circular;
  expect(formatName('%j', [circular], 0)).toBe('[Circular]');
});

it('handles hostile proxies gracefully', () => {
  const brokenForm = new Proxy(new FormData(), {
    get(target, key, receiver) {
      if (key === Symbol.iterator) throw new TypeError('invalid receiver');
      return Reflect.get(target, key, receiver);
    },
  });
  expect(formatName('%o', [brokenForm], 0)).toBe('FormData { … }');

  const noOwnKeys = new Proxy([1, 2], {
    ownKeys() {
      throw new Error('enumeration disabled');
    },
  });
  expect(formatName('%o', [noOwnKeys], 0)).toBe('[ 1, 2 ]');
});

it('does not double-charge nested object budgets and keeps distinct sibling titles', () => {
  const name = 'x'.repeat(255);
  const passTitle = formatName('%o', [{ payload: { name }, ok: true }], 0);
  const failTitle = formatName('%o', [{ payload: { name }, ok: false }], 0);
  expect(passTitle).toBe(`{ payload: { name: '${name}' }, ok: true }`);
  expect(failTitle).toBe(`{ payload: { name: '${name}' }, ok: false }`);
  expect(passTitle).not.toBe(failTitle);
});

it('honors toJSON on functions and BigInt values in %j', () => {
  const signedFn = Object.assign(() => {}, { toJSON: () => 'signed' });
  expect(formatName('%j', [signedFn], 0)).toBe('"signed"');
  expect(formatName('%j', [{ id: signedFn }], 0)).toBe('{"id":"signed"}');

  const proto = BigInt.prototype as bigint & { toJSON?: () => string };
  const prevToJson = Object.getOwnPropertyDescriptor(proto, 'toJSON');
  Object.defineProperty(proto, 'toJSON', {
    configurable: true,
    writable: true,
    value(this: bigint) {
      return String(this);
    },
  });
  try {
    expect(formatName('%j', [42n], 0)).toBe('"42"');
    expect(formatName('%j', [{ id: 42n }], 0)).toBe('{"id":"42"}');
  } finally {
    if (prevToJson) {
      Object.defineProperty(proto, 'toJSON', prevToJson);
    } else {
      delete proto.toJSON;
    }
  }
});

it('formats the primitive returned by toString for custom title values', () => {
  for (const result of ['fallback', 42, false, null, undefined, 3n]) {
    for (const value of [{}, [], new Uint8Array([1])]) {
      Object.assign(value, {
        toString: () => result,
        [Symbol.toPrimitive]: () => 'other',
      });
      expect(formatName('%s', [value], 0)).toBe(String(result));
      expect(formatName('$id', { id: value }, 0)).toBe(String(result));
    }
  }
  const label = { toString: () => Symbol('label') };
  expect(formatName('$id', { id: label }, 0)).toBe('Symbol(label)');
  expect(() => formatName('%s', [label], 0)).toThrow(TypeError);
});

it('uses the initial array length when %j reads elements', () => {
  const shrinking = [1, 2, 3];
  Object.defineProperty(shrinking, 0, {
    get() {
      shrinking.length = 1;
      return 1;
    },
  });
  expect(formatName('%j', [shrinking], 0)).toBe('[1,null,null]');

  const growing: unknown[] = [
    {
      toJSON() {
        growing.push(2);
        return 1;
      },
    },
  ];
  expect(formatName('%j', [growing], 0)).toBe('[1]');
});

it('selects enumerable JSON keys before reading their current values', () => {
  const makeRow = () => {
    const row = {
      get first() {
        Object.defineProperty(row, 'hiddenLater', {
          enumerable: false,
          value: 5,
        });
        Object.defineProperty(row, 'visibleLater', { enumerable: true });
        return 1;
      },
      hiddenLater: 2,
      visibleLater: 3,
    };
    Object.defineProperty(row, 'visibleLater', { enumerable: false });
    return row;
  };
  expect(formatName('%j', [makeRow()], 0)).toBe(JSON.stringify(makeRow()));
});

it('keeps a short JSON title when most selected fields are omitted', () => {
  const omitted = Object.fromEntries(
    Array.from({ length: 150 }, (_, i) => [`k${i}`, undefined]),
  );
  expect(formatName('%j', [{ ...omitted, id: 1 }], 0)).toBe('{"id":1}');
});

it('bounds long JSON property names before escaping them', () => {
  const key = '"\n'.repeat(5_000);
  const row = { id: 1, [key]: true };
  const expected = JSON.stringify(row).slice(0, 499) + '…';
  const stringify = rs.spyOn(JSON, 'stringify');
  try {
    const title = formatName('%j', [row], 0);
    const lengths = stringify.mock.calls.map(([value]) =>
      typeof value === 'string' ? value.length : 0,
    );
    expect(title).toBe(expected);
    expect(Math.max(...lengths)).toBeLessThanOrEqual(501);
  } finally {
    stringify.mockRestore();
  }
});

it('bounds typed arrays in %s/$field, wide %j descriptor reads, and array join boundary', () => {
  expect(formatName('%s', [new Uint8Array([1, 2, 3])], 0)).toBe('1,2,3');
  expect(formatName('$b', { b: new Uint8Array([1, 2, 3]) }, 0)).toBe('1,2,3');

  const bigBytes = new Uint8Array(1200);
  const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype) as {
    toString: () => string;
  };
  const toStringSpy = rs.spyOn(typedArrayProto, 'toString');
  try {
    for (const out of [
      formatName('%s', [bigBytes], 0),
      formatName('$b', { b: bigBytes }, 0),
    ]) {
      expect(out.length).toBeLessThanOrEqual(500);
      expect(out.endsWith('…')).toBe(true);
    }
    expect(toStringSpy).not.toHaveBeenCalled();
  } finally {
    toStringSpy.mockRestore();
  }

  const wide = {
    first: { nested: true },
    ...Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`k${i}`, i])),
  };
  let inspected = 0;
  const observed = new Proxy(wide, {
    getOwnPropertyDescriptor(target, key) {
      inspected++;
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  const jsonTitle = formatName('%j', [observed], 0);
  expect(jsonTitle).toBe(JSON.stringify(wide).slice(0, 499) + '…');
  expect(inspected).toBeLessThan(150);

  const exactPlusNull = ['x'.repeat(500), null];
  expect(formatName('%s', [exactPlusNull], 0).length).toBeLessThanOrEqual(500);
});

it('recognizes cross-realm custom DOM elements via prototype chain without calling getters', () => {
  class HTMLElement {}
  class UserAvatar extends HTMLElement {
    nodeType = 1;
    tagName = 'USER-AVATAR';
    attributes = { length: 1 };
    childNodes = { length: 0 };
  }
  expect(formatName('%o', [new UserAvatar()], 0)).toBe('<user-avatar … />');
});

it('preserves Buffer and subclass string conversion while bounding large Buffers', () => {
  const small = Buffer.from('hello');
  expect(formatName('%s', [small], 0)).toBe('hello');
  expect(formatName('$data', { data: small }, 0)).toBe('hello');

  const largeAscii = Buffer.alloc(10_000, 'a');
  for (const out of [
    formatName('%s', [largeAscii], 0),
    formatName('$data', { data: largeAscii }, 0),
  ]) {
    expect(out.length).toBe(500);
    expect(out.endsWith('…')).toBe(true);
  }

  const largeCjk = Buffer.from('中'.repeat(600));
  const cjkOut = formatName('%s', [largeCjk], 0);
  expect(cjkOut).toBe(`${'中'.repeat(499)}…`);

  const exactCjk = Buffer.from('中'.repeat(500));
  expect(formatName('%s', [exactCjk], 0)).toBe('中'.repeat(500));

  const largeBufJson = formatName('%j', [Buffer.alloc(10_000)], 0);
  expect(largeBufJson.startsWith('{"type":"Buffer","data":[0,0,')).toBe(true);
  expect(largeBufJson.length).toBe(500);
  expect(largeBufJson.endsWith('…')).toBe(true);

  class CustomBytes extends Uint8Array {
    override toString() {
      return 'custom-bytes';
    }
  }
  class CustomJoinedBytes extends Uint8Array {
    override join() {
      return 'joined-bytes';
    }
  }
  class CustomArray extends Array<number> {
    override toString() {
      return 'custom-array';
    }
  }
  class CustomJoinedArray extends Array<number> {
    override join() {
      return 'joined-array';
    }
  }
  expect(formatName('%s', [new CustomBytes([1, 2])], 0)).toBe('custom-bytes');
  expect(formatName('$v', { v: new CustomBytes([1, 2]) }, 0)).toBe(
    'custom-bytes',
  );
  expect(formatName('%s', [new CustomJoinedBytes([1, 2])], 0)).toBe(
    'joined-bytes',
  );
  expect(formatName('%s', [new CustomArray(1, 2)], 0)).toBe('custom-array');
  expect(formatName('$v', { v: new CustomJoinedArray(1, 2) }, 0)).toBe(
    'joined-array',
  );
});

it('reads %j property values through Proxy get semantics and handles boxed BigInt and Proxies', () => {
  let hiddenReads = 0;
  const target: Record<string, unknown> = { value: 'raw' };
  Object.defineProperty(target, 'hidden', {
    enumerable: false,
    get() {
      hiddenReads++;
      return 'secret';
    },
  });
  const proxy = new Proxy(target, {
    get(obj, key, receiver) {
      if (key === 'value') return 'exposed';
      return Reflect.get(obj, key, receiver);
    },
  });
  expect(formatName('%j', [proxy], 0)).toBe('{"value":"exposed"}');
  expect(hiddenReads).toBe(0);

  let toJsonReads = 0;
  const fn = () => {};
  Object.defineProperty(fn, 'toJSON', {
    get() {
      toJsonReads++;
      return () => 'once';
    },
  });
  expect(formatName('%j', [{ fn }], 0)).toBe('{"fn":"once"}');
  expect(toJsonReads).toBe(1);

  expect(formatName('%j', [Object(42n)], 0)).toBe('[Circular]');
  expect(formatName('%j', [runInNewContext('Object(42n)')], 0)).toBe(
    '[Circular]',
  );
  expect(
    formatName(
      '%j',
      [runInNewContext('class N extends Number {}; new N(7)')],
      0,
    ),
  ).toBe('7');
  expect(formatName('%j', [new Proxy(new Number(42), {})], 0)).toBe('{}');
  expect(formatName('%j', [new Proxy(new String('abc'), {})], 0)).toBe(
    '{"0":"a","1":"b","2":"c"}',
  );

  // Truncation at exact 500-char boundary still marks ellipsis.
  const exactBudget = { a: 'x'.repeat(492), b: 1 };
  const exactOut = formatName('%j', [exactBudget], 0);
  expect(exactOut.length).toBeLessThanOrEqual(500);
  expect(exactOut.endsWith('…')).toBe(true);
});

it('bounds non-enumerable keys, avoids formatting peeked items past MAX_ITEMS, and handles hostile Error tags', () => {
  const nonEnumObj: Record<string, unknown> = {};
  for (let i = 0; i < 400; i++) {
    Object.defineProperty(nonEnumObj, `h${i}`, {
      enumerable: false,
      value: i,
    });
  }
  let nonEnumInspected = 0;
  const observedNonEnum = new Proxy(nonEnumObj, {
    getOwnPropertyDescriptor(target, key) {
      nonEnumInspected++;
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  expect(formatName('%o', [observedNonEnum], 0)).toBe('{ … }');
  expect(nonEnumInspected).toBeLessThan(300);

  const wide = Object.fromEntries(
    Array.from({ length: 25 }, (_, i) => [`k${i}`, { nested: i }]),
  );
  let nested20Inspected = 0;
  wide.k20 = new Proxy(
    { nested: 20 },
    {
      ownKeys(target) {
        nested20Inspected++;
        return Reflect.ownKeys(target);
      },
    },
  );
  const wideOut = formatName('%o', [wide], 0);
  expect(wideOut.endsWith(', … }')).toBe(true);
  expect(nested20Inspected).toBe(0);

  const hostileError = {
    [Symbol.toStringTag]: 'Error',
    get message() {
      throw new Error('boom');
    },
  };
  expect(formatName('%o', [hostileError], 0)).toBe(
    "Error { [Symbol(Symbol.toStringTag)]: 'Error' }",
  );
});

describe('formatTestError', () => {
  it('adds a hint for missing Istanbul coverage helpers', async () => {
    const error = (
      await formatTestError(
        new ReferenceError('cov_15453043885016330810 is not defined'),
      )
    )[0]!;

    expect(error.message).toContain('cov_15453043885016330810 is not defined');
    expect(error.message).toContain('Istanbul coverage counter');
    expect(error.message).toContain('coverage.exclude');
    expect(error.message).toContain('Istanbul ignore hint');
    expect(error.message).toContain("coverage.provider: 'v8'");
    expect(error.message).toContain(
      'avoid serializing Istanbul-instrumented functions',
    );
  });

  it('does not suggest the V8 coverage provider in browser mode', async () => {
    const hadWindow = 'window' in globalThis;
    const originalWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      __RSTEST_BROWSER_OPTIONS__: {},
    };

    try {
      const error = (
        await formatTestError(
          new ReferenceError('cov_15453043885016330810 is not defined'),
        )
      )[0]!;

      expect(error.message).toContain('coverage.exclude');
      expect(error.message).toContain('Istanbul ignore hint');
      expect(error.message).not.toContain("coverage.provider: 'v8'");
      expect(error.message).toContain(
        'avoid serializing Istanbul-instrumented functions',
      );
    } finally {
      if (hadWindow) {
        (globalThis as { window?: unknown }).window = originalWindow;
      } else {
        delete (globalThis as { window?: unknown }).window;
      }
    }
  });

  it('reports a thrown value that is not an error', async () => {
    const messageOf = async (thrown: unknown) =>
      (await formatTestError(thrown))[0]!.message;

    // `await Promise.reject()` rejects with `undefined`.
    expect(await messageOf(undefined)).toBe('undefined');
    expect(await messageOf(null)).toBe('null');
    expect(await messageOf(404)).toBe('404');
    expect(await messageOf(false)).toBe('false');
    expect(await messageOf(Symbol('reason'))).toBe('Symbol(reason)');
    expect(await messageOf('plain text')).toBe('plain text');
    expect(await messageOf({ code: 1 })).toBe('{"code": 1}');
    expect(await messageOf({ message: 500 })).toBe('{"message": 500}');
  });

  it('keeps the fields of a thrown object that has a message', async () => {
    const error = (
      await formatTestError({
        message: 'not an Error instance',
        name: 'CustomError',
        stack: 'CustomError: not an Error instance\n    at file.ts:1:1',
      })
    )[0]!;

    expect(error).toMatchObject({
      message: 'not an Error instance',
      name: 'CustomError',
      stack: 'CustomError: not an Error instance\n    at file.ts:1:1',
    });
  });

  it('reports a thrown array as one error', async () => {
    const errors = await formatTestError([]);

    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toBe('[]');
  });

  it('reports each error of a collected batch', async () => {
    const errors = await formatTestErrors([new Error('first'), []]);

    expect(errors.map((error) => error.message)).toEqual(['first', '[]']);
  });

  it('reports a fixed message when the thrown value cannot be printed', async () => {
    const errors = await formatTestError({
      code: 'E_FAIL',
      get detail() {
        throw new Error('closed');
      },
    });

    expect(errors).toEqual([
      { message: 'The thrown value could not be printed' },
    ]);
  });

  it('only keeps a stack that is a string', async () => {
    const error = (
      await formatTestError({ code: 'E_FAIL', stack: ['remote frame'] })
    )[0]!;

    expect(error.message).toBe('{"code": "E_FAIL", "stack": ["remote frame"]}');
    expect(error.stack).toBeUndefined();
  });

  it('does not add the Istanbul hint for normal reference errors', async () => {
    const error = (
      await formatTestError(new ReferenceError('foo is not defined'))
    )[0]!;

    expect(error.message).toBe('foo is not defined');
  });

  it('preserves the members of a renamed AggregateError subclass from another realm', async () => {
    const failure = runInNewContext(`
      class CleanupError extends AggregateError {
        name = 'CleanupError';
      }
      new CleanupError([new TypeError('close failed')], 'cleanup failed')
    `);
    expect(failure).not.toBeInstanceOf(AggregateError);
    expect(await formatTestError(failure)).toMatchObject([
      {
        name: 'CleanupError',
        errors: [{ name: 'TypeError', message: 'close failed' }],
      },
    ]);

    const ordinary = Object.assign(new Error('validation failed'), {
      errors: ['missing field'],
    });
    expect((await formatTestError(ordinary))[0]).not.toHaveProperty('errors');
  });

  it('preserves shared aggregate members and stops at cycles', async () => {
    const root = new AggregateError([], 'root');
    const shared = new TypeError('shared failure', { cause: root });
    const nested = {
      name: 'AggregateError',
      message: 'nested',
      errors: [shared, 404, root],
    };
    root.errors.push(nested, shared);
    const [error] = await formatTestError(root);
    expect(error?.errors).toEqual([
      expect.objectContaining({
        message: 'nested',
        errors: [
          expect.objectContaining({ message: 'shared failure' }),
          expect.objectContaining({ message: '404' }),
        ],
      }),
      expect.objectContaining({ message: 'shared failure' }),
    ]);
    expect(error?.errors?.[1]).not.toHaveProperty('cause');
  });

  it('keeps the cause chain of an error', async () => {
    const root = new TypeError('fetch failed');
    const middle = new Error('Request failed', { cause: root });
    const error = (
      await formatTestError(
        new Error('Failed to load the user', { cause: middle }),
      )
    )[0]!;

    expect(error.message).toBe('Failed to load the user');
    expect(error.cause).toMatchObject({
      name: 'Error',
      message: 'Request failed',
      stack: middle.stack,
      cause: { name: 'TypeError', message: 'fetch failed', stack: root.stack },
    });
    expect(error.cause!.cause!.cause).toBeUndefined();
  });

  it('only keeps a cause stack that is a string', async () => {
    const error = (
      await formatTestError(
        new Error('wrapper', {
          cause: { message: 'API failed', stack: ['remote frame'] },
        }),
      )
    )[0]!;

    expect(error.cause!.message).toBe('API failed');
    expect(error.cause!.stack).toBeUndefined();
  });

  it('only keeps a name that is a string', async () => {
    const error = (
      await formatTestError({
        message: 'wrapper',
        name: 42,
        cause: { message: 'root', name: { code: 'E_ROOT' } },
      })
    )[0]!;

    expect(error.message).toBe('wrapper');
    expect(error.name).toBeUndefined();
    expect(error.cause!.message).toBe('root');
    expect(error.cause!.name).toBeUndefined();
  });

  it('keeps the error when reading its cause throws', async () => {
    const unreadable = {
      get message(): string {
        throw new Error('metadata unavailable');
      },
    };
    const middle = new Error('Request failed');
    Object.defineProperty(middle, 'cause', {
      get() {
        throw new Error('connection closed');
      },
    });

    const error = (
      await formatTestError(
        new Error('operation failed', { cause: unreadable }),
      )
    )[0]!;
    const chain = (
      await formatTestError(
        new Error('Failed to load the user', { cause: middle }),
      )
    )[0]!;

    expect(error.message).toBe('operation failed');
    expect(error).not.toHaveProperty('cause');
    expect(chain.cause!.message).toBe('Request failed');
    expect(chain.cause).not.toHaveProperty('cause');
  });

  it('leaves out a cause that is not an error', async () => {
    for (const cause of [undefined, null, 'timeout', 404, ['a'], { code: 1 }]) {
      const error = (await formatTestError(new Error('failed', { cause })))[0]!;

      expect(error).not.toHaveProperty('cause');
    }
  });

  it('stops at a circular cause chain', async () => {
    const first = new Error('first');
    const second = new Error('second', { cause: first });
    first.cause = second;
    const self = new Error('self');
    self.cause = self;

    const error = (await formatTestError(first))[0]!;

    expect(error.cause).toMatchObject({ message: 'second' });
    expect(error.cause).not.toHaveProperty('cause');
    expect((await formatTestError(self))[0]).not.toHaveProperty('cause');
  });

  it('keeps a cause that several errors of one list share', async () => {
    const root = new Error('connection lost');
    const errors = await formatTestErrors([
      new Error('first query failed', { cause: root }),
      new Error('second query failed', { cause: root }),
    ]);

    expect(errors.map((error) => error.cause?.message)).toEqual([
      'connection lost',
      'connection lost',
    ]);
  });
});
