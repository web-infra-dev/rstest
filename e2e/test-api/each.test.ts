import { afterAll, describe, expect, it } from '@rstest/core';

const logs: string[] = [];

// Not every row is an array, so each row must arrive whole — the array row too.
const mixedTable = [null, 42, ['a']];
const mixedReceived: unknown[] = [];

afterAll(() => {
  expect(logs.length).toBe(17);
  expect(mixedReceived).toEqual(mixedTable);
});

it.each([
  { a: 1, b: 1, expected: 2 },
  { a: 1, b: 2, expected: 3 },
  { a: 2, b: 1, expected: 3 },
])('add($a, $b) -> $expected', ({ a, b, expected }) => {
  expect(a + b).toBe(expected);
  logs.push('executed');
});

it.each([
  [2, 1, 3],
  [2, 2, 4],
  [3, 1, 4],
])('case-%# add(%i, %i) -> %i', (a, b, expected) => {
  expect(a + b).toBe(expected);
  logs.push('executed');
});

it.each([1, 2, 3])('test number %i', (a) => {
  expect(a).toBeTypeOf('number');
});

// Template table syntax
it.each<{ a: number; b: number; expected: number }>`
  a    | b    | expected
  ${1} | ${2} | ${3}
  ${2} | ${3} | ${5}
`('template add($a, $b) -> $expected', ({ a, b, expected }) => {
  expect(a + b).toBe(expected);
  logs.push('executed');
});

it.each<{ input: string; expected: number }>`
  input       | expected
  ${'hello'}  | ${5}
  ${'world!'} | ${6}
  ${''}       | ${0}
`('template string length $input -> $expected', ({ input, expected }) => {
  expect(input.length).toBe(expected);
  logs.push('executed');
});

it.each`
  value
  ${true}
  ${false}
`('template single column $value', ({ value }) => {
  expect(typeof value).toBe('boolean');
  logs.push('executed');
});

it.each([{ value: null }])('nullable $value', () => {
  expect(expect.getState().currentTestName).toBe('nullable null');
  logs.push('executed');
});

// `%s`, `%o` and `%O` print an object like `util.format`, not `[object Object]`.
it.each([[{ a: 1 }, ['x', 2]]])('object %o and array %O', () => {
  expect(expect.getState().currentTestName).toBe(
    "object { a: 1 } and array [ 'x', 2 ]",
  );
  logs.push('executed');
});

it.each([{ a: { b: 1 } }])('row %s', () => {
  expect(expect.getState().currentTestName).toBe('row { a: { b: 1 } }');
  logs.push('executed');
});

describe.each([[{ id: 1 }]])('suite %o', () => {
  it('uses the formatted suite name', () => {
    expect(expect.getState().currentTestName).toBe(
      'suite { id: 1 } > uses the formatted suite name',
    );
    logs.push('executed');
  });
});

it.each(mixedTable)('mixed table case %#', (value) => {
  mixedReceived.push(value);
});

for (const specifier of ['%s', '%o', '%O']) {
  it.each([{ price: '$10' }, { price: '$20' }])(
    `price $price: ${specifier}`,
    ({ price }) => {
      expect(expect.getState().currentTestName).toBe(
        `price ${price}: { price: '${price}' }`,
      );
    },
  );
}

describe.each([{ label: '%s $missing' }])('suite %o', () => {
  it('preserves placeholder text in values', () => {
    expect(expect.getState().currentTestName).toBe(
      "suite { label: '%s $missing' } > preserves placeholder text in values",
    );
  });
});

const circularMap = new Map<string, unknown>();
circularMap.set('self', circularMap);
const circularSet = new Set<unknown>();
circularSet.add(circularSet);
const circularArray: unknown[] = [];
circularArray.push(circularArray);

for (const specifier of ['%o', '%O']) {
  it.each([[circularMap], [circularSet], [circularArray]])(
    `circular collection %# ${specifier}`,
    () => {
      expect(expect.getState().currentTestName).toContain('[Circular]');
    },
  );
}

describe.each([circularMap, circularSet])('circular suite %# %s', () => {
  it('collects circular values', () => {
    expect(expect.getState().currentTestName).toContain('[Circular]');
  });
});

let sharedGraph: object = { value: 'leaf' };
for (let depth = 0; depth < 20; depth++) {
  sharedGraph = { left: sharedGraph, right: sharedGraph };
}
it.for([sharedGraph])('dag object %o', (value) => {
  expect(value).toBe(sharedGraph);
  const name = expect.getState().currentTestName!;
  expect(name).toContain('[Object]');
  expect(name.length).toBeLessThanOrEqual(520);
});

