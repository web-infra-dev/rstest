import { it } from '@rstest/core';

it('schedules another timer while the runner waits for rejections', () => {
  setTimeout(() => {
    setTimeout(() => {
      Promise.reject(new Error('NESTED_TIMER_REJECTION'));
    }, 0);
  }, 0);
});
