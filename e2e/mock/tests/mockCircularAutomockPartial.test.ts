import { expect, it, rs } from '@rstest/core';
import { run } from '../src/mockCircularActions';
import { Base } from '../src/mockCircularBase';

rs.mock('../src/mockCircularActions');
rs.mock('../src/mockCircularBase', () => ({
  ...rs.requireActual<typeof import('../src/mockCircularBase')>(
    '../src/mockCircularBase',
  ),
}));

it('binds a partial mock to the public automock after inspecting its exports', () => {
  rs.mocked(run).mockReturnValue('mock');
  expect(new Base().run()).toBe('mock');
});
