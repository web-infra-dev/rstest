import { formatDiffSnapshot } from '../../../src/runtime/api/diffSnapshot';

it('shows the change from before to after with snapshot-diff labels', () => {
  const before = { post: { status: 'draft' } };
  const after = { post: { status: 'published' } };
  expect(formatDiffSnapshot(before, after)).toBe(`Snapshot Diff:
- First value
+ Second value

  Object {
    "post": Object {
-     "status": "draft",
+     "status": "published",
    },
  }`);
});

it('records the same message for identical values and visually equal objects', () => {
  const unchanged =
    'Snapshot Diff:\nCompared values have no visual difference.';
  expect(formatDiffSnapshot(1, 1)).toBe(unchanged);
  expect(formatDiffSnapshot({ id: 1 }, { id: 1 })).toBe(unchanged);
});

it('keeps different types visible', () => {
  expect(formatDiffSnapshot(1, '1')).toBe(`Snapshot Diff:
- First value:
1

+ Second value:
"1"`);
});

it('can hide line numbers without changing diff content', () => {
  const before = 'first\nsecond\nold\nfourth\nlast';
  const after = 'first\nsecond\nnew\nfourth\nlast';
  const options = { contextLines: 1, aAnnotation: 'Old', bAnnotation: 'New' };
  const collapsed = formatDiffSnapshot(before, after, options);
  expect(collapsed).toBe(`Snapshot Diff:
- Old
+ New

@@ -2,3 +2,3 @@
  second
- old
+ new
  fourth`);
  expect(
    formatDiffSnapshot(before, after, { ...options, stablePatchmarks: true }),
  ).toBe(collapsed.replace('@@ -2,3 +2,3 @@', '@@ --- --- @@'));
  expect(
    formatDiffSnapshot(before, after, {
      ...options,
      expand: true,
      stablePatchmarks: true,
    }),
  ).toBe(`Snapshot Diff:
- Old
+ New

  first
  second
- old
+ new
  fourth
  last`);
});

it('leaves patch-like text in custom labels intact', () => {
  const label = 'Before\n@@ -3,1 +3,1 @@';
  const result = formatDiffSnapshot('a', 'b', {
    aAnnotation: label,
    stablePatchmarks: true,
  });
  expect(result).toContain(label);
});

it('does not report an unavailable diff as unchanged', () => {
  expect(() => formatDiffSnapshot(expect.anything(), 1)).toThrow(
    'toMatchDiffSnapshot could not compare the supplied values',
  );
});
