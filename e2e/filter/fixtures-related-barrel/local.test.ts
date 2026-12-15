import { describe, expect, it } from '@rstest/core';
import { local } from './src';

describe('local', () => {
  it('reads local export from barrel', () => {
    expect(local()).toBe('local');
  });
});
