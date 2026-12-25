import { diff } from '@vitest/utils/diff';
import type { DiffSnapshotOptions } from '../../types';

const noColor = (text: string) => text;

export function formatDiffSnapshot(
  before: unknown,
  after: unknown,
  {
    expand = false,
    contextLines,
    aAnnotation = 'First value',
    bAnnotation = 'Second value',
    stablePatchmarks = false,
  }: DiffSnapshotOptions = {},
): string {
  const difference = diff(before, after, {
    expand,
    contextLines,
    aAnnotation,
    bAnnotation,
    // Keep the Object and Array labels used by snapshot-diff.
    printBasicPrototype: true,
    aColor: noColor,
    bColor: noColor,
    commonColor: noColor,
    changeColor: noColor,
    // Format only the generated hunk headers, leaving user-provided labels intact.
    patchColor: stablePatchmarks ? () => '@@ --- --- @@' : noColor,
  });

  if (difference === undefined) {
    throw new TypeError(
      'toMatchDiffSnapshot could not compare the supplied values',
    );
  }
  return `Snapshot Diff:\n${difference || 'Compared values have no visual difference.'}`;
}
