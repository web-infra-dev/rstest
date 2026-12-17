import {
  type BrowserDispatchRequest,
  type CommandDispatchInvokeArgs,
  type CommandDispatchInvokeResult,
  DISPATCH_NAMESPACE_COMMANDS,
  RESERVED_BROWSER_COMMAND_NAMES,
} from '../protocol';
import {
  createRequestId,
  dispatchRpc,
  getRpcTimeout,
} from './dispatchTransport';

/**
 * Augment this interface via `declare module '@rstest/browser'` to add type
 * definitions for custom commands configured in `browser.commands`.
 *
 * When commands live in a dedicated file (using
 * `satisfies Record<string, BrowserCommand<PwContext>>`, not a widened
 * `: Record<string, BrowserCommand>` annotation), extend with
 * {@link InferBrowserCommands} instead of duplicating signatures manually.
 * Include a top-level `import type` so TypeScript treats the `.d.ts` file as
 * an augmentation rather than replacing `@rstest/browser`.
 *
 * @example
 * ```ts
 * // test/env.d.ts
 * import type { InferBrowserCommands } from '@rstest/browser';
 * import type { myCommands } from './commands';
 *
 * declare module '@rstest/browser' {
 *   interface BrowserCommands extends InferBrowserCommands<typeof myCommands> {}
 * }
 * ```
 *
 * @see https://rstest.rs/api/runtime-api/browser-mode/commands
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface BrowserCommands {}

/**
 * Derive client-side {@link BrowserCommands} method signatures from a host
 * `browser.commands` object by stripping the leading `ctx` parameter and
 * wrapping return types in `Promise`.
 *
 * Define the host object with `satisfies Record<string, BrowserCommand<...>>`
 * (rather than `: Record<string, BrowserCommand>`) so individual command names
 * and parameter types are preserved.
 *
 * @example
 * ```ts
 * import type { InferBrowserCommands } from '@rstest/browser';
 * import type { myCommands } from './commands';
 *
 * declare module '@rstest/browser' {
 *   interface BrowserCommands extends InferBrowserCommands<typeof myCommands> {}
 * }
 * ```
 *
 * @see https://rstest.rs/api/runtime-api/browser-mode/commands#inferbrowsercommands
 */
export type InferBrowserCommands<
  T extends Record<string, (...args: never[]) => unknown>,
> = {
  [K in keyof T]: T[K] extends (
    ctx: never,
    ...args: infer TArgs
  ) => infer TResult
    ? (...args: TArgs) => Promise<Awaited<TResult>>
    : never;
};

const getUrlSearchParam = (name: string): string | undefined => {
  try {
    const value = new URL(window.location.href).searchParams.get(name);
    return value ?? undefined;
  } catch {
    return undefined;
  }
};

const getCommandTarget = (): {
  testPath: string;
  projectName: string;
  instanceName?: string;
} => {
  if (typeof window === 'undefined' || !window.__RSTEST_BROWSER_OPTIONS__) {
    throw new Error(
      'Browser commands can only be called inside Rstest browser tests.',
    );
  }
  const options = window.__RSTEST_BROWSER_OPTIONS__;
  const testPath = options.testFile ?? getUrlSearchParam('testFile');
  if (!testPath) {
    throw new Error(
      'Browser commands require testFile in __RSTEST_BROWSER_OPTIONS__.',
    );
  }
  const { projectName, instanceName } = options;
  if (projectName === undefined) {
    throw new Error(
      'Browser commands require projectName in __RSTEST_BROWSER_OPTIONS__.',
    );
  }
  return { testPath, projectName, instanceName };
};

const invokeBrowserCommand = async (
  name: string,
  args: unknown[],
): Promise<unknown> => {
  const { testPath, projectName, instanceName } = getCommandTarget();
  const requestId = createRequestId('browser-command');
  const rpcTimeout = getRpcTimeout();
  const request: BrowserDispatchRequest = {
    requestId,
    namespace: DISPATCH_NAMESPACE_COMMANDS,
    method: 'invoke',
    args: {
      name,
      argsJson: JSON.stringify(args),
      testPath,
      projectName,
      ...(instanceName === undefined ? {} : { instanceName }),
    } satisfies CommandDispatchInvokeArgs,
    target: {
      testFile: testPath,
      projectName,
    },
  };

  const response = await dispatchRpc<CommandDispatchInvokeResult>({
    requestId,
    request,
    timeoutMs: rpcTimeout,
    staleMessage: `Stale browser command request ignored: ${name}`,
    timeoutMessage: `Browser command timeout after ${rpcTimeout / 1000}s: ${name}`,
  });

  return response?.valueJson === undefined
    ? undefined
    : (JSON.parse(response.valueJson) as unknown);
};

/**
 * Invoke custom host-side commands configured in `browser.commands`.
 *
 * Arguments and return values are JSON-serialized (encode binary data such as
 * `Buffer` as base64 on the host). Calling `commands.*` during test collection
 * (for example, at module top-level during `rstest list`) throws immediately.
 * Tests within the same file share the same Playwright `Page` and
 * `BrowserContext`; restore mutated browser state via `onTestFinished` or
 * `afterEach`.
 *
 * @see https://rstest.rs/api/runtime-api/browser-mode/commands
 */
export const commands: BrowserCommands = new Proxy(
  Object.create(null) as Record<string, never>,
  {
    get(_target, prop) {
      if (
        typeof prop !== 'string' ||
        RESERVED_BROWSER_COMMAND_NAMES.has(prop)
      ) {
        return undefined;
      }
      return (...args: unknown[]) => {
        if (
          typeof window !== 'undefined' &&
          window.__RSTEST_BROWSER_OPTIONS__?.mode === 'collect'
        ) {
          throw new Error(
            `Browser commands cannot be called during test collection (attempted to call commands.${prop}()).`,
          );
        }
        return invokeBrowserCommand(prop, args);
      };
    },
  },
) as BrowserCommands;
