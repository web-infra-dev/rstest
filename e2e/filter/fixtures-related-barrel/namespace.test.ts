import { describe, expect, it } from '@rstest/core';
import * as barrel from './src';

describe('namespace', () => {
  it('consumes entire barrel namespace', () => {
    expect(Object.keys(barrel).sort()).toEqual([
      'alpha',
      'alphaExtra',
      'beta',
      'local',
      'renamedAlphaExtra',
    ]);
  });
});
