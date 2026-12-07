import { afterEach, expect, it, rs } from '@rstest/core';

type Target = typeof import('../src/mockCircularReadTarget');

afterEach(() => {
  rs.doUnmock('../src/mockCircularReadTarget');
  rs.resetModules();
});

it('shares the public original throughout a cycle after unmock', async () => {
  rs.doMock('../src/mockCircularReadTarget', () => ({}));
  rs.doUnmock('../src/mockCircularReadTarget');

  const actual = rs.requireActual<Target>('../src/mockCircularReadTarget');
  const consumer = await import('../src/mockCircularReadConsumer');
  const target = await import('../src/mockCircularReadTarget');
  expect(consumer.initialGetName).toBe(actual.getName);
  expect(target.getName).toBe(actual.getName);
});

it('reads the initialized original while a spy is being built', async () => {
  rs.doMock('../src/mockCircularReadTarget', { spy: true });

  const target = await import('../src/mockCircularReadTarget');
  const actual = rs.requireActual<Target>('../src/mockCircularReadTarget');
  const consumer = await import('../src/mockCircularReadConsumer');
  expect(consumer.initialGetName).toBe(actual.getName);
  expect(consumer.initialName).toBe('real');
  expect(rs.isMockFunction(target.getName)).toBe(true);
});

it.each(['mock-first', 'actual-first'])(
  'reads the factory replacement while a partial mock is being built (%s)',
  async (order) => {
    rs.doMock('../src/mockCircularReadTarget', () => ({
      ...rs.requireActual<Target>('../src/mockCircularReadTarget'),
      getName: () => 'mock',
    }));

    if (order === 'actual-first') {
      const actual = rs.requireActual<Target>('../src/mockCircularReadTarget');
      expect(actual.getName()).toBe('real');
    }
    const target = await import('../src/mockCircularReadTarget');
    const consumer = await import('../src/mockCircularReadConsumer');
    expect(consumer.initialName).toBe('mock');
    expect(target.label).toBe('ready');
    const { default: defaultExport } = rs.requireMock<{ default: Target }>(
      '../src/mockCircularReadTarget',
    );
    expect(defaultExport.label).toBe(target.label);
    expect(defaultExport.getName).toBe(target.getName);
    expect(consumer.initialGetName).toBe(target.getName);
  },
);

it('keeps a direct read of an uninitialized original binding an error', async () => {
  rs.doMock('../src/mockCircularReadTarget', () => {
    const actual = rs.requireActual<Target>('../src/mockCircularReadTarget');
    return { getName: () => actual.label };
  });

  await expect(import('../src/mockCircularReadTarget')).rejects.toThrow(
    ReferenceError,
  );
});

it('keeps the original when replacing an active factory mock with a spy', async () => {
  rs.doMock('../src/mockCircularReadTarget', () => ({ getName: () => 'mock' }));
  expect((await import('../src/mockCircularReadTarget')).getName()).toBe(
    'mock',
  );
  rs.doMock('../src/mockCircularReadTarget', { spy: true });

  const target = await import('../src/mockCircularReadTarget');
  const actual = await rs.importActual<Target>('../src/mockCircularReadTarget');
  expect(target.getName()).toBe('real');
  expect(target.getName).toHaveBeenCalledTimes(1);
  expect(actual.getName()).toBe('real');
});
