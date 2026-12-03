import { afterAll, describe, expect, it } from '@rstest/core';
import { createElement } from 'react';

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

class Point {
  x = 1;
}
const compactError = new Error('hi');
// WebKit adds the test module URL as a printable property of every Error.
Reflect.deleteProperty(compactError, 'sourceURL');
it.each([
  [new Map([['a', 1]]), "Map{ 'a' => 1 }"],
  [compactError, 'Error: hi'],
  [new Point(), 'Point{ x: 1 }'],
])('compact value %o', (_value, expected) => {
  expect(expect.getState().currentTestName).toBe(`compact value ${expected}`);
});

it.for([{ ['optional'.repeat(8)]: undefined, id: 1 }])('json %j', () => {
  expect(expect.getState().currentTestName).toBe('json {"id":1}');
});

let childReads = 0;
const children = Array.from({ length: 256 }, (_, index) => String(index));
for (let index = 0; index < children.length; index++) {
  Object.defineProperty(children, index, {
    get() {
      childReads++;
      return String(index);
    },
  });
}
const element = createElement('div', null, children);
childReads = 0;
it.each([element])('element %s', (value) => {
  expect(value).toBe(element);
  expect(childReads).toBe(0);
  expect(expect.getState().currentTestName).toBe('element <div … />');
});

const circularMap = new Map<string, unknown>();
circularMap.set('self', circularMap);
const circularSet = new Set<unknown>();
circularSet.add(circularSet);
const wrappedError = Object.assign(new Error('parse'), { info: circularSet });
it.for([wrappedError])('error %o', (row) => {
  expect(row).toBe(wrappedError);
  expect(expect.getState().currentTestName).toContain('parse');
});

it.each([[Object.assign([1], { id: 'x' })]])('array %o', () => {
  expect(expect.getState().currentTestName).toBe("array [ 1, id: 'x' ]");
});
const nestedLabels = [['a'], ['b']];
it.each([[nestedLabels]])('joined labels %s', (labels) => {
  expect(labels).toBe(nestedLabels);
  expect(expect.getState().currentTestName).toBe('joined labels a,b');
});
const column = {
  get value() {
    throw new Error('column value is not loaded');
  },
};
it.for([{ columns: [column] }])('columns $columns', () => {
  expect(expect.getState().currentTestName).toContain('value: [Getter]');
});

for (const id of ['a', 'b']) {
  const form = new FormData();
  form.append('id', id);
  it.each([
    [new Headers({ 'x-id': id }), `Headers { 'x-id': '${id}' }`],
    [form, `FormData { id: '${id}' }`],
  ])('request %o', (_value, expected) => {
    expect(expect.getState().currentTestName).toBe(`request ${expected}`);
  });
}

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

const wideRow = Object.fromEntries(
  Array.from({ length: 100 }, (_, index) => [`k${index}`, index]),
);
it.for([wideRow])('wide row %o', () => {
  expect(expect.getState().currentTestName).toBe(
    'wide row { k0: 0, k1: 1, k2: 2, k3: 3, k4: 4, … }',
  );
});

const step = { id: 'cases.addComment', schema: 'x'.repeat(100) };
const title = 'case %# %s for $id';
const stepTitle =
  "case 0 { id: 'cases.addComment', …(1) } for cases.addComment";

const prefix = 'parameterized string with a shared prefix '.repeat(2);
it.each([`${prefix}alpha`, `${prefix}bravo`])('label %s', (label) => {
  expect(expect.getState().currentTestName).toBe(`label ${label}`);
});

it.each([step])(title, (row) => {
  expect(row).toBe(step);
  expect(expect.getState().currentTestName).toBe(stepTitle);
});

it.for([step])('for ' + title, (row) => {
  expect(row).toBe(step);
  expect(expect.getState().currentTestName).toBe(`for ${stepTitle}`);
});

describe.each([step])(title, () => {
  it('each suite', () => {
    expect(expect.getState().currentTestName).toBe(`${stepTitle} > each suite`);
  });
});

describe.for([step])('for ' + title, () => {
  it('for suite', () => {
    expect(expect.getState().currentTestName).toBe(
      `for ${stepTitle} > for suite`,
    );
  });
});

it.for<{ label: string; id: string }>`
  label          | id
  ${step.schema} | ${step.id}
`('table %$ $label for $id', (row) => {
  expect(row.label).toBe(step.schema);
  expect(expect.getState().currentTestName).toBe(
    `table 1 ${'x'.repeat(39)}… for cases.addComment`,
  );
});
