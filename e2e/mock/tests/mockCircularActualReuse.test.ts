import { beforeEach, expect, it, rs } from '@rstest/core';

beforeEach(() => {
  rs.doUnmock('../src/mockOriginalExecution');
  rs.resetModules();
});

it.each(['actual-first', 'mock-first'])(
  'shares a completed original between automock and requireActual (%s)',
  async (order) => {
    rs.doMock('../src/mockOriginalExecution', { mock: true });
    const actual =
      order === 'actual-first'
        ? rs.requireActual<typeof import('../src/mockOriginalExecution')>(
            '../src/mockOriginalExecution',
          )
        : undefined;
    const mocked = await import('../src/mockOriginalExecution');
    const original =
      actual ??
      rs.requireActual<typeof import('../src/mockOriginalExecution')>(
        '../src/mockOriginalExecution',
      );

    expect(mocked.token).toBe(original.token);
    expect(original.getExecutionCount()).toBe(original.token);
    expect(rs.isMockFunction(mocked.getExecutionCount)).toBe(true);
    expect(rs.isMockFunction(original.getExecutionCount)).toBe(false);
  },
);
