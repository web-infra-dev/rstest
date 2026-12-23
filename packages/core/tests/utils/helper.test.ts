import { sep } from 'node:path';
import { runInNewContext } from 'node:vm';
import {
  formatError,
  toError,
  getFileTaskId,
  getTaskNameWithPrefix,
  getWorkerSerialization,
  isAdditionalNodeBuiltin,
  isPlainObject,
  displayPath,
  parsePosix,
  prettyTime,
  toNativePath,
} from '../../src/utils/helper';

// cspell:word pnpapi
it('recognizes node: specifiers and the exact Yarn PnP builtin', () => {
  expect(isAdditionalNodeBuiltin('node:custom')).toBe(true);
  expect(isAdditionalNodeBuiltin('pnpapi')).toBe(true);
  expect(isAdditionalNodeBuiltin('pnpapi/utils')).toBe(false);
  expect(isAdditionalNodeBuiltin('some-node:module')).toBe(false);
});

it('isPlainObject accepts objects created in another realm', () => {
  expect(isPlainObject({ scope: 'worker' })).toBe(true);
  expect(isPlainObject(runInNewContext('({ scope: "worker" })'))).toBe(true);
  expect(
    isPlainObject(runInNewContext('new (class FixtureOptions {})()')),
  ).toBe(false);
  expect(isPlainObject(Object.create(null))).toBe(false);
});

it('joins non-empty test names with the requested delimiter', () => {
  const task = { parentNames: ['', 'outer', '', 'inner'], name: 'test' };
  expect(getTaskNameWithPrefix(task, '::')).toBe('outer :: inner :: test');
  expect(getTaskNameWithPrefix(task, '')).toBe('outer inner test');
  expect(getTaskNameWithPrefix({ ...task, name: '' }, '/')).toBe(
    'outer / inner',
  );
});

it('getFileTaskId builds the file: task-id grammar', () => {
  // Locks the single source of truth so the worker/pool/runner consumers and
  // the tests/pool/fixtures/testWorker.mjs literal copy cannot drift.
  expect(getFileTaskId('/abs/foo.test.ts')).toBe('file:/abs/foo.test.ts');
});

it('toNativePath converts forward-slash paths to OS-native separators', () => {
  // The runtime `testPath` must use OS-native separators so it matches
  // `import.meta.filename` on Windows (#1465). `join(sep)` keeps this
  // assertion meaningful on both platforms: on Windows the result must use
  // backslashes, on POSIX it stays `/` (native == POSIX there).
  expect(toNativePath('packages/core/a.test.ts')).toBe(
    'packages/core/a.test.ts'.replaceAll('/', sep),
  );
  // Absolute paths are converted too.
  expect(toNativePath('/abs/foo.test.ts')).toBe(
    '/abs/foo.test.ts'.replaceAll('/', sep),
  );
  // The output must never keep `/` unless `/` is the native separator.
  expect(toNativePath('a/b/c').includes('/')).toBe(sep === '/');
});

it('parsePosix correctly', () => {
  const splitPaths = ['packages', 'core', 'tests', 'index.test.ts'];

  expect(parsePosix(splitPaths.join(sep))).toEqual({
    dir: 'packages/core/tests',
    base: 'index.test.ts',
  });
});

it('should prettyTime correctly', () => {
  expect(prettyTime(100)).toBe('100ms');
  expect(prettyTime(1000)).toBe('1s');
  expect(prettyTime(1500)).toBe('1.50s');
  expect(prettyTime(2000)).toBe('2s');
  expect(prettyTime(3000)).toBe('3s');
  expect(prettyTime(60000)).toBe('1m');
  expect(prettyTime(299999)).toBe('5m');
  expect(prettyTime(110000)).toBe('1m 50s');
  expect(prettyTime(111100)).toBe('1m 51s');
  expect(prettyTime(111900)).toBe('1m 52s');
});

it('should use advanced serialization outside Bun', () => {
  const originalBunVersion = process.versions.bun;

  try {
    Reflect.deleteProperty(process.versions, 'bun');
    expect(getWorkerSerialization()).toBe('advanced');
  } finally {
    if (originalBunVersion !== undefined) {
      process.versions.bun = originalBunVersion;
    }
  }
});

it('should use json serialization in Bun', () => {
  const originalBunVersion = process.versions.bun;

  try {
    process.versions.bun = originalBunVersion ?? '1.0.0';
    expect(getWorkerSerialization()).toBe('json');
  } finally {
    if (originalBunVersion === undefined) {
      Reflect.deleteProperty(process.versions, 'bun');
    } else {
      process.versions.bun = originalBunVersion;
    }
  }
});

it('preserves foreign errors when formatting and normalizing', () => {
  for (const expression of [
    'new TypeError("foreign error", { cause: new Error("cause") })',
    'new (class CustomError extends Error {})("custom")',
    'try { null.value } catch (error) { error }',
  ]) {
    const error = runInNewContext(expression);
    expect(error).not.toBeInstanceOf(Error);
    expect(formatError(error)).toBe(error);
    expect(toError(error)).toBe(error);
  }
});

it('displayPath keeps in-root paths under a directory starting with two dots', () => {
  expect(displayPath('/project/..cache/a.test.ts', '/project')).toBe(
    '..cache/a.test.ts',
  );
  expect(displayPath('/project/src/a.test.ts', '/project')).toBe(
    'src/a.test.ts',
  );
  expect(displayPath('/other/a.test.ts', '/project')).toBe('/other/a.test.ts');
});
