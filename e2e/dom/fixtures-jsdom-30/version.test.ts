import { expect, test } from '@rstest/core';

test('uses the jsdom 30 installation', () => {
  expect(navigator.userAgent).toContain('jsdom/30.1.3');
});

test('creates object URLs from jsdom Blob wrappers', async () => {
  const url = URL.createObjectURL(new Blob(['jsdom']));
  try {
    expect(await (await fetch(url)).text()).toBe('jsdom');
  } finally {
    URL.revokeObjectURL(url);
  }
});
