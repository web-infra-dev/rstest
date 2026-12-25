import path from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, rs } from '@rstest/core';
import { createSnapshotSerializer } from 'path-serializer';

process.env.RETEST_SETUP_FLAG = '1';

process.env.NODE_ENV = 'rstest:production';

// A spy left by the previous file must not overwrite this file's stub (#2479).
const fetchForFile = async () => new Response();
rs.stubGlobal('fetch', fetchForFile);
beforeEach(() => {
  expect(globalThis.fetch).toBe(fetchForFile);
  rs.spyOn(globalThis, 'fetch');
});

beforeAll((ctx) => {
  console.log('[beforeAll] root');
  console.log(ctx.filepath);
  expect(ctx.filepath).toContain('.test.ts');
});

expect.addSnapshotSerializer(
  createSnapshotSerializer({
    workspace: path.join(__dirname, '..'),
  }),
);

afterAll(() => {
  console.log('[afterAll] setup');
});
