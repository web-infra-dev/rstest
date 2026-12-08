import { describe, expect, it } from '@rstest/core';

describe('test snapshot allowOnly', () => {
  it.only('focused snapshot test', () => {
    expect('hello world').toMatchSnapshot();
  });
});
