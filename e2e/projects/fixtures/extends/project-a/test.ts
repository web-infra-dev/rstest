it('inherits worker arguments through pool shorthand', () => {
  expect(process.execArgv).toContain('--conditions=rstest-extends');
});
