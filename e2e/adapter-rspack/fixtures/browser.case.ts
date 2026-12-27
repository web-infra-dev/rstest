import { expect, it } from '@rstest/core';

it('runs in the browser', () => {
  expect(document.createElement('div').tagName).toBe('DIV');
});
