const { expect, it } = require('@rstest/core');

it('synchronously requires a module that statically imports a builtin', () => {
  const { filename } = require('./test-pkg/importPath.mjs');
  expect(filename).toBe('config.json');
});

it('dynamically imports a builtin namespace', async () => {
  const path = await import('node:path').then((namespace) => namespace.default);
  expect(path).toBe(require('node:path'));
});
