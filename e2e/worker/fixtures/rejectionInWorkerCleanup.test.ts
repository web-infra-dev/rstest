import { it, registerWorkerCleanup } from '@rstest/core';

registerWorkerCleanup(() => {
  setTimeout(() => {
    Promise.reject(new Error('WORKER_CLEANUP_REJECTION'));
  }, 0);
});

it('finishes before worker cleanup', () => {});
