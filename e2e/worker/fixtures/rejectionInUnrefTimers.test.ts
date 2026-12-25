import { it } from '@rstest/core';

it('leaves both nested timers unreferenced', () => {
  setTimeout(() => {
    setTimeout(() => {
      Promise.reject(new Error('UNREF_TIMER_REJECTION'));
    }, 0).unref();
  }, 0).unref();
});
