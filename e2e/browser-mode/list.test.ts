import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@rstest/core';
import pathe from 'pathe';
import { runBrowserCliWithCwd } from './utils';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

describe('browser mode - list (collect mode)', () => {
  it('should list browser tests without executing them', async () => {
    const { cli, expectExecSuccess } = await runBrowserCliWithCwd(
      join(__dirname, 'fixtures', 'list'),
      { command: 'list' },
    );

    await expectExecSuccess();

    const lines = cli.stdout
      .split('\n')
      .filter(Boolean)
      .map((l) => pathe.normalize(l));

    // Basic sanity: list should include our browser test cases
    expect(lines.join('\n')).toContain(
      'tests/a.test.ts > browser list > should include this test in list',
    );
    expect(lines.join('\n')).toContain(
      'tests/b.test.ts > browser list nested > nested > should include nested test',
    );
    expect(lines.join('\n')).toContain(
      'modified/modified.test.ts > should include test added by modifyRstestConfig in list',
    );

    // Skip/todo tests should not be listed
    expect(lines.join('\n')).not.toContain('should NOT be listed (skip)');
    expect(lines.join('\n')).not.toContain('should NOT be listed (todo)');
  });

  it('should list browser tests added after initial empty entries', async () => {
    const { cli, expectExecSuccess } = await runBrowserCliWithCwd(
      join(__dirname, 'fixtures', 'list'),
      { command: 'list', args: ['empty-before-hook'] },
    );

    await expectExecSuccess();

    const output = pathe.normalize(cli.stdout);
    expect(output).toContain(
      'empty-before-hook/added-by-hook.test.ts > should be listed when include is added by modifyRstestConfig after initial empty entries',
    );
  });

  it('should list browser tests added after initial empty entries with shard', async () => {
    const { cli, expectExecSuccess } = await runBrowserCliWithCwd(
      join(__dirname, 'fixtures', 'list'),
      { command: 'list', args: ['--shard=1/1', 'empty-before-hook'] },
    );

    await expectExecSuccess();

    const output = pathe.normalize(cli.stdout);
    expect(output).toContain(
      'empty-before-hook/added-by-hook.test.ts > should be listed when include is added by modifyRstestConfig after initial empty entries',
    );
  });

  it('should list browser files added after initial empty entries with filesOnly', async () => {
    const { cli, expectExecSuccess } = await runBrowserCliWithCwd(
      join(__dirname, 'fixtures', 'list'),
      { command: 'list', args: ['--filesOnly', 'empty-before-hook'] },
    );

    await expectExecSuccess();

    const output = pathe.normalize(cli.stdout);
    expect(output).toContain('empty-before-hook/added-by-hook.test.ts');
  });

  it('should emit parseable JSON stdout for browser list --json', async () => {
    const { cli, expectExecSuccess } = await runBrowserCliWithCwd(
      join(__dirname, 'fixtures', 'list'),
      { command: 'list', args: ['--json'] },
    );

    await expectExecSuccess();

    const parsed = JSON.parse(cli.stdout);
    expect(parsed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'browser list > should include this test in list',
          type: 'case',
        }),
      ]),
    );
  });
});
