import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from '@rstest/core';
import { x } from 'tinyexec';

const fixtureDir = join(__dirname, 'fixtures/published-declarations');
const coreDistDir = join(__dirname, '../../packages/core/dist');

describe('published declarations', () => {
  it.for([
    { config: 'tsconfig.json' },
    { config: 'tsconfig.jest-matchers.json' },
  ])('$config should type-check', async ({ config }) => {
    const { exitCode, stderr, stdout } = await x(
      'pnpm',
      ['exec', 'tsc', '--project', config],
      {
        throwOnError: false,
        nodeOptions: {
          cwd: fixtureDir,
        },
      },
    );

    expect(exitCode, `${stdout}${stderr}`).toBe(0);
  });

  it('shares main-entry declarations with @rstest/core/api instead of duplicating them', () => {
    const indexDts = readFileSync(join(coreDistDir, 'index.d.ts'), 'utf-8');
    const apiDts = readFileSync(join(coreDistDir, 'api/index.d.ts'), 'utf-8');
    const declaredNames = (dts: string) =>
      new Set(
        Array.from(
          dts.matchAll(
            /(?:^|\*\/\s+)(?:export\s+)?declare\s+(?:interface|type|class|function|const|let|var|enum)\s+([A-Za-z_$][\w$]*)\b/gm,
          ),
          (m) => m[1]!,
        ),
      );

    const stripComments = (dts: string) =>
      dts.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/[^\n]*/gm, '');

    expect(stripComments(indexDts)).not.toMatch(/from\s+['"]@rstest\/core['"]/);
    expect(apiDts).toMatch(
      /^import type \{[^}]+\} from ['"]@rstest\/core['"];/m,
    );
    expect(apiDts).not.toMatch(
      /^import\s+(?!type\b)[^;]+from\s+['"]@rstest\/core['"]/m,
    );

    const indexDecls = declaredNames(indexDts);
    const duplicated = [...declaredNames(apiDts)].filter((name) =>
      indexDecls.has(name),
    );
    expect(duplicated).toEqual([]);
  });
});
