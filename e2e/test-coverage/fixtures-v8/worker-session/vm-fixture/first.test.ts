import { expect, test } from '@rstest/core';
import { closeResource, openResource } from '../src/resource';

const vmTest = test.extend(
  'resource',
  { scope: 'worker' },
  (_context, { onCleanup }) => {
    const resource = openResource();
    onCleanup(() => {
      closeResource(true);
    });
    return resource;
  },
);

vmTest(
  'attributes VM worker-scoped fixture teardown to this file',
  ({ resource }) => {
    expect(resource).toBe('open');
  },
);
