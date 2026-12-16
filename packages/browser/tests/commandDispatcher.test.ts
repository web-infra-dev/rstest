import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'pathe';
import { describe, expect, it, rs } from '@rstest/core';
import { CommandCleanupRegistry } from '../src/commandCleanupRegistry';
import { decodeCommandValue, encodeCommandArgs } from '../src/commandCodec';
import { createBrowserCommandHandler } from '../src/commandDispatcher';
import {
  type BrowserDispatchRequest,
  type BrowserProjectRuntime,
  DISPATCH_NAMESPACE_COMMANDS,
} from '../src/protocol';
import type {
  BrowserProviderImplementation,
  BrowserProviderPage,
} from '../src/providers';

const makeRow = (
  overrides: Partial<BrowserProjectRuntime> = {},
): BrowserProjectRuntime => ({
  name: 'alpha',
  browserName: 'chromium',
  instanceName: 'desktop',
  reportedName: 'alpha (desktop)',
  headless: true,
  environmentName: 'alpha',
  projectRoot: '/workspace/alpha',
  hasSetupFiles: false,
  screenshotFailures: false,
  providerOptions: {},
  launchKey: '[playwright,chromium]',
  runtimeConfig: {} as BrowserProjectRuntime['runtimeConfig'],
  ...overrides,
});

const fakePage = {} as BrowserProviderPage;

const createFakeProvider = (): BrowserProviderImplementation => ({
  name: 'playwright',
  launchRuntime: rs.fn(),
  dispatchRpc: rs.fn(),
  createCommandProvider: rs.fn(async () => ({
    name: 'playwright' as const,
    page: fakePage,
    context: { fakeContext: true },
    root: fakePage,
    frame: async () => ({ fakeFrame: true }),
    resolveLocator: (value: unknown) => value,
  })),
});

describe('CommandCleanupRegistry', () => {
  it('runs cleanups in LIFO order per scope and continues after errors', async () => {
    const registry = new CommandCleanupRegistry();
    const order: string[] = [];

    registry.register('session:1', 'test-a', () => {
      order.push('a-1');
    });
    registry.register('session:1', 'test-a', () => {
      order.push('a-2');
      throw new Error('cleanup-a-2-failed');
    });
    registry.register('session:1', 'test-a', () => {
      order.push('a-3');
    });
    registry.register('session:1', 'file-1', () => {
      order.push('file-1');
    });

    await expect(registry.drainScopes('session:1', ['test-a'])).rejects.toThrow(
      'cleanup-a-2-failed',
    );
    expect(order).toEqual(['a-3', 'a-2', 'a-1']);
    expect(registry.hasOwner('session:1')).toBe(true);

    await registry.drainOwner('session:1');
    expect(order).toEqual(['a-3', 'a-2', 'a-1', 'file-1']);
    expect(registry.hasOwner('session:1')).toBe(false);
  });

  it('aggregates multiple cleanup failures without skipping remaining callbacks', async () => {
    const registry = new CommandCleanupRegistry();
    const ran: string[] = [];

    registry.register('run:1', 'test-1', () => {
      ran.push('first');
      throw new Error('err-1');
    });
    registry.register('run:1', 'test-1', () => {
      ran.push('second');
      throw new Error('err-2');
    });

    let caught: unknown;
    try {
      await registry.drainScopes('run:1', ['test-1']);
    } catch (error) {
      caught = error;
    }

    expect(ran).toEqual(['second', 'first']);
    expect(caught).toBeInstanceOf(AggregateError);
    expect((caught as AggregateError).errors).toHaveLength(2);
  });

  it('rejects non-function cleanup callbacks', () => {
    const registry = new CommandCleanupRegistry();
    expect(() =>
      registry.register('session:1', 'test-1', 'bad' as unknown as () => void),
    ).toThrow(/ctx\.onCleanup\(\) expects a function/);
  });
});

