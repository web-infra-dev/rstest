import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRstest } from '@rstest/core/api';

const fixtureDir = dirname(fileURLToPath(import.meta.url));
const root = join(fixtureDir, `.merge-${process.pid}`);
const hasCoverageSummary = (dir) =>
  existsSync(join(root, dir, 'coverage-summary.json'));

await mkdir(root, { recursive: true });
await writeFile(
  join(root, 'add.ts'),
  'export const add = (a: number, b: number) => a + b;\n',
);
await writeFile(
  join(root, 'add.test.ts'),
  `
import { expect, it } from '@rstest/core';
import { add } from './add';

it('adds numbers', () => {
  expect(add(1, 2)).toBe(3);
});
`,
);

try {
  const baseEvents = [];
  const runOverrideEvents = [];
  const mergeOverrideEvents = [];
  const mergeOverrideReporter = {
    onTestRunEnd(payload) {
      mergeOverrideEvents.push({
        status: payload.status,
        hasCoverage: payload.coverage !== undefined,
      });
    },
  };

  const rstest = await createRstest({
    cwd: root,
    config: {
      include: ['add.test.ts'],
      reporters: [
        {
          onTestRunEnd(payload) {
            baseEvents.push(payload.status);
          },
        },
      ],
      coverage: {
        enabled: true,
        provider: 'v8',
        reporters: ['json-summary'],
        reportsDirectory: './base-cov',
      },
    },
  });

  const runResult = await rstest.run({
    reporters: [
      {
        onTestRunEnd(payload) {
          runOverrideEvents.push(payload.status);
        },
      },
      ['blob', { outputDir: './blobs' }],
    ],
  });

  const mergeNoCov = await rstest.mergeReports({
    path: './blobs',
    reporters: [mergeOverrideReporter],
    coverage: false,
  });
  const baseCovAfterDisabled = hasCoverageSummary('base-cov');

  const mergeOverrideCov = await rstest.mergeReports({
    path: './blobs',
    reporters: [mergeOverrideReporter],
    coverage: {
      enabled: true,
      reportsDirectory: './override-cov',
    },
  });
  const overrideCovExists = hasCoverageSummary('override-cov');
  const baseCovAfterOverride = hasCoverageSummary('base-cov');

  const mergeBase = await rstest.mergeReports({ path: './blobs' });
  const baseCovAfterBase = hasCoverageSummary('base-cov');

  console.log(
    `__RSTEST_API_RESULT__${JSON.stringify({
      runStatus: runResult.status,
      baseEvents,
      runOverrideEvents,
      mergeOverrideEvents,
      mergeNoCovHasCoverage: mergeNoCov.coverage !== undefined,
      mergeOverrideCovHasCoverage: mergeOverrideCov.coverage !== undefined,
      mergeBaseHasCoverage: mergeBase.coverage !== undefined,
      baseCovAfterDisabled,
      overrideCovExists,
      baseCovAfterOverride,
      baseCovAfterBase,
    })}__END__`,
  );
} finally {
  await rm(root, { recursive: true, force: true });
}
