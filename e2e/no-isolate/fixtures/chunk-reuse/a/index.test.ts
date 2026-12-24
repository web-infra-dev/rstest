import { expect, test } from '@rstest/core';
import { getEvaluations, requireByName } from '../shared';

test('shared chunk is evaluated', () => {
  expect(getEvaluations('shared')).toBeGreaterThan(0);
  console.log(
    `pid ${process.pid}: shared ${getEvaluations('shared')}, setup ${getEvaluations('setup')}`,
  );
});

// CommonJS output resolves these names from the emitted chunk.
test.runIf(process.env.RSTEST_OUTPUT_MODULE !== 'false')(
  'shared chunk resolves computed names from the running file',
  () => {
    expect(requireByName('./name.cjs')).toBe('a');
  },
);
