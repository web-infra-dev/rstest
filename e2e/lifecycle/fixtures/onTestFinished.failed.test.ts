import { afterEach, describe, expect, it, onTestFinished } from '@rstest/core';

describe('level A', () => {
  it('it in level A', () => {
    expect(1 + 1).toBe(2);

    onTestFinished(() => {
      throw new Error('onTestFinished failed');
    });
  });

  it('runs the other callbacks when one throws', () => {
    onTestFinished(() => {
      console.log('[onTestFinished] registered first');
    });
    onTestFinished(() => {
      throw new Error('second callback threw');
    });
    onTestFinished(() => {
      console.log('[onTestFinished] registered third');
    });
  });

  afterEach(() => {
    console.log('[afterEach] in level A');
  });
});
