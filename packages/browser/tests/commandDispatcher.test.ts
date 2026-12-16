import { describe, expect, it, rs } from '@rstest/core';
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
  })),
});

describe('createBrowserCommandHandler', () => {
  it('passes ctx metadata and enforces host-authoritative project isolation', async () => {
    const alphaRow = makeRow({
      name: 'alpha',
      commands: {
        inspect(ctx, first: string, count: number) {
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
            args: [first, count],
          };
        },
      },
    });
    const betaRow = makeRow({
      name: 'beta',
      commands: {
        onlyBeta: () => 'beta-only',
      },
    });

    const provider = createFakeProvider();
    const handler = createBrowserCommandHandler({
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

    const result = await handler({
      requestId: 'req-1',
      namespace: DISPATCH_NAMESPACE_COMMANDS,
      method: 'invoke',
      args: {
        name: 'inspect',
        args: ['ok', 42],
        testPath: '/workspace/alpha/a.test.ts',
        projectName: 'alpha',
        instanceName: 'desktop',
      },
      target: {
        sessionId: 'session-1',
        projectName: 'alpha',
        instanceName: 'desktop',
      },
    } satisfies BrowserDispatchRequest);

    expect(result).toEqual({
      meta: {
        projectName: 'alpha',
        projectRoot: '/workspace/alpha',
        instanceName: 'desktop',
        browserName: 'chromium',
        testPath: '/workspace/alpha/a.test.ts',
        headless: true,
        providerName: 'playwright',
      },
      args: ['ok', 42],
    });

    // Spoofing payload.projectName='alpha' from beta target must stay isolated to beta.
    await expect(
      handler({
        requestId: 'req-2',
        namespace: DISPATCH_NAMESPACE_COMMANDS,
        method: 'invoke',
        args: {
          name: 'inspect',
          args: [],
          testPath: '/workspace/alpha/b.test.ts',
          projectName: 'alpha',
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
          testPath: '/workspace/alpha/a.test.ts',
          projectName: 'alpha',
        },
        target: {
          sessionId: 'session-1',
          projectName: 'alpha',
        },
      }),
    ).rejects.toThrow(/Unknown browser command "toString" in project "alpha"/);

    await expect(
      handler({
        requestId: 'req-4',
        namespace: DISPATCH_NAMESPACE_COMMANDS,
        method: 'unknown',
        args: {},
        target: {
          sessionId: 'session-1',
          projectName: 'alpha',
        },
      }),
    ).rejects.toThrow(/Unsupported browser command dispatch method/);
  });
});
