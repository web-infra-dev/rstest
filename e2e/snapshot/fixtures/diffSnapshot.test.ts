import { expect, it } from '@rstest/core';

it('publish', () => {
  expect.assertions(1);
  const before = { id: 7, status: 'draft' };
  const after = { ...before, status: 'published' };
  expect(before).toMatchDiffSnapshot(after, {}, 'status');
});

it('hides line numbers in collapsed diffs', () => {
  expect(['a', 'old', 'b']).toMatchDiffSnapshot(['a', 'new', 'b'], {
    contextLines: 0,
    stablePatchmarks: true,
  });
});

it('unchanged', () => {
  expect([1, 2]).toMatchDiffSnapshot([1, 2]);
});

it('rejects negation and polling', () => {
  expect(() => expect(1).not.toMatchDiffSnapshot(2)).toThrow(
    'toMatchDiffSnapshot cannot be used with "not"',
  );
  expect(() => {
    // @ts-expect-error exercise the runtime guard for JavaScript consumers
    expect.poll(() => 1).toMatchDiffSnapshot(2);
  }).toThrow(
    'expect.poll() is not supported in combination with .toMatchDiffSnapshot()',
  );
});
