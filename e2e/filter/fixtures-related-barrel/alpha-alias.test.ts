import { describe, expect, it } from '@rstest/core';
import { renamedAlphaExtra } from './src';

describe('alpha alias', () => {
  it('reads renamed alpha export from barrel', () => {
    expect(renamedAlphaExtra()).toBe('alpha-extra');
  });
});
