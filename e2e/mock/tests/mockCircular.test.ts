import { expect, it, rs } from '@rstest/core';

rs.mock('../src/mockCircularTarget', { mock: true });

it('preserves partial exports while evaluating an auto-mock target', async () => {
  const { result } = await import('../src/mockCircularTarget');

  expect(result).toBe('target');
});

it('uses the automock from a dependency loaded with the original', async () => {
  const { getName } = await import('../src/mockCircularTarget');
  const { greet } = await import('../src/mockCircularDependency');

  rs.mocked(getName).mockReturnValue('mock');
  expect(greet()).toBe('hello mock');
});
