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
  import type { BrowserCommand, BrowserCommandContext } from '@rstest/core';
  import {
    commands,
    createCommandsClient,
    type BrowserElementExpect,
    type InferBrowserCommands,
    type Locator,
    type ToMatchScreenshotOptions,
  } from '@rstest/browser';

  type AssertEqual<A, B> =
    (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
      ? true
      : false;
  const assertExact = <T extends true>(): T => true as T;

  type HostCommands = {
    echo: (ctx: BrowserCommandContext, text: string, count?: number) => Promise<string>;
    screenshot: (ctx: BrowserCommandContext, target: Locator) => Promise<Buffer>;
    bundle: (ctx: BrowserCommandContext) => Promise<{ image: Buffer; createdAt: Date; ok: boolean }>;
    ping: () => 'pong';
    badRegex: () => RegExp;
    badFn: () => () => void;
    badBigInt: () => bigint;
    badSymbol: () => symbol;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    anyReturn: () => any;
  };

  declare module '@rstest/browser' {
    interface BrowserCommands extends InferBrowserCommands<HostCommands> {
      manualCommand(flag: boolean): Promise<number>;
    }
  }

  export const checkHostCommandsShape = (cmds: HostCommands) => {
    const record: Record<string, BrowserCommand> = cmds;
    return record;
  };

  export async function verifyCommandsTypes(locator: Locator) {
    const echoed: string = await commands.echo('hello');
    const echoedWithCount: string = await commands.echo('hello', 2);
    const png: Uint8Array = await commands.screenshot(locator);
    const bundled: { image: Uint8Array; createdAt: string; ok: boolean } =
      await commands.bundle();
    const pong: 'pong' = await commands.ping();
    const manual: number = await commands.manualCommand(true);
    assertExact<AssertEqual<Awaited<ReturnType<typeof commands.badRegex>>, never>>();
    assertExact<AssertEqual<Awaited<ReturnType<typeof commands.badFn>>, never>>();
    assertExact<AssertEqual<Awaited<ReturnType<typeof commands.badBigInt>>, never>>();
    assertExact<AssertEqual<Awaited<ReturnType<typeof commands.badSymbol>>, never>>();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    assertExact<AssertEqual<Awaited<ReturnType<typeof commands.anyReturn>>, any>>();
    // @ts-expect-error wrong argument type for inferred command
    await commands.echo(123);
    // @ts-expect-error wrong argument type for manual augmented command
    await commands.manualCommand('yes');
    // @ts-expect-error unknown command must fail type checking
    await commands.nonExistentCommand();
    return { echoed, echoedWithCount, png, bundled, pong, manual };
  }

  type ProjectACommands = {
    seed: (ctx: BrowserCommandContext, role: 'admin') => Promise<{ id: string }>;
    onlyA: (ctx: BrowserCommandContext) => Promise<Date>;
  };

  type ProjectBCommands = {
    seed: (ctx: BrowserCommandContext, count: number) => Promise<number>;
    onlyB: (ctx: BrowserCommandContext) => Promise<Buffer>;
  };

  export async function verifyScopedClients() {
    const clientA = createCommandsClient<ProjectACommands>();
    const clientB = createCommandsClient<ProjectBCommands>();

    const seededA: { id: string } = await clientA.seed('admin');
    const dateIso: string = await clientA.onlyA();
    const seededB: number = await clientB.seed(3);
    const bytesB: Uint8Array = await clientB.onlyB();

    // @ts-expect-error clientA does not expose ProjectB commands
    await clientA.onlyB();
    // @ts-expect-error clientB enforces ProjectB's signature for seed
    await clientB.seed('admin');

    return { seededA, dateIso, seededB, bytesB };
  }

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
        expect(emitted).not.toContain('playwright');
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it(`compiles @rstest/browser client declarations without @types/node or playwright (${moduleResolution})`, () => {
      const tmpDir = mkdtempSync(join(tmpdir(), 'rstest-browser-dts-web-'));
      try {
        linkPackage(tmpDir, '@rstest/core', coreDir);
        linkPackage(tmpDir, '@rstest/browser', browserDir);
        for (const pkg of ['@rsbuild/core', '@types/chai']) {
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
            name: 'rstest-browser-dts-web-consumer',
            type: 'module',
          }),
        );
        writeFileSync(
          join(tmpDir, 'index.ts'),
          `
            import {
              commands,
              createCommandsClient,
              type InferBrowserCommands,
              type Locator,
            } from '@rstest/browser';
            declare module '@rstest/browser' {
              interface BrowserCommands {
                capture(target: Locator): Promise<Uint8Array>;
              }
            }
            type ScopedHost = {
              read(ctx: unknown, key: string): Promise<Uint8Array>;
              timestamp(ctx: unknown): Date;
            };
            export type Derived = InferBrowserCommands<ScopedHost>;
            export const scoped = createCommandsClient<ScopedHost>();
            export const run = async (target: Locator) => {
              const bytes: Uint8Array = await commands.capture(target);
              const ts: string = await scoped.timestamp();
              return { bytes, ts };
            };
          `,
        );
        writeFileSync(
          join(tmpDir, 'tsconfig.json'),
          JSON.stringify({
            compilerOptions: {
              target: 'ES2022',
              lib: ['ES2022', 'DOM'],
              module: moduleResolution === 'NodeNext' ? 'NodeNext' : 'ESNext',
              moduleResolution,
              strict: true,
              noEmit: true,
              skipLibCheck: false,
              types: [],
            },
            include: ['index.ts'],
          }),
        );

        const result = spawnSync(
          process.execPath,
          [tscBin, '--project', join(tmpDir, 'tsconfig.json')],
          { encoding: 'utf-8' },
        );
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  }
});
