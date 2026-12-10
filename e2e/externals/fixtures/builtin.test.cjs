const { expect, it } = require('@rstest/core');

it('synchronously reads exports from a module that imports path', () => {
  const { filename } = require('./test-pkg/importPath.mjs');
  expect(filename).toBe('config.json');
});
