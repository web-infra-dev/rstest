import { expect, test } from '@rstest/core';

test('resolves generated CSS rules in jsdom 31', () => {
  expect(navigator.userAgent).toContain('jsdom/31.');
  const style = document.createElement('style');
  style.textContent = 'body { width: 42px }';
  document.head.append(style);
  expect(style.sheet?.cssRules[0]).toBeInstanceOf(CSSStyleRule);
  expect(getComputedStyle(document.body).width).toBe('42px');
});

test('reads a jsdom Blob through an object URL', async () => {
  const url = URL.createObjectURL(new Blob(['jsdom']));
  try {
    expect(await (await fetch(url)).text()).toBe('jsdom');
  } finally {
    URL.revokeObjectURL(url);
  }
});
