import { expect, it } from '@rstest/core';

it('matches the empty string as a property key', () => {
  expect({}).not.toHaveProperty('');
  expect({ undefined: true }).not.toHaveProperty('');
  expect({ '': undefined }).toHaveProperty('', undefined);
  expect(Object.create({ '': 'inherited' })).toHaveProperty('', 'inherited');
});
