import { format as nodeFormat } from 'node:util';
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

it('stops reading a shared graph when a title substitution fills its budget', () => {
  const leaf = { value: 'a fairly long leaf value' };
  let graph: object = leaf;
  let reads = 0;
  for (let depth = 0; depth < 12; depth++) {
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
    const name = formatName(specifier, [graph], 0, 32);
    expect(name.length).toBeLessThanOrEqual(32);
    expect(name).toMatch(/…|\[Object\]/);
    expect(reads).toBeLessThan(100);
  }
  for (const container of [
    Object.assign(new Error('x'), { detail: graph }),
    { inspect: () => graph },
    { [Symbol.toStringTag]: 'Schema', detail: graph },
  ]) {
    reads = 0;
    expect(formatName('%o', [container], 0, 32).length).toBeLessThanOrEqual(32);
    expect(reads).toBeLessThan(100);
  }
});

it('bounds repeated reads when previewing a map with shared values', () => {
  let graph: object = {};
  let reads = 0;
  for (let depth = 0; depth < 12; depth++) {
    graph = new Proxy(
      { left: graph, right: graph },
      {
        get(target, key, receiver) {
          if (key === 'left' || key === 'right') reads++;
          return Reflect.get(target, key, receiver);
        },
      },
    );
  }
  const map = new Map([['graph', graph]]);
  expect(formatName('%o', [map], 0).length).toBeLessThanOrEqual(40);
  expect(reads).toBeLessThan(100);
});

