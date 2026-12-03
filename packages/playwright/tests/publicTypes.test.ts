import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@rstest/core';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const coreDir = resolve(repoRoot, 'packages/core');
const playwrightDir = resolve(repoRoot, 'packages/playwright');
const tscBin = resolve(repoRoot, 'node_modules/typescript/bin/tsc');

const linkPackage = (tmpDir: string, pkgName: string, target: string): void => {
  const linkPath = join(tmpDir, 'node_modules', pkgName);
  mkdirSync(dirname(linkPath), { recursive: true });
  symlinkSync(target, linkPath, 'junction');
};

const moduleResolutions = ['Bundler', 'NodeNext'] as const;

const consumerSource = `
  import {
    expect,
    test,
    type PlaywrightTest,
    type PlaywrightTestBase,
  } from '@rstest/playwright';
  import { definePlaywrightConfig } from '@rstest/playwright/config';

  export const baseTest: PlaywrightTest = test;
  export const chainedOnly = () => test.only;
  export const chainedSkipIf = () => test.skipIf(true);
  export const chainedFail = () => test.fail;
  export const chainedFailAfterOnly = () => test.only.fail;
  export const typedChain = (): PlaywrightTestBase => test.concurrent.fail;
  export const extendedOnly = () => test.extend('custom', () => 123).only;
  export const playwrightConfig = definePlaywrightConfig({
    browserName: 'chromium',
  });
  export const assertion = expect;
`;

describe('@rstest/playwright public types', () => {
  for (const moduleResolution of moduleResolutions) {
    it(`emits declarations cleanly for PlaywrightTest chains under declaration + strict (${moduleResolution})`, () => {
      const tmpDir = mkdtempSync(join(tmpdir(), 'rstest-playwright-dts-'));
      try {
        linkPackage(tmpDir, '@rstest/core', coreDir);
        linkPackage(tmpDir, '@rstest/playwright', playwrightDir);
        for (const pkg of [
          '@rsbuild/core',
          '@types/chai',
          '@types/node',
          'playwright',
        ]) {
          const target = [playwrightDir, coreDir, repoRoot]
            .map((root) => join(root, 'node_modules', pkg))
            .find((candidate) => existsSync(candidate));
          if (target) {
            linkPackage(tmpDir, pkg, target);
          }
        }

        writeFileSync(
          join(tmpDir, 'package.json'),
          JSON.stringify({
            name: 'rstest-playwright-dts-consumer',
            type: 'module',
          }),
        );
        writeFileSync(join(tmpDir, 'index.ts'), consumerSource);
        writeFileSync(
          join(tmpDir, 'tsconfig.json'),
          JSON.stringify({
            compilerOptions: {
              target: 'ES2022',
              module: moduleResolution === 'NodeNext' ? 'NodeNext' : 'ESNext',
              moduleResolution,
              strict: true,
              declaration: true,
              emitDeclarationOnly: true,
              outDir: './out',
              skipLibCheck: false,
              types: ['node'],
            },
            include: ['index.ts'],
          }),
        );

        const result = spawnSync(
          process.execPath,
          [tscBin, '--project', join(tmpDir, 'tsconfig.json')],
          {
            encoding: 'utf-8',
          },
        );
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
        const emitted = readFileSync(join(tmpDir, 'out/index.d.ts'), 'utf-8');
        expect(emitted).not.toContain('/*elided*/');
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  }
});
