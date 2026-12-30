import { expect } from '@rstest/core';

export function registerProbe(label: string) {
  expect.addEqualityTesters([
    (a, b) => (a === label && b === 'matched' ? true : undefined),
  ]);
  expect.addSnapshotSerializer({
    test: (value) => value === label,
    serialize: () => label,
  });
}
