import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRstest, ListTestsError } from '@rstest/core/api';

const fixtureDir = dirname(fileURLToPath(import.meta.url));
const root = join(fixtureDir, `.list-${process.pid}`);

for (const project of ['alpha', 'beta']) {
  const projectRoot = join(root, project);
  await mkdir(projectRoot, { recursive: true });
  await writeFile(
    join(projectRoot, `${project}.test.ts`),
    `
import { describe, expect, it } from '@rstest/core';

describe('shared suite', () => {
  it('shared case', () => {
    expect(${JSON.stringify(project)}).toBe(${JSON.stringify(project)});
  });
});
`,
  );
}

try {
  const rstest = await createRstest({
    cwd: root,
    config: {
      reporters: [],
      projects: ['alpha', 'beta'].map((name) => ({
        name,
        root: `./${name}`,
        include: [`${name}.test.ts`],
      })),
    },
  });
  const listed = await rstest.listTests({
    includeSuites: true,
    includeTaskLocation: true,
    shard: '1/2',
  });
  const files = await rstest.listTests({
    filesOnly: true,
    shard: '2/2',
  });
  const filtered = await rstest.listTests({
    filesOnly: true,
    filters: ['"alpha/alpha.test.ts"'],
  });
  const skippedRoot = join(root, 'skipped');
  await mkdir(skippedRoot);
  await writeFile(
    join(skippedRoot, 'only-skipped.test.ts'),
    `
import { it } from '@rstest/core';

it.skip('skipped case', () => {});
`,
  );
  await writeFile(
    join(skippedRoot, 'todo.test.ts'),
    `
import { it } from '@rstest/core';

it.todo('todo case');
`,
  );
  const skippedRstest = await createRstest({
    cwd: skippedRoot,
    config: {
      include: ['*.test.ts'],
      reporters: [],
    },
  });
  const skippedDeclarations = await skippedRstest.listTests();
  const brokenRoot = join(fixtureDir, '../../list/fixtures-collection-error');
  const brokenRstest = await createRstest({
    cwd: brokenRoot,
    config: {
      include: ['collection-error.test.ts'],
      reporters: [],
    },
  });
  let collectionError;
  try {
    await brokenRstest.listTests();
  } catch (error) {
    collectionError = {
      isListTestsError: error instanceof ListTestsError,
      name: error.name,
      message: error.message,
      files: error.files.map((file) => ({
        testPath: file.testPath.split('/').pop(),
        project: file.project,
        errors: file.errors,
      })),
      unhandledErrors: error.unhandledErrors,
    };
  }

  await writeFile(
    join(root, 'globalSetup.ts'),
    `export default () => () => { throw new Error('List teardown failed'); };`,
  );
  const teardownRstest = await createRstest({
    cwd: root,
    config: {
      include: ['alpha/*.test.ts'],
      globalSetup: ['./globalSetup.ts'],
      reporters: [],
    },
  });
  let teardownError;
  try {
    await teardownRstest.listTests();
  } catch (error) {
    teardownError = {
      isListTestsError: error instanceof ListTestsError,
      message: error.message,
    };
  }

  console.log(
    `__RSTEST_API_RESULT__${JSON.stringify({
      context: {
        rootPathMatches: rstest.context.rootPath === root,
        projects: rstest.context.projects.map((project) => ({
          ...project,
          rootPath: project.rootPath.split('/').pop(),
        })),
      },
      listed: listed.map((test) => ({
        ...test,
        testPath: test.testPath.split('/').pop(),
        location: test.location
          ? {
              line: test.location.line,
              column: test.location.column,
            }
          : undefined,
      })),
      files: files.map((test) => ({
        ...test,
        testPath: test.testPath.split('/').pop(),
      })),
      filtered: filtered.map((test) => test.testPath.split('/').pop()),
      skippedDeclarations: skippedDeclarations.map((test) => ({
        ...test,
        testPath: test.testPath.split('/').pop(),
      })),
      collectionError,
      teardownError,
    })}__END__`,
  );
} finally {
  await rm(root, { recursive: true, force: true });
}
