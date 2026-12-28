import { it } from '@rstest/core';

it('leaves a rejection in a microtask without scheduling a timer', () => {
  queueMicrotask(() => {
    Promise.reject(new Error('MICROTASK_REJECTION'));
  });
});
