import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import { threadId } from 'node:worker_threads';
import { rs } from '@rstest/core';

// Without AsyncContextFrame, Node calls this internal method once per active
// storage for every async resource it creates.
const prototype = AsyncLocalStorage.prototype as unknown as {
  _propagate: () => void;
};

export const logStoragesPerAsyncResource = (): void => {
  const propagate = rs.spyOn(prototype, '_propagate');
  new AsyncResource('probe');
  const { length } = propagate.mock.calls;
  propagate.mockRestore();
  console.log(`worker ${process.pid}:${threadId} storages ${length}`);
};
