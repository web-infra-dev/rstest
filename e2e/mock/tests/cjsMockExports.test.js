import { expect, it, rs } from '@rstest/core';
import callable, { extra } from '../src/cjsExports/callable.cjs';
import selfDefault from '../src/cjsExports/selfDefault.cjs';
import withDefaultMember from '../src/cjsExports/defaultMember.cjs';

rs.mock('../src/cjsExports/callable.cjs');
rs.mock('../src/cjsExports/selfDefault.cjs', { spy: true });
rs.mock('../src/cjsExports/defaultMember.cjs');

it('shares a callable automock and its calls across import and require', async () => {
  const required = require('../src/cjsExports/callable.cjs');
  expect(required).toBe(callable);
  expect(rs.requireMock('../src/cjsExports/callable.cjs')).toBe(required);
  expect((await import('../src/cjsExports/callable.cjs')).default).toBe(
    required,
  );
  const ns = await rs.importMock('../src/cjsExports/callable.cjs');
  expect(ns.default).toBe(required);
  expect(ns.extra).toBe(extra);
  expect(rs.isMockFunction(extra)).toBe(true);
  required.mockReturnValue('mock');
  expect(callable('input')).toBe('mock');
  expect(required).toHaveBeenCalledExactlyOnceWith('input');
});

it('keeps a self-referencing default on a CommonJS spy', () => {
  const required = require('../src/cjsExports/selfDefault.cjs');
  expect(required).toBe(selfDefault);
  expect(required.default).toBe(required);
  expect(selfDefault('real')).toBe('real');
  expect(required).toHaveBeenCalledExactlyOnceWith('real');
});

it('keeps an ordinary CommonJS default property on the exported object', async () => {
  const required = require('../src/cjsExports/defaultMember.cjs');
  const ns = await rs.importMock('../src/cjsExports/defaultMember.cjs');
  expect(required.default).toBe('member');
  expect(withDefaultMember).toBe(required);
  expect(ns.default).toBe(required);
});

it('preserves array exports when spying on an already-loaded module', async () => {
  const original = require('../src/cjsExports/array.cjs');
  rs.doMock('../src/cjsExports/array.cjs', { spy: true });
  const required = require('../src/cjsExports/array.cjs');
  expect(Array.isArray(required)).toBe(true);
  expect(required).not.toBe(original);
  expect(required).toEqual([1, 2]);
  expect((await import('../src/cjsExports/array.cjs')).default).toBe(required);
  required.push(3);
  rs.doUnmock('../src/cjsExports/array.cjs');
  expect(require('../src/cjsExports/array.cjs')).toEqual([1, 2]);
});

it('can automock a module that exports undefined', async () => {
  rs.doMock('../src/cjsExports/undefined.cjs', { mock: true });
  expect(require('../src/cjsExports/undefined.cjs')).toBeUndefined();
  const ns = await rs.importMock('../src/cjsExports/undefined.cjs');
  expect(Object.hasOwn(ns, 'default')).toBe(true);
  expect(ns.default).toBeUndefined();
});
