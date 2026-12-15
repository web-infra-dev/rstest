import { describe, expect, it } from '@rstest/core';
import { beta } from './src';

describe('beta', () => {
  it('reads beta from barrel without depending on alpha', () => {
    expect(beta()).toBe('beta');
  });
});
