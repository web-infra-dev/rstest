import { afterEach, describe, expect, it, onTestFinished } from '@rstest/core';

afterEach(() => {
  console.log('[afterEach] root');
});

describe('level A', () => {
  it('it in level A', () => {
    expect(1 + 1).toBe(2);

    onTestFinished(() => {
      console.log('[onTestFinished] in level A');
    });
  });

  afterEach(() => {
    console.log('[afterEach] in level A');
  });
});

it('it in level B', () => {
  expect(1 + 1).toBe(2);
});

it('does not run callbacks registered during cleanup', () => {
  onTestFinished(() => {
    console.log('[onTestFinished] outer');
    onTestFinished(() => {
      console.log('[onTestFinished] nested');
    });
  });
});

it('runs callbacks last to first', () => {
  onTestFinished(() => {
    console.log('[onTestFinished] registered first');
  });
  onTestFinished(() => {
    console.log('[onTestFinished] registered second');
  });
  onTestFinished(() => {
    console.log('[onTestFinished] registered third');
  });
});

it('accepts assertions awaited in any callback', () => {
  const start = () => [
    expect.poll(() => 1).toBe(1),
    expect(Promise.resolve(1)).resolves.toBe(1),
  ];

  let early: Promise<void>[] = [];
  onTestFinished(async () => {
    await Promise.all(early);
  });
  early = start();

  const late = start();
  onTestFinished(async () => {
    await Promise.all(late);
  });
});

describe('nested cleanup', () => {
  const settings = { theme: 'light' };

  const useTheme = (theme: string) => {
    const previous = settings.theme;
    settings.theme = theme;
    onTestFinished(() => {
      settings.theme = previous;
    });
  };

  it('switches theme twice', () => {
    useTheme('dark');
    useTheme('blue');
    expect(settings.theme).toBe('blue');
  });

  it('starts with the original theme', () => {
    expect(settings.theme).toBe('light');
  });
});
