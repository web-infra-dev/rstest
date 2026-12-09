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
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@rstest/core';
import { dirname, join, resolve } from 'pathe';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const coreDir = resolve(repoRoot, 'packages/core');
const browserDir = resolve(repoRoot, 'packages/browser');
const tscBin = resolve(repoRoot, 'node_modules/typescript/bin/tsc');

const linkPackage = (tmpDir: string, pkgName: string, target: string): void => {
  const linkPath = join(tmpDir, 'node_modules', pkgName);
  mkdirSync(dirname(linkPath), { recursive: true });
  symlinkSync(target, linkPath, 'junction');
};

const moduleResolutions = ['Bundler', 'NodeNext'] as const;

const consumerSource = `
  import { expect } from '@rstest/core';
  import {
    type BrowserElementExpect,
    type Locator,
    type ToMatchScreenshotOptions,
  } from '@rstest/browser';

  export function expectElement(locator: Locator) {
    // @ts-expect-error internal IR must not leak onto the public Locator type
    void locator.ir;
    return expect.element(locator);
  }

  export const typedExpectElement = (
    locator: Locator,
  ): BrowserElementExpect => expect.element(locator);

  export function makeScreenshotOptions() {
    const options: NonNullable<
      Parameters<ReturnType<typeof expect>['toMatchScreenshot']>[1]
    > = { threshold: 0.1 };
    return options;
  }

  export const explicitScreenshotOptions: ToMatchScreenshotOptions = {
    threshold: 0.1,
    maxDiffPixels: 10,
  };

  export const syncTo = () => expect(1).to;
  export const poll = () => expect.poll(() => 1);
  export const negativePoll = () => expect.poll(() => 1).not;
  export const chainedPoll = () => expect.poll(() => 1).to;
  export const negativeChainedPoll = () => expect.poll(() => 1).to.not;
  export const resolves = () => expect(Promise.resolve(1)).resolves;
  export const negativeResolves = () =>
    expect(Promise.resolve(1)).resolves.not;
  export const chainedResolves = () =>
    expect(Promise.resolve(1)).resolves.to;
  export const negativeChainedResolves = () =>
    expect(Promise.resolve(1)).resolves.to.not;

  export async function verifyAsyncAssertionHelpers(locator: Locator) {
    await expect(locator).to.toMatchScreenshot({ threshold: 0.1 });
    await poll().toBe(1);
    await negativePoll().toBe(2);
    await chainedPoll().toBe(1);
    await negativeChainedPoll().toBe(2);
    await resolves().toBe(1);
    await negativeResolves().toBe(2);
    await chainedResolves().toBe(1);
    await negativeChainedResolves().toBe(2);
    // @ts-expect-error toThrow is omitted on ExpectPollAssertion across Chai chains
    await expect.poll(() => 1).to.toThrow();
  }
`;

describe('@rstest/browser public types', () => {
  for (const moduleResolution of moduleResolutions) {
    it(`emits declarations cleanly for BrowserElementExpect and ToMatchScreenshotOptions under declaration + strict (${moduleResolution})`, () => {
      const tmpDir = mkdtempSync(join(tmpdir(), 'rstest-browser-dts-'));
      try {
        linkPackage(tmpDir, '@rstest/core', coreDir);
        linkPackage(tmpDir, '@rstest/browser', browserDir);
        for (const pkg of ['@rsbuild/core', '@types/chai', '@types/node']) {
          const target = [coreDir, repoRoot]
            .map((root) => join(root, 'node_modules', pkg))
            .find((candidate) => existsSync(candidate));
          if (target) {
            linkPackage(tmpDir, pkg, target);
          }
        }

        writeFileSync(
          join(tmpDir, 'package.json'),
          JSON.stringify({
            name: 'rstest-browser-dts-consumer',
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
