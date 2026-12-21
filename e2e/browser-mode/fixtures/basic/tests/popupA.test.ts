import { page } from '@rstest/browser';
import { expect, it } from '@rstest/core';

it('keeps a popup open during the test file', async () => {
  const popup = window.open('about:blank', 'rstest-popup');
  expect(popup).not.toBeNull();
  popup!.document.title = 'leaked';

  const button = document.createElement('button');
  button.textContent = 'sync';
  document.body.appendChild(button);
  await page.getByRole('button', { name: 'sync' }).click();
  button.remove();

  expect(popup!.closed).toBe(false);
  expect(popup!.document.title).toBe('leaked');
  // Intentionally left open to verify teardown before popupB runs.
});