it.for([sharedGraph])('dag json %j', (value) => {
  expect(value).toBe(sharedGraph);
  const name = expect.getState().currentTestName!;
  expect(name).toMatch(/^dag json \{"left":.*…$/);
  expect(name.length).toBeLessThanOrEqual(520);
});

const longLabel =
  'parameterized label longer than 40 characters stays intact for filtering';
it.each([longLabel])('label %s', (value) => {
  expect(value).toBe(longLabel);
  expect(expect.getState().currentTestName).toBe(`label ${longLabel}`);
});

const caseId = Object.assign([1], {
  toString: () => 42,
  [Symbol.toPrimitive]: () => 'other',
});
it.for([{ id: caseId }])('custom id $id', () => {
  expect(expect.getState().currentTestName).toBe('custom id 42');
});

it.each([{ naïve: 1, 名前: 'Ada' }])('$naïve and $名前', () => {
  expect(expect.getState().currentTestName).toBe('1 and Ada');
});

it.each([{ count: 3, task: { ms: 4 } }])(
  '共$count个，耗时$task.ms毫秒.',
  () => {
    expect(expect.getState().currentTestName).toBe('共3个，耗时4毫秒.');
  },
);

const proxyRow = new Proxy(
  {},
  {
    get: (_, key) => (key === 'count' ? 3 : undefined),
  },
);
it.each([proxyRow])('共$count个', () => {
  expect(expect.getState().currentTestName).toBe('共3个');
});

it.each([
  { task: null, count: 3 },
  { task: {}, count: 7 },
])('$task.ms毫秒和$count个', ({ count }) => {
  expect(expect.getState().currentTestName).toBe(`undefined毫秒和${count}个`);
});

it.for([{ value: 1 }])('returns $value.', () => {
  expect(expect.getState().currentTestName).toBe('returns 1.');
});

const growing: unknown[] = [
  {
    toJSON() {
      growing.push(2);
      return 1;
    },
  },
];
it.each([[growing]])('json array %j', () => {
  expect(expect.getState().currentTestName).toBe('json array [1]');
});

interface TemplateCase {
  a: number;
  b: number;
  expected: number;
}

it.each<TemplateCase>`
  a    | b    | expected
  ${1} | ${2} | ${3}
`('template interface generic $a + $b = $expected', ({ a, b, expected }) => {
  expect(a + b).toBe(expected);
});

it.each`
  a    | b    | expected
  ${2} | ${3} | ${5}
`(
  'template inline parameter type $a + $b = $expected',
  ({ a, b, expected }: TemplateCase) => {
    expect(a + b).toBe(expected);
  },
);

describe.each<TemplateCase>`
  a    | b    | expected
  ${3} | ${4} | ${7}
`('describe template interface $a + $b', ({ a, b, expected }) => {
  it('adds values', () => {
    expect(a + b).toBe(expected);
  });
});

const jsonRow = {
  first: {
    toJSON() {
      Object.defineProperty(jsonRow, 'second', { enumerable: false });
      return 1;
    },
  },
  second: 2,
};
it.for([jsonRow])('json keys %j', () => {
  expect(expect.getState().currentTestName).toBe(
    'json keys {"first":1,"second":2}',
  );
});

let inspectedBaseConstructor = false;
let deepPrototype: object = new Proxy(
  {},
  {
    getOwnPropertyDescriptor(target, key) {
      if (key === 'constructor') inspectedBaseConstructor = true;
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  },
);
for (let depth = 0; depth < 300; depth++) {
  deepPrototype = Object.create(deepPrototype);
}
const deepRow = Object.assign(Object.create(deepPrototype), { id: 1 });
it.for([deepRow])('deep prototype %j', () => {
  expect(expect.getState().currentTestName).toBe('deep prototype {"id":1}');
  expect(inspectedBaseConstructor).toBe(false);
});

for (const [value, placeholder, expected] of [
  [['item'], '%s', 'item'],
  [Object.assign([1], { toString: () => 'array-id' }), '%s', 'array-id'],
  [{ toString: () => 'object-id' }, '%s', 'object-id'],
  [{ id: 1 }, '%o', '{ id: 1 }'],
] as const) {
  let reachedBase = false;
  let proto: object = new Proxy(Object.create(Object.getPrototypeOf(value)), {
    getPrototypeOf(target) {
      reachedBase = true;
      return Reflect.getPrototypeOf(target);
    },
  });
  for (let depth = 0; depth < 300; depth++) proto = Object.create(proto);
  Object.setPrototypeOf(value, proto);
  it.for<[object]>([[value]])(`deep prototype ${placeholder}`, () => {
    expect(expect.getState().currentTestName).toBe(
      `deep prototype ${expected}`,
    );
    expect(reachedBase).toBe(false);
  });
}

const wideRow = Object.fromEntries(
  Array.from({ length: 100 }, (_, i) => [`k${i}`, i]),
);
it.for([wideRow])('wide row %o', () => {
  const name = expect.getState().currentTestName!;
  expect(name).toContain('wide row { k0: 0, k1: 1,');
  expect(name.endsWith(', … }')).toBe(true);
});

it.each([['row']])('__rstest_escaped_%__ %% %s %# %$', () => {
  expect(expect.getState().currentTestName).toBe(
    '__rstest_escaped_%__ % row 0 1',
  );
});
