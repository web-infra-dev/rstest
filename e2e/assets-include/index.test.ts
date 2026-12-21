import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@rstest/core';
import { runRstestCli } from '../scripts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const fixtureDir = join(__dirname, 'fixtures/direct');

describe('source.assetsInclude', () => {
  it('should load txt assets from rstest config directly', async () => {
    const { cli, expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['run'],
      options: {
        nodeOptions: {
          cwd: fixtureDir,
        },
      },
    });

    await expectExecSuccess();
    expect(cli.stdout).toContain('2 passed');
  });

  it('should not deliver emitted static assets in worker assetFiles', async ({
    onTestFinished,
  }) => {
    const debugDir = join(fixtureDir, '.rstest');
    const removeDebugDir = () =>
      rmSync(debugDir, { recursive: true, force: true });
    removeDebugDir();
    onTestFinished(removeDebugDir);

    const { cli, expectExecSuccess } = await runRstestCli({
      command: 'rstest',
      args: ['run'],
      options: {
        nodeOptions: {
          cwd: fixtureDir,
          env: { DEBUG: 'rstest:bundle-coverage' },
        },
      },
    });

    await expectExecSuccess();
    expect(cli.stdout).toContain('2 passed');

    const files = readdirSync(debugDir).filter((file) =>
      file.startsWith('bundle-coverage-'),
    );
    expect(files).toHaveLength(1);

    const output = JSON.parse(
      readFileSync(join(debugDir, files[0]!), 'utf8'),
    ) as {
      tests: {
        assets: Record<string, number>;
      }[];
    };
    expect(output.tests).toHaveLength(1);

    const assetKeys = Object.keys(output.tests[0]!.assets);
    expect(assetKeys.length).toBeGreaterThan(0);
    expect(assetKeys.filter((key) => !/\.[cm]?js$/.test(key))).toEqual([]);
  });
});
