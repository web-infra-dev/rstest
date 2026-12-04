import assert from 'node:assert/strict';
import { registerFileCleanup, registerWorkerCleanup } from '@rstest/core';

assert.equal(globalThis.RSTEST_API, undefined);
for (const [scope, register] of [
  ['file', registerFileCleanup],
  ['worker', registerWorkerCleanup],
]) {
  const unregister = register(() =>
    assert.fail(`Cancelled ${scope} cleanup ran`),
  );
  assert.equal(unregister(), true);
  register(() => {
    process.stdout.write(`PRELOAD_CLEANUP_${scope}\n`);
  });
}