describe('createBrowserCommandHandler', () => {
  it('passes invariant ctx, enforces host-authoritative project isolation, and round-trips wire values', async () => {
    const tmpRoot = await fs.mkdtemp(join(tmpdir(), 'rstest-cmd-root-'));
    try {
      await fs.writeFile(
        join(tmpRoot, 'fixture.txt'),
        'hello-fixture',
        'utf-8',
      );

      const cleanupOrder: string[] = [];
      const alphaRow = makeRow({
        name: 'alpha',
        projectRoot: tmpRoot,
        commands: {
          async inspect(
            ctx,
            first: unknown,
            second: unknown,
            bytes: Uint8Array,
          ) {
            const safePath = await ctx.assertPathWithinRoot('fixture.txt');
            const content = await fs.readFile(safePath, 'utf-8');
            ctx.onCleanup(() => {
              cleanupOrder.push('cleanup-1');
            });
            ctx.onCleanup(() => {
              cleanupOrder.push('cleanup-2');
            });
            return {
              meta: {
                projectName: ctx.projectName,
                projectRoot: ctx.projectRoot,
                instanceName: ctx.instanceName,
                browserName: ctx.browserName,
                testPath: ctx.testPath,
                headless: ctx.headless,
                providerName: ctx.provider.name,
              },
              args: [first, second, Array.from(bytes)],
              content,
              binary: Buffer.from([1, 2, 3]),
            };
          },
          async escapeRoot(ctx) {
            return ctx.assertPathWithinRoot('../outside.txt');
          },
          async touchGit(ctx) {
            return ctx.assertPathWithinRoot('.git/config');
          },
        },
      });
      const betaRow = makeRow({
        name: 'beta',
        projectRoot: tmpRoot,
        commands: {
          onlyBeta: () => 'beta-only',
        },
      });

      const cleanupRegistry = new CommandCleanupRegistry();
      const provider = createFakeProvider();
      const handler = createBrowserCommandHandler({
        cleanupRegistry,
        resolveRow: (projectName) =>
          projectName === 'alpha'
            ? alphaRow
            : projectName === 'beta'
              ? betaRow
              : undefined,
        resolveProvider: () => provider,
        resolvePages: () => ({ runnerPage: fakePage }),
        timeoutFallbackMs: 5_000,
      });

      const wireResult = await handler({
        requestId: 'req-1',
        namespace: DISPATCH_NAMESPACE_COMMANDS,
        method: 'invoke',
        args: {
          name: 'inspect',
          args: encodeCommandArgs([undefined, 'ok', new Uint8Array([9, 8])]),
          testPath: join(tmpRoot, 'a.test.ts'),
          projectName: 'alpha',
          instanceName: 'desktop',
          scopeId: 'case-1',
        },
        target: {
          sessionId: 'session-1',
          projectName: 'alpha',
          instanceName: 'desktop',
        },
      } satisfies BrowserDispatchRequest);

      const decoded = decodeCommandValue(wireResult) as {
        meta: Record<string, unknown>;
        args: unknown[];
        content: string;
        binary: Uint8Array;
      };
      expect(decoded.meta).toEqual({
        projectName: 'alpha',
        projectRoot: tmpRoot,
        instanceName: 'desktop',
        browserName: 'chromium',
        testPath: join(tmpRoot, 'a.test.ts'),
        headless: true,
        providerName: 'playwright',
      });
      expect(decoded.args).toEqual([undefined, 'ok', [9, 8]]);
      expect(decoded.content).toBe('hello-fixture');
      expect(decoded.binary).toBeInstanceOf(Uint8Array);
      expect(Array.from(decoded.binary)).toEqual([1, 2, 3]);

      // Spoofing payload.projectName='alpha' from beta target must stay isolated to beta.
      await expect(
        handler({
          requestId: 'req-2',
          namespace: DISPATCH_NAMESPACE_COMMANDS,
          method: 'invoke',
          args: {
            name: 'inspect',
            args: [],
            testPath: join(tmpRoot, 'b.test.ts'),
            projectName: 'alpha',
            scopeId: 'case-2',
          },
          target: {
            sessionId: 'session-2',
            projectName: 'beta',
            instanceName: 'desktop',
          },
        }),
      ).rejects.toThrow(/Unknown browser command "inspect" in project "beta"/);

      // Prototype properties must never be callable as commands.
      await expect(
        handler({
          requestId: 'req-3',
          namespace: DISPATCH_NAMESPACE_COMMANDS,
          method: 'invoke',
          args: {
            name: 'toString',
            args: [],
            testPath: join(tmpRoot, 'a.test.ts'),
            projectName: 'alpha',
            scopeId: 'case-1',
          },
          target: {
            sessionId: 'session-1',
            projectName: 'alpha',
          },
        }),
      ).rejects.toThrow(
        /Unknown browser command "toString" in project "alpha"/,
      );

      // Path security boundaries.
      await expect(
        handler({
          requestId: 'req-4',
          namespace: DISPATCH_NAMESPACE_COMMANDS,
          method: 'invoke',
          args: {
            name: 'escapeRoot',
            args: [],
            testPath: join(tmpRoot, 'a.test.ts'),
            projectName: 'alpha',
            scopeId: 'case-1',
          },
          target: { sessionId: 'session-1', projectName: 'alpha' },
        }),
      ).rejects.toThrow(/outside project root/);

      await expect(
        handler({
          requestId: 'req-5',
          namespace: DISPATCH_NAMESPACE_COMMANDS,
          method: 'invoke',
          args: {
            name: 'touchGit',
            args: [],
            testPath: join(tmpRoot, 'a.test.ts'),
            projectName: 'alpha',
            scopeId: 'case-1',
          },
          target: { sessionId: 'session-1', projectName: 'alpha' },
        }),
      ).rejects.toThrow(/cannot access \.git paths/);

      // Drain per-test cleanup scope via cleanup method.
      await handler({
        requestId: 'req-6',
        namespace: DISPATCH_NAMESPACE_COMMANDS,
        method: 'cleanup',
        args: {
          scopeIds: ['case-1'],
          testPath: join(tmpRoot, 'a.test.ts'),
          projectName: 'alpha',
        },
        target: { sessionId: 'session-1', projectName: 'alpha' },
      });
      expect(cleanupOrder).toEqual(['cleanup-2', 'cleanup-1']);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('rejects late ctx.onCleanup registration after the command resolves', async () => {
    let leakedOnCleanup: ((fn: () => void) => void) | undefined;
    const row = makeRow({
      commands: {
        leak(ctx) {
          leakedOnCleanup = ctx.onCleanup;
        },
      },
    });
    const handler = createBrowserCommandHandler({
      cleanupRegistry: new CommandCleanupRegistry(),
      resolveRow: () => row,
      resolveProvider: () => createFakeProvider(),
      resolvePages: () => ({ runnerPage: fakePage }),
      timeoutFallbackMs: 5_000,
    });

    await handler({
      requestId: 'req-leak',
      namespace: DISPATCH_NAMESPACE_COMMANDS,
      method: 'invoke',
      args: {
        name: 'leak',
        args: [],
        testPath: '/workspace/alpha/a.test.ts',
        projectName: 'alpha',
        scopeId: 'case-1',
      },
      target: { sessionId: 'session-1', projectName: 'alpha' },
    });

    expect(() => leakedOnCleanup?.(() => {})).toThrow(
      /Cannot register ctx\.onCleanup\(\) after browser command "leak" has finished/,
    );
  });

  it('drains cleanups registered after the invocation owner or scope has already retired', async () => {
    const events: string[] = [];
    let releaseOwnerCommand!: () => void;
    let releaseScopeCommand!: () => void;
    const ownerStarted = new Promise<void>((resolve) => {
      releaseOwnerCommand = resolve;
    });
    const scopeStarted = new Promise<void>((resolve) => {
      releaseScopeCommand = resolve;
    });

    let resumeOwnerCommand!: () => void;
    const ownerGate = new Promise<void>((resolve) => {
      resumeOwnerCommand = resolve;
    });
    let resumeScopeCommand!: () => void;
    const scopeGate = new Promise<void>((resolve) => {
      resumeScopeCommand = resolve;
    });

    const row = makeRow({
      commands: {
        async slowOwner(ctx) {
          releaseOwnerCommand();
          await ownerGate;
          ctx.onCleanup(() => {
            events.push('late-owner-1');
          });
          ctx.onCleanup(() => {
            events.push('late-owner-2');
          });
          return 'owner-done';
        },
        async slowScope(ctx) {
          ctx.onCleanup(() => {
            events.push('early-scope');
          });
          releaseScopeCommand();
          await scopeGate;
          ctx.onCleanup(() => {
            events.push('late-scope');
          });
          return 'scope-done';
        },
      },
    });

    const cleanupRegistry = new CommandCleanupRegistry();
    const handler = createBrowserCommandHandler({
      cleanupRegistry,
      resolveRow: () => row,
      resolveProvider: () => createFakeProvider(),
      resolvePages: () => ({ runnerPage: fakePage }),
      timeoutFallbackMs: 5_000,
    });

    const ownerPromise = handler({
      requestId: 'req-slow-owner',
      namespace: DISPATCH_NAMESPACE_COMMANDS,
      method: 'invoke',
      args: {
        name: 'slowOwner',
        args: [],
        testPath: '/workspace/alpha/a.test.ts',
        projectName: 'alpha',
        scopeId: 'case-owner',
      },
      target: { sessionId: 'session-retired', projectName: 'alpha' },
    });
    await ownerStarted;
    await cleanupRegistry.drainOwner('session:session-retired');
    resumeOwnerCommand();
    expect(decodeCommandValue(await ownerPromise)).toBe('owner-done');
    expect(events).toEqual(['late-owner-2', 'late-owner-1']);
    expect(cleanupRegistry.hasOwner('session:session-retired')).toBe(false);

    const scopePromise = handler({
      requestId: 'req-slow-scope',
      namespace: DISPATCH_NAMESPACE_COMMANDS,
      method: 'invoke',
      args: {
        name: 'slowScope',
        args: [],
        testPath: '/workspace/alpha/a.test.ts',
        projectName: 'alpha',
        scopeId: 'case-timeout',
      },
      target: { sessionId: 'session-active', projectName: 'alpha' },
    });
    await scopeStarted;
    await cleanupRegistry.drainScopes('session:session-active', [
      'case-timeout',
    ]);
    expect(events).toEqual(['late-owner-2', 'late-owner-1', 'early-scope']);
    resumeScopeCommand();
    expect(decodeCommandValue(await scopePromise)).toBe('scope-done');
    expect(events).toEqual([
      'late-owner-2',
      'late-owner-1',
      'early-scope',
      'late-scope',
    ]);
    expect(cleanupRegistry.hasOwner('session:session-active')).toBe(false);
  });
});
