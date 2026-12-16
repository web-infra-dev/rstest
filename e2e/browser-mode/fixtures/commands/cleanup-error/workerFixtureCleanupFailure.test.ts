import { commands } from '@rstest/browser';
import { expect, test } from '@rstest/core';

const workerTest = test.extend(
  'workerValue',
  { scope: 'worker' },
  (_context, { onCleanup }) => {
    onCleanup(async () => {
      await commands.registerFailingCleanup('worker-fixture-cleanup-boom');
    });
    return 'ready';
  },
);

workerTest(
  'fails the file when a worker fixture teardown registers a failing command cleanup',
  ({ workerValue }) => {
    expect(workerValue).toBe('ready');
  },
);
