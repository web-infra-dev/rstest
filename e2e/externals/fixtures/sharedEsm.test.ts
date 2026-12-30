import { expect, it } from '@rstest/core';
import fromCjs from 'shared-cjs-consumer';
import fromEsm from 'shared-esm-consumer';

it('loads external ESM and CJS consumers sharing an ES module', () => {
  expect(fromEsm).toBe('shared-esm-ok');
  expect(fromCjs).toBe('shared-esm-ok');
});
