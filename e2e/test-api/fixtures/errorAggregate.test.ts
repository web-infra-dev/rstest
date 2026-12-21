import { it } from '@rstest/core';

it('reports each failure', () => {
  throw new AggregateError([
    new TypeError('read failed'),
    new Error('close failed'),
  ]);
});
