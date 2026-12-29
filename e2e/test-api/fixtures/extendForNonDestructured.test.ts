import { expect, test } from '@rstest/core';

const myTest = test.extend<{ db: string }>({
  db: 'db-conn',
});

myTest.for([1])('rejects non-destructured second arg %i', (row, ctx) => {
  expect(row).toBe(1);
  expect(ctx.db).toBe('db-conn');
});

myTest.for([{ id: 1 }])(
  'rejects non-destructured second arg with destructured row $id',
  ({ id }, ctx) => {
    expect(id).toBe(1);
    expect(ctx.db).toBe('db-conn');
  },
);
