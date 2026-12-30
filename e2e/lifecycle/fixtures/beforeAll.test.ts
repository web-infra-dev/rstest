import { beforeAll, describe, expect, it } from '@rstest/core';
import { sleep } from '../../scripts';

beforeAll((ctx) => {
  // `ctx.filepath` is the OS-native test path, equal to `__filename` (#1465).
  expect(ctx.filepath).toBe(__filename);
  expect(ctx.project).toBe('rstest');
  expect(ctx.name).toBeUndefined();
  console.log('[beforeAll] root');
});

beforeAll(async () => {
  await sleep(100);
  console.log('[beforeAll] root async');
});

describe('level A', () => {
  it('it in level A', () => {
    expect(1 + 1).toBe(2);
  });

  beforeAll((ctx) => {
    expect(ctx.project).toBe('rstest');
    expect(ctx.name).toBe('level A');
    console.log('[beforeAll] in level A');
  });

  describe('level B-A', () => {
    it('it in level B-A', () => {
      expect(2 + 1).toBe(3);
    });

    beforeAll(() => {
      console.log('[beforeAll] in level B-A');
    });
  });

  describe('level B-B', () => {
    it('it in level B-B', () => {
      expect(2 + 2).toBe(4);
    });

    beforeAll(() => {
      console.log('[beforeAll] in level B-B');
    });
  });
});
