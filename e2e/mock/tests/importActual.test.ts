import { afterAll, expect, it, rs } from '@rstest/core';
import axiosActual from 'axios' with { rstest: 'importActual' };
import axios from 'axios';
import { b as bActual } from '../src/b' with { rstest: 'importActual' };
import { b } from '../src/b';
import dataActual from '../src/data.json' with { rstest: 'importActual' };
import data from '../src/data.json';

// #region axios
rs.mock('axios');

afterAll(() => {
  rs.doUnmock('../src/b');
  rs.doUnmock('../src/c');
  rs.doUnmock('../src/d');
  rs.doUnmock('../src/data.json');
});

it('mocked axios (axios is externalized)', async () => {
  await axios.get('string');
  expect(axios.get).toHaveBeenCalledWith('string');
  // @ts-expect-error
  expect(axios.mocked).toBe('axios_mocked');
  expect(axios.post).toBeUndefined();
});

it('use `importActual` attributes to import actual axios', () => {
  expect(rs.isMockFunction(axiosActual.get)).toBe(false);
  // @ts-expect-error
  expect(axiosActual.mocked).toBeUndefined();
  expect(typeof axiosActual.AxiosHeaders).toBe('function');
});

it('use `rs.importActual` to import actual axios', async () => {
  const axiosRsActual = await rs.importActual<typeof axios>('axios');
  expect(rs.isMockFunction(axiosRsActual.get)).toBe(false);
  // @ts-expect-error
  expect(axiosRsActual.mocked).toBeUndefined();
  expect(typeof axiosRsActual.AxiosHeaders).toBe('function');
});
// #endregion

// #region ../src/b
rs.mock('../src/b', () => {
  return { b: 'b_mocked' };
});

it('mocked ../src/b', () => {
  expect(b).toBe('b_mocked');
});

it('use `importActual` to import actual ../src/b', () => {
  expect(bActual).toBe(2);
});

it('use `rs.importActual` to import actual ../src/b', async () => {
  const { b: bRsActual } =
    await rs.importActual<typeof import('../src/b')>('../src/b');
  expect(bRsActual).toBe(2);
});
// #endregion

// #region ../src/data.json
rs.mock('../src/data.json', () => {
  return { ...dataActual, a: 100 };
});

it('mocked ../src/data.json keeps actual values via `importActual`', async () => {
  expect(data.a).toBe(100);
  expect(data.b).toBe(2);
  expect(dataActual).toEqual({ a: 1, b: 2 });

  const actual =
    await rs.importActual<typeof import('../src/data.json')>(
      '../src/data.json',
    );
  expect(actual).toEqual({ a: 1, b: 2 });
});
// #endregion

it('explains how to load an actual module when the path is a variable', async () => {
  const requireActual = (path: string) => rs.requireActual(path);
  const importActual = async (path: string) => rs.importActual(path);

  expect(() => requireActual('../src/b')).toThrow(
    "Use a string literal for the module path, e.g. rs.requireActual('./module')",
  );
  await expect(importActual('../src/b')).rejects.toThrow(
    "Use a string literal for the module path, e.g. rs.importActual('./module')",
  );
});
