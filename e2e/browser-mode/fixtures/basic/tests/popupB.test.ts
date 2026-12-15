import { expect, it } from '@rstest/core';

it('does not inherit an unclosed popup from the previous file', () => {
  const popup = window.open('', 'rstest-popup');
  expect(popup).not.toBeNull();
  expect(popup!.closed).toBe(false);
  expect(popup!.document.title).toBe('');
  popup!.close();
});
