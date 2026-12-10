const { expect, it, rs } = require('@rstest/core');

it('synchronously reads a module that imports an external package', () => {
  const { colors } = require('./test-pkg/importColors.mjs');
  expect(colors.green).toBe(require('picocolors').green);
});

it('mocks an unresolved external', () => {
  rs.doMock('rstest-missing-external', () => ({ value: 42 }));
  expect(require('rstest-missing-external').value).toBe(42);
});
