import { expect, it, rs } from '@rstest/core';
import { getName, result } from '../src/mockCircularTarget';
import { greet } from '../src/mockCircularDependency';

rs.mock('../src/mockCircularTarget', { spy: true });

it('reads initialized original exports while the spy is being built', () => {
  expect(result).toBe('target');
  rs.mocked(getName).mockReturnValue('spied');
  expect(greet()).toBe('hello spied');
});
