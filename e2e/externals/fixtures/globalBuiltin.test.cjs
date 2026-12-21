const { expect, it, rs } = require('@rstest/core');

it('loads a Node builtin from the configured global', () => {
  const path = {};
  rs.stubGlobal('node:path', path);
  try {
    expect(require('node:path')).toBe(path);
  } finally {
    rs.unstubAllGlobals();
  }
});
