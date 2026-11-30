import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from '@rstest/core';
import { runRstestCli } from '../scripts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

it('should match the same snapshots when a test is retried or repeated', async () => {
  const { cli, expectExecSuccess } = await runRstestCli({
    command: 'rstest',
    args: ['run', 'fixtures/retry.test.ts'],
    options: {
      nodeOptions: {
        cwd: __dirname,
        // do not write new snapshots, so a wrong snapshot key fails the test
        env: { CI: 'true' },
      },
    },
  });

  await expectExecSuccess();

  const logs = cli.stdout.split('\n').filter(Boolean);

  expect(logs.find((log) => log.includes('Tests 2 passed'))).toBeTruthy();
  expect(logs.find((log) => log.includes('Snapshots'))).toBeFalsy();
});

it('discards new snapshots from a failed attempt on update', async ({
  onTestFinished,
}) => {
  const cwd = await mkdtemp(join(__dirname, 'fixtures-retry-update-'));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const fixtures = join(__dirname, 'fixtures');
  await copyFile(join(fixtures, 'retry.test.ts'), join(cwd, 'retry.test.ts'));

  const { expectExecSuccess } = await runRstestCli({
    command: 'rstest',
    args: ['run', '--update', 'retry.test.ts'],
    options: { nodeOptions: { cwd } },
  });
  await expectExecSuccess();

  const snapshot = join('__snapshots__', 'retry.test.ts.snap');
  const expected = await readFile(join(fixtures, snapshot), 'utf8');
  expect(await readFile(join(cwd, snapshot), 'utf8')).toBe(
    expected.replaceAll('\r\n', '\n'),
  );
});
