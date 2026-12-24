import { beforeAll, expect } from '@rstest/core';
import { requireByName } from './helper';

// CommonJS output resolves this name from the emitted chunk.
const name =
  process.env.RSTEST_OUTPUT_MODULE === 'false'
    ? undefined
    : requireByName('./name.cjs');

beforeAll(() => {
  expect([undefined, 'b']).toContain(name);
});
