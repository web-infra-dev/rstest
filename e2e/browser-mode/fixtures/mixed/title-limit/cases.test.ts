import { describe, expect, test } from '@rstest/core';

const row = { id: 'abcdefghijklmnopqrstuvwxyz'.repeat(2) };
describe.for([row])('suite $id', () => {
  test.each([row])('case $id', (value) => {
    expect(value).toBe(row);
  });
});
