import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { it } from '@rstest/core';
import { runRstestCli } from '../scripts';

it('imports the real core entry for cleanup without loading Rsbuild', () => {
  execFileSync(
    process.execPath,
    [
      '--loader',
      new URL('./fixtures/rejectRsbuild.mjs', import.meta.url).href,
      '--input-type=module',
      '--eval',
      "import { registerFileCleanup } from '@rstest/core'; registerFileCleanup(() => {})();",
    ],
    {
      cwd: fileURLToPath(new URL('./fixtures', import.meta.url)),
      stdio: 'pipe',
    },
  );
});

it('keeps the real package lazy for runtime-only imports', async ({
  onTestFinished,
}) => {
  const { expectExecSuccess } = await runRstestCli({
    command: 'rstest',
    args: ['run'],
    onTestFinished,
    options: {
      nodeOptions: {
        cwd: fileURLToPath(new URL('./fixtures', import.meta.url)),
      },
    },
  });
  await expectExecSuccess();
});

it('exposes package helpers in vmForks', async ({ onTestFinished }) => {
  const { expectExecSuccess } = await runRstestCli({
    command: 'rstest',
    args: ['run', 'basic/test/coreExports.test.ts', '--pool', 'vmForks'],
    onTestFinished,
    options: {
      nodeOptions: {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
      },
    },
  });
  await expectExecSuccess();
});
