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

const test = it.extend<{ resource: undefined }>({
  resource: async ({ onTestFinished, task }, use) => {
    await use(undefined);
    onTestFinished(() => {
      console.log(`[onTestFinished] fixture sees: ${task.result?.status}`);
    });
  },
});

test('fails when an assertion is never awaited', ({ resource: _ }) => {
  void expect.poll(() => 1).toBe(1);
});
