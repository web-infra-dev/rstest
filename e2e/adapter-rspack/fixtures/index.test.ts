import { runInNewContext } from 'node:vm';
import { expect, it } from '@rstest/core';

const externalPath: typeof import('node:path') = require('strip-ansi');
const {
  default: fallbackValue,
}: { default: string } = require('adapter-fallback');
const {
  default: tsconfigReferenceValue,
}: { default: string } = require('adapter-tsconfig-reference');

it('applies Rspack externals', () => {
  expect(externalPath.basename('/tmp/example.ts')).toBe('example.ts');
});

it('applies Rspack-only resolve options', () => {
  expect(fallbackValue).toBe('resolved by Rspack fallback');
});

it('applies resolve.tsConfig references', () => {
  expect(tsconfigReferenceValue).toBe('resolved by Rspack fallback');
});

it('keeps serialized functions independent of SWC helpers', () => {
  const copy = (items: Set<number>) => [...items];
  expect(runInNewContext(`(${copy})(new Set([1, 2]))`)).toEqual([1, 2]);
});
