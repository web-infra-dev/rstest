import { afterAll, expect, test } from '@rstest/core';
import { runRstestCli } from '../scripts';

const events: string[] = [];

const myTest = test.extend<{
  autoLog: string;
  db: string;
  unused: string;
}>({
  autoLog: [
    async (_, use) => {
      events.push('setup:auto');
      await use('auto');
      events.push('cleanup:auto');
    },
    { auto: true },
  ],
  db: async (_, use) => {
    events.push('setup:db');
    await use('db-conn');
    events.push('cleanup:db');
  },
  unused: async (_, use) => {
    events.push('setup:unused');
    await use('unused');
    throw new Error('unused fixture should not be initialized');
  },
});

myTest.for([1, 2])('resolves fixtures with primitive row %i', (row, { db }) => {
  expect(row).toBeTypeOf('number');
  expect(db).toBe('db-conn');
  events.push(`for-primitive:${row}:${db}`);
});

myTest.for([{ id: 10 }, { id: 20 }])(
  'resolves fixtures with object-destructured row $id',
  ({ id }, { db }) => {
    expect(db).toBe('db-conn');
    events.push(`for-object:${id}:${db}`);
  },
);

myTest.for([1, 2])(
  'allows omitting second arg in test.for while running auto fixtures (%i)',
  (row) => {
    expect(row).toBeGreaterThan(0);
    events.push(`for-omit:${row}`);
  },
);

myTest.for([1])(
  'allows underscore-prefixed second arg in test.for (%i)',
  (row, _ctx) => {
    expect(row).toBe(1);
    expect(_ctx.task.name).toContain('underscore-prefixed');
    events.push('for-underscore');
  },
);

myTest.each([1, 2])(
  'runs test.each with primitive row %i and auto fixtures',
  (row) => {
    expect(row).toBeTypeOf('number');
    events.push(`each-primitive:${row}`);
  },
);

myTest.each([
  [1, 'a'],
  [2, 'b'],
])('runs test.each with tuple row %i %s and auto fixtures', (num, str) => {
  expect(num).toBeTypeOf('number');
  expect(str).toBeTypeOf('string');
  events.push(`each-tuple:${num}:${str}`);
});

afterAll(() => {
  expect(events).toEqual([
    'setup:auto',
    'setup:db',
    'for-primitive:1:db-conn',
    'cleanup:db',
    'cleanup:auto',
    'setup:auto',
    'setup:db',
    'for-primitive:2:db-conn',
    'cleanup:db',
    'cleanup:auto',
    'setup:auto',
    'setup:db',
    'for-object:10:db-conn',
    'cleanup:db',
    'cleanup:auto',
    'setup:auto',
    'setup:db',
    'for-object:20:db-conn',
    'cleanup:db',
    'cleanup:auto',
    'setup:auto',
    'for-omit:1',
    'cleanup:auto',
    'setup:auto',
    'for-omit:2',
    'cleanup:auto',
    'setup:auto',
    'for-underscore',
    'cleanup:auto',
    'setup:auto',
    'each-primitive:1',
    'cleanup:auto',
    'setup:auto',
    'each-primitive:2',
    'cleanup:auto',
    'setup:auto',
    'each-tuple:1:a',
    'cleanup:auto',
    'setup:auto',
    'each-tuple:2:b',
    'cleanup:auto',
  ]);
});

test('reports non-destructured second argument in test.extend().for()', async () => {
  const { cli, expectExecFailed, expectStderrLog } = await runRstestCli({
    command: 'rstest',
    args: ['run', 'fixtures/extendForNonDestructured.test.ts'],
    options: {
      nodeOptions: {
        cwd: __dirname,
      },
    },
  });

  await expectExecFailed();
  expectStderrLog(
    /Second argument must use the object destructuring pattern: ctx/,
  );
  const matches = cli.stderr.match(
    /Second argument must use the object destructuring pattern: ctx/g,
  );
  expect(matches).toHaveLength(2);
});
