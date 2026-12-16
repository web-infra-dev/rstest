import {
  type BrowserDispatchRequest,
  type CommandDispatchInvokeArgs,
  DISPATCH_NAMESPACE_COMMANDS,
  RESERVED_BROWSER_COMMAND_NAMES,
} from '../protocol';
import {
  createRequestId,
  dispatchRpc,
  getRpcTimeout,
} from './dispatchTransport';

/**
 * Derive client-side `BrowserCommands` method signatures from a host
 * `browser.commands` object so parameter and return types stay in sync.
 */
export type InferBrowserCommands<T extends Record<string, unknown>> = {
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
      args,
      testPath,
      projectName,
      ...(instanceName === undefined ? {} : { instanceName }),
    } satisfies CommandDispatchInvokeArgs,
    target: {
      testFile: testPath,
      projectName,
    },
  };

  return dispatchRpc<unknown>({
    requestId,
    request,
    timeoutMs: rpcTimeout,
    staleMessage: `Stale browser command request ignored: ${name}`,
    timeoutMessage: `Browser command timeout after ${rpcTimeout / 1000}s: ${name}`,
  });
};

/**
 * Invoke custom host-side commands configured in `browser.commands`.
 */
export const commands: Record<string, (...args: never[]) => Promise<unknown>> =
  new Proxy(Object.create(null) as Record<string, never>, {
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
  });

/**
 * Create a typed client proxy for calling custom host commands configured in
 * `browser.commands`, without relying on global `BrowserCommands` module
 * augmentation. Ideal for multi-project setups where different projects expose
 * different commands.
 */
export const createCommandsClient = <
  T extends Record<string, unknown>,
>(): InferBrowserCommands<T> => commands as unknown as InferBrowserCommands<T>;
