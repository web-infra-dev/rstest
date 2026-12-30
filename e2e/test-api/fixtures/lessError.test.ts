import { expect, it } from '@rstest/core';
import style from './index.module.less?inline';

it('test', () => {
  expect(style).toBeDefined();
});