it('stops reading wide records once the title preview is full', () => {
  for (const row of [{}, { [Symbol.toStringTag]: 'Schema' }]) {
    let reads = 0;
    for (let index = 0; index < 1000; index++) {
      Object.defineProperty(row, `k${index}`, {
        enumerable: true,
        get() {
          reads++;
          return index;
        },
      });
    }
    let inspected = 0;
    const observed = new Proxy(row, {
      getOwnPropertyDescriptor(target, key) {
        inspected++;
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    const title = formatName('%o', [observed], 0);
    expect(inspected).toBeLessThan(20);
    expect(reads).toBe(0);
    expect(title).toContain('k0: [Getter]');
    expect(title).toContain(', … }');
  }
});

it('counts only omitted enumerable properties on small records', () => {
  const row = Object.defineProperty(
    { id: 1, label: 'x'.repeat(80), [Symbol('extra')]: true },
    'hidden',
    { value: true },
  );
  expect(formatName('%o', [row], 0)).toBe('{ id: 1, …(2) }');
});

it('preserves visible fields after long non-enumerable keys on wide records', () => {
  const row = {};
  for (let i = 0; i < 25; i++) {
    Object.defineProperty(row, 'hidden'.repeat(10) + i, { value: i });
  }
  Object.assign(row, { id: 'a' });
  expect(formatName('%o', [row], 0)).toBe("{ id: 'a' }");
});

it('shows accessor descriptors without reading the property', () => {
  const row = {
    get read() {
      throw new Error('unexpected read');
    },
    set write(_value: string) {},
    get both() {
      throw new Error('unexpected read');
    },
    set both(_value: string) {},
  };
  expect(formatName('%o', [row], 0, 100)).toBe(
    '{ read: [Getter], write: [Setter], both: [Getter/Setter] }',
  );
});

it('previews wide BigInt typed arrays without collecting their properties', () => {
  const values = new BigInt64Array(1000);
  Object.defineProperty(values, 'extra', {
    enumerable: true,
    get() {
      throw new Error('read past the preview');
    },
  });
  const title = formatName('%o', [values], 0);
  expect(title).toContain('BigInt64Array');
  expect(title.length).toBeLessThanOrEqual(40);
});

it('abbreviates objects with repeated long string values', () => {
  const text = "'".repeat(100_000);
  const row = { id: 1, values: Array(20).fill(text) };
  expect(formatName('%s', [row], 0)).toContain('id: 1');
  expect(formatName('%o', [row], 0).length).toBeLessThanOrEqual(40);
});

it('preserves short array properties and ordinary constructor fields', () => {
  const array = Object.assign([1], { id: 'x' });
  for (const specifier of ['%o', '%O']) {
    expect(formatName(specifier, [array], 0)).toBe("[ 1, id: 'x' ]");
    expect(formatName(specifier, [{ constructor: { name: 'x' } }], 0)).toBe(
      "{ constructor: { name: 'x' } }",
    );
  }
});

it('keeps short typed arrays and escaped strings compatible with existing titles', () => {
  const bytes = new Uint8Array([0, 1]);
  for (const specifier of ['%s', '%o', '%O']) {
    expect(formatName(specifier, [bytes], 0)).toBe(
      formatName(specifier, [bytes], 0, 0),
    );
  }
  expect(formatName('%o', ["it's"], 0)).toBe("'it\\'s'");
});

it('retains the original formatting of small built-in values and nested rows', () => {
  const values = [
    new Map([['key', { ok: true }]]),
    new Set([1, 'a']),
    new TypeError('oops'),
    new URLSearchParams('a=1'),
    new Date(NaN),
    Object(1),
    { [Symbol('id')]: 1 },
    [['a'], ['b']],
  ];
  for (const value of values) {
    for (const token of ['%s', '%o', '%O']) {
      expect(formatName(token, [value], 0)).toBe(
        formatName(token, [value], 0, 0),
      );
    }
  }
});

it('joins short nested scalar arrays for %s at either title limit', () => {
  const shared = ['a'];
  const sparse = Array<string>(2);
  sparse[1] = 'b';
  for (const limit of [40, 0]) {
    expect(formatName('%s', [[shared, ['b']]], 0, limit)).toBe('a,b');
    expect(() => formatName('%s', [[Symbol('id')]], 0, limit)).toThrow(
      TypeError,
    );
    expect(formatName('$labels', { labels: [shared, ['b']] }, 0, limit)).toBe(
      'a,b',
    );
    expect(
      formatName(
        '%s',
        [[shared, shared, sparse, [null, undefined, 3n]]],
        0,
        limit,
      ),
    ).toBe('a,a,,b,,,3');
    expect(formatName('%o', [[shared, ['b']]], 0, limit)).toBe(
      "[ [ 'a' ], [ 'b' ] ]",
    );
  }
});

it('keeps distinct short values stored in internal slots visible', () => {
  for (const value of [
    Object(1),
    Object(true),
    Object(2n),
    new URLSearchParams('a=1'),
    new URLSearchParams('a=2'),
  ]) {
    expect(formatName('%o', [value], 0)).toBe(formatName('%o', [value], 0, 0));
  }
});

it('keeps native formatting for repeated short form fields', () => {
  const form = new FormData();
  form.append('id', 'a');
  form.append('id', 'b');
  for (const specifier of ['%s', '%o', '%O']) {
    const original = formatName(specifier, [form], 0, 0);
    expect(formatName(specifier, [form], 0)).toBe(
      original.length > 40 ? original.slice(0, 39) + '…' : original,
    );
  }
});

it('stops iterating form fields when the preview is full', () => {
  const form = new FormData();
  let reads = 0;
  Object.defineProperty(form, Symbol.iterator, {
    *value() {
      while (reads < 100) yield ['id', String(reads++)];
    },
  });
  const name = formatName('%o', [form], 0);
  expect(name).toContain("id: '0'");
  expect(name).toContain('…');
  expect(reads).toBeLessThan(5);
});

it('can list form rows whose iterator rejects the receiver', () => {
  const form = new Proxy(new FormData(), {
    get(target, key, receiver) {
      if (key === Symbol.iterator) throw new TypeError('invalid receiver');
      return Reflect.get(target, key, receiver);
    },
  });
  expect(formatName('%o', [form], 0)).toBe('FormData { … }');
});

it('previews collections backed by a proxy without requiring native internal slots', () => {
  const value = new Proxy(new Map([['id', 1]]), {
    get(target, key) {
      const field = Reflect.get(target, key, target);
      return typeof field === 'function' ? field.bind(target) : field;
    },
  });
  expect(formatName('%o', [value], 0)).toContain("'id' => 1");
  const row = new Proxy([1, 2], {
    ownKeys() {
      throw new Error('enumeration disabled');
    },
  });
  expect(formatName('%o', [row], 0)).toBe('[ 1, 2 ]');
});

it('keeps short class fields and explicit labels and skips inherited inspectors', () => {
  class Point {
    x = 1;
  }
  class CustomPoint extends Point {
    [Symbol.for('nodejs.util.inspect.custom')]() {
      throw Error('unexpected inspection');
    }
  }
  class Label extends Point {
    override toString() {
      return 'explicit label';
    }
  }
  const label = new Label();
  expect(formatName('%o', [label], 0)).toBe('Label{ x: 1 }');
  expect(formatName('%s', [label], 0)).toBe('explicit label');
  const point = new Point();
  for (const token of ['%s', '%o', '%O']) {
    expect(formatName(token, [point], 0)).toBe('Point{ x: 1 }');
  }
  expect(formatName('%o', [{ point }], 0)).toBe('{ point: Point{ x: 1 } }');
  expect(formatName('%o', [new CustomPoint()], 0)).toContain('CustomPoint');
});

it('omits absent JSON fields without spending the title budget on their keys', () => {
  const row = {
    ['optional'.repeat(8)]: undefined,
    ['callback'.repeat(8)]: () => 1,
    ['symbol'.repeat(8)]: Symbol(),
    ['toJSON'.repeat(8)]: { toJSON: () => undefined },
    id: 1,
  };
  expect(formatName('%j', [row], 0)).toBe('{"id":1}');
  expect(formatName('%j', [[undefined, () => 1, Symbol()]], 0)).toBe(
    '[null,null,null]',
  );
  expect(formatName('%j', [Array(100).fill(undefined)], 0)).toBe('…');
});

it('ignores Symbol.toStringTag getters when formatting JSON', () => {
  const row = {
    id: 1,
    get [Symbol.toStringTag]() {
      throw Error('tag read');
    },
  };
  expect(formatName('%j', [row], 0)).toBe('{"id":1}');
});

it('limits individual substitutions and preserves complete Unicode characters', () => {
  expect(formatName('%s / %s %#', ['abcde', 'hello'], 2, 4)).toBe(
    'abcde / hello 2',
  );
  expect(formatName('row $id', { id: 'a🔥bc' }, 0, 3)).toBe('row a…');
  expect(formatName('%s', ['1234'], 0, 4)).toBe('1234');
  expect(formatName('%s', ['1234'], 0, 1)).toBe('1234');
  expect(formatName('$id', { id: '1234' }, 0, 1)).toBe('…');
  expect(formatName('%s', ['1234'], 0, 0)).toBe('1234');
});

it('previews nested arrays without joining the entire graph', () => {
  const row = {
    id: [
      'prefix',
      {
        toString() {
          throw Error('unexpected coercion');
        },
      },
    ],
  };
  for (const name of [
    formatName('$id', row, 0),
    formatName('%s', [row.id], 0),
  ]) {
    expect(name).toContain('prefix');
  }
  let nested: unknown = 'end';
  for (let depth = 0; depth < 10_000; depth++) nested = [nested];
  expect(formatName('%s', [nested], 0)).toBe('[ [ [Array] ] ]');

  let leafReads = 0;
  let shared: unknown[] = new Proxy(['x'], {
    get(target, key, receiver) {
      if (key === '0') leafReads++;
      return Reflect.get(target, key, receiver);
    },
  });
  for (let depth = 0; depth < 16; depth++) shared = [shared, shared];
  expect(formatName('%s', [shared], 0)).toContain('[Array]');
  expect(leafReads).toBeLessThan(40);

  const custom = Object.assign(['ignored'], { join: () => 'joined' });
  expect(formatName('$id', { id: custom }, 0)).toBe('joined');
  expect(formatName('%s', [custom], 0)).toBe('joined');
});

it('preserves JSON omission, array slots and toJSON keys for short values', () => {
  const value = {
    omit: { toJSON: () => undefined },
    slots: [undefined, { toJSON: (key: string) => key }],
  };
  expect(formatName('%j', value, 0)).toBe(JSON.stringify(value));
});

it('uses a bounded preview without invoking Node inspection hooks', () => {
  const hook = rs.fn(() => 'label');
  const value = { [Symbol.for('nodejs.util.inspect.custom')]: hook };
  for (const specifier of ['%s', '%o', '%O']) {
    expect(formatName(specifier, [value], 0).length).toBeLessThanOrEqual(40);
  }
  expect(hook).not.toHaveBeenCalled();
  expect(formatName('%o', [value], 0, 0)).toBe('label');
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
