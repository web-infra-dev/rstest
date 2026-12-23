import { isMainThread } from 'node:worker_threads';

it('keeps the threads pool when overriding maxWorkers', () => {
  expect(isMainThread).toBe(false);
});
