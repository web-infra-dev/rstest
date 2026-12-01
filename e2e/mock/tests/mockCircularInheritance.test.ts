import { expect, it, rs } from '@rstest/core';
import { Base } from '../src/mockCircularBase';
import { run } from '../src/mockCircularActions';

rs.mock('../src/mockCircularActions');
rs.mock('../src/mockCircularCrud');

it('automocks a dependency that extends its importing class', () => {
  rs.mocked(run).mockReturnValue('mock');
  expect(new Base().run()).toBe('mock');
  expect(run).toHaveBeenCalledTimes(1);
});

it('keeps calls from an automock probe off the public spy', async () => {
  rs.doMock('../src/increment', () => {
    require('../src/mockFactoryConsumer');
    return { increment: rs.fn((n: number) => n + 10) };
  });
  rs.doMock('../src/mockFactoryConsumer', { mock: true });
  await import('../src/mockFactoryConsumer');
  const { increment: spy } = await import('../src/increment');
  expect(spy).not.toHaveBeenCalled();
});
