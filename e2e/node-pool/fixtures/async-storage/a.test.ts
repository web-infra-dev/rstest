import { it } from '@rstest/core';
import { logStoragesPerAsyncResource } from './countStorages';

it('logs the storages copied into a new async resource', () => {
  logStoragesPerAsyncResource();
});
