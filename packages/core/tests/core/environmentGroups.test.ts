import {
  getEnvironmentKey,
  setEntriesCacheEntry,
} from '../../src/core/environment/environmentGroups';
import { buildRsbuildEnvironments } from '../../src/core/config/modifyRstestConfig';
import type { InternalProjectContext } from '../../src/types';

describe('getEnvironmentKey', () => {
  it('should ignore property order', () => {
    // The key decides both entry grouping and worker reuse affinity, so two
    // configs that differ only in property order must not split a project or
    // shed each other's worker.
    expect(
      getEnvironmentKey({
        name: 'jsdom',
        options: { url: 'http://localhost', pretendToBeVisual: true },
      }),
    ).toBe(
      getEnvironmentKey({
        name: 'jsdom',
        options: { pretendToBeVisual: true, url: 'http://localhost' },
      }),
    );
  });

  it('should distinguish different options', () => {
    expect(getEnvironmentKey({ name: 'jsdom' })).not.toBe(
      getEnvironmentKey({ name: 'jsdom', options: { url: 'http://a.dev' } }),
    );
  });

  it('should distinguish resolved environment modules', () => {
    const testEnvironment = { name: 'jsdom' } as const;
    const moduleReference = {
      name: 'jsdom',
      packageName: 'jsdom',
      resolvedPath: '/project-a/node_modules/jsdom/lib/api.js',
    } as const;

    expect(getEnvironmentKey(testEnvironment, moduleReference)).not.toBe(
      getEnvironmentKey(testEnvironment, {
        ...moduleReference,
        resolvedPath: '/project-b/node_modules/jsdom/lib/api.js',
      }),
    );
    expect(getEnvironmentKey(testEnvironment, moduleReference)).not.toBe(
      getEnvironmentKey(testEnvironment, {
        ...moduleReference,
        bundlePath: '/tmp/project-a/environment.mjs',
      }),
    );
  });
});

describe('environment name collision guards', () => {
  it('rejects overwriting an existing entriesCache environment', () => {
    const cache = new Map();
    setEntriesCacheEntry(cache, 'web', { entries: { a: '/a.test.ts' } });

    expect(() =>
      setEntriesCacheEntry(cache, 'web', { entries: { b: '/b.test.ts' } }),
    ).toThrow('Duplicate environment name "web"');
  });

  it('rejects duplicate Rsbuild environment names', () => {
    const projects = [
      { name: 'a.b', environmentName: 'a_b' },
      { name: 'a_b', environmentName: 'a_b' },
    ] as unknown as InternalProjectContext[];

    expect(() =>
      buildRsbuildEnvironments(projects, (project) => project.name),
    ).toThrow('Duplicate Rsbuild environment name "a_b"');
  });
});
