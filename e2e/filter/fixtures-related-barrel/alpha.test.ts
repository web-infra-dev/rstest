import { describe, expect, it } from '@rstest/core';
import { alpha } from './src';

describe('alpha', () => {
  it('reads alpha from barrel', () => {
    expect(alpha()).toBe('alpha');
  });
});
