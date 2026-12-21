import { describe, expect, it } from '@rstest/core';
import pathe from 'pathe';
import {
  aDirName,
  aFileName,
  aMetaDestructuredDirname,
  aMetaDestructuredFileName,
  aMetaDirname,
  aMetaFileName,
} from '../src/meta';

describe('import.meta', () => {
  it('should get source file meta correctly', async () => {
    expect(pathe.normalize(aDirName).endsWith('/basic/src')).toBeTruthy();
    expect(
      pathe.normalize(aFileName).endsWith('/basic/src/meta.ts'),
    ).toBeTruthy();

    expect(aMetaDirname).toBe(aDirName);
    expect(aMetaFileName).toBe(aFileName);
    expect(aMetaDestructuredDirname).toBe(aDirName);
    expect(aMetaDestructuredFileName).toBe(aFileName);
  });

  it('should support destructuring import.meta in test file', () => {
    const { dirname, filename, url } = import.meta;
    expect(dirname).toBe(__dirname);
    expect(filename).toBe(__filename);
    expect(url).toBe(import.meta.url);
  });
});
