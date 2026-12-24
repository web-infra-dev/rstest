import { expect, test } from '@rstest/core';
import { getEvaluations } from './shared';

test('shared chunk is evaluated', () => {
  expect(getEvaluations('shared')).toBeGreaterThan(0);
  console.log(
    `pid ${process.pid}: shared ${getEvaluations('shared')}, setup ${getEvaluations('setup')}`,
  );
});
