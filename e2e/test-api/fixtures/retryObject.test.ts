import { expect, it } from '@rstest/core';

let transientAttempts = 0;
it('retries when error matches condition', () => {
  transientAttempts++;
  if (transientAttempts === 1) {
    throw new Error('TRANSIENT network glitch');
  }
  expect(transientAttempts).toBe(2);
});

let fatalAttempts = 0;
it('does not retry when error does not match condition', () => {
  fatalAttempts++;
  throw new Error(`fatal failure attempt ${fatalAttempts}`);
});
