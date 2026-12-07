import assert from 'node:assert';
import { afterAll, expect, it, rs } from '@rstest/core';

// Regression for #1327 (node builtins) / #1328 (ESM-only npm packages): a dynamic
// `import()` of a mocked externalized specifier must resolve to the mock, not the
// real module (static `import` was never affected). rspack gives the dynamic
// import a different external module id than the hoisted `rs.mock`, so
// `rstest_dynamic_require` redirects it to the mocked id by request. These assert
// the mock RESULT at runtime — not the emitted codegen.

rs.mock('node:assert', { spy: true });

// #1327: node built-in module.
rs.mock('node:child_process', () => ({
  execSync: () => 'MOCKED',
}));

// #1328: ESM-only npm package (`strip-ansi@7` is `"type": "module"` with no CJS
// entry — the same category as the issue's `p-limit@5`).
rs.mock('strip-ansi', () => ({
  default: () => 'MOCKED_STRIP',
}));

afterAll(() => {
  rs.doUnmock('node:assert');
  rs.doUnmock('node:child_process');
  rs.doUnmock('strip-ansi');
});

it('preserves the default export of a spied native namespace', async () => {
  const ns = await import('node:assert');
  expect(typeof assert).toBe('function');
  expect(ns.default).toBe(assert);
  expect(rs.isMockFunction(assert)).toBe(true);
});

it('dynamic import() of a mocked node builtin resolves to the mock (#1327)', async () => {
  const cp = await import('node:child_process');
  const execSync = cp.execSync as unknown as () => string;
  expect(execSync()).toBe('MOCKED');
});

it('dynamic import() of a mocked ESM-only npm package resolves to the mock (#1328)', async () => {
  const mod = (await import('strip-ansi')) as unknown as {
    default: () => string;
  };
  expect(mod.default()).toBe('MOCKED_STRIP');
});

it('dynamic import() of an unmocked external loads the real module', async () => {
  // `node:os` is external but never mocked: the shim must pass through to the
  // real module, proving interception is gated on "is external", not "is mocked".
  const os = await import('node:os');
  expect(os.platform()).toBe(process.platform);
});

it('rs.unmock after a dynamic import() restores the real external module', async () => {
  rs.doMock('node:zlib', () => ({ __tag: 'MOCKED_ZLIB' }));

  const mocked = (await import('node:zlib')) as unknown as { __tag?: string };
  expect(mocked.__tag).toBe('MOCKED_ZLIB');

  rs.doUnmock('node:zlib');

  const real = (await import('node:zlib')) as unknown as {
    __tag?: string;
    gzipSync?: unknown;
  };
  expect(real.__tag).toBeUndefined();
  expect(typeof real.gzipSync).toBe('function');
});

const load = (request: string) => import(request);

it('uses the registered builtin and package mocks for a computed request', async () => {
  expect((await load('node:child_process')).execSync()).toBe('MOCKED');
  expect((await load('strip-ansi')).default()).toBe('MOCKED_STRIP');
  expect((await load('node:os')).platform()).toBe(process.platform);
});

it('keeps the VM import namespace until its mock is replaced or removed', async () => {
  const loadPath = () => eval('import("node:path")');
  try {
    rs.doMock('node:path', () => ({ sep: 'first' }));
    const [first, simultaneous] = await Promise.all([loadPath(), loadPath()]);
    expect(simultaneous).toBe(first);
    expect(first.sep).toBe('first');
    expect(await loadPath()).toBe(first);

    rs.doMock('node:path', () => ({ sep: 'second' }));
    const second = await loadPath();
    expect(second.sep).toBe('second');
    expect(second).not.toBe(first);
    expect(first.sep).toBe('first');
  } finally {
    rs.doUnmock('node:path');
  }
  const actual = await loadPath();
  expect(actual.sep).toBe(process.platform === 'win32' ? '\\' : '/');
});

it('resolves a relative JSON mock from the importing file and retries a failed factory', async () => {
  const payload = { name: 'replacement' };
  const factory = rs
    .fn()
    .mockImplementationOnce(() => {
      throw new Error('schema unavailable');
    })
    .mockReturnValue(payload);
  rs.doMock('../src/reexport/package', factory);
  try {
    const { loadNeighbor } = await import('../src/reexport/loadNeighbor');
    await expect(loadNeighbor('./package.json')).rejects.toThrow(
      'schema unavailable',
    );
    const imported = await loadNeighbor('./package.json');
    expect(Object.prototype.toString.call(imported)).toBe('[object Object]');
    expect(imported.default).toBe(payload);
    expect(imported.name).toBe(payload.name);
    expect(factory).toHaveBeenCalledTimes(2);
    expect((await load('../package.json')).default.name).toBe(
      '@rstest/test-mock',
    );
  } finally {
    rs.doUnmock('../src/reexport/package');
  }
  expect((await load('../src/reexport/package.json')).default.name).toBe(
    '@rstest/tests-mock-reexport',
  );
});

it('does not apply a relative registration from another directory', async () => {
  const { loadNeighbor } = await import('../src/reexport/loadNeighbor');
  rs.doMock('../package.json', () => ({ name: 'only in the test directory' }));
  try {
    expect((await load('../package.json')).default.name).toBe(
      'only in the test directory',
    );
    await expect(loadNeighbor('../package.json')).rejects.toThrow();
  } finally {
    rs.doUnmock('../package.json');
  }
});

it('uses the raw CommonJS export as the JSON default', async () => {
  rs.doMockRequire('../src/reexport/package.json', () => null);
  try {
    expect(await load('../src/reexport/package.json')).toEqual({
      default: null,
    });
  } finally {
    rs.doUnmockRequire('../src/reexport/package.json');
  }
});
