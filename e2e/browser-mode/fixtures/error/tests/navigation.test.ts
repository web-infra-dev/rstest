import { expect, test } from '@rstest/core';

test('replaces the runner document', async () => {
  window.location.href = 'about:blank';
  await new Promise(() => {});
});

test('keeps the runner document', async () => {
  window.location.hash = 'section';
  history.pushState(null, '', '/route');
  const frame = document.createElement('iframe');
  frame.srcdoc = '<p>child</p>';
  await new Promise<void>((resolve) => {
    frame.onload = () => resolve();
    document.body.appendChild(frame);
  });
  expect(frame.contentDocument?.body.textContent).toBe('child');
});
