import { defineConfig } from '@rstest/core';

export default defineConfig({
  extends: { resolveSnapshotPath: (testPath) => `${testPath}.preset.snap` },
  resolveSnapshotPath: (testPath, snapshotExtension) =>
    testPath + snapshotExtension,
});
