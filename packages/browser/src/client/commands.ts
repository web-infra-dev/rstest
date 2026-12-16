import type { CurrentTaskInfo } from '@rstest/core/internal/browser-runtime';
import { decodeCommandValue, encodeCommandArgs } from '../commandCodec';
import {
  type BrowserDispatchRequest,
  type CommandDispatchCleanupArgs,
  type CommandDispatchInvokeArgs,
  DISPATCH_NAMESPACE_COMMANDS,
  getFileTaskId,
  RESERVED_BROWSER_COMMAND_NAMES,
} from '../protocol';
import {
  createRequestId,
  dispatchRpc,
  getRpcTimeout,
} from './dispatchTransport';
import { getLocatorIr, isLocator } from './locator';

type CommandWireReturn<T> = 0 extends 1 & T
  ? T
  : T extends Uint8Array
    ? Uint8Array
    : T extends Date
      ? string
      : T extends RegExp | symbol | bigint | ((...args: never[]) => unknown)
        ? never
        : T extends object
          ? { [K in keyof T]: CommandWireReturn<T[K]> }
          : T;

/**
 * Derive client-side `BrowserCommands` method signatures from a host
 * `browser.commands` object so parameter and return types stay in sync.
 */
export type InferBrowserCommands<T extends Record<string, unknown>> = {
  [K in keyof T]: T[K] extends (
    ctx: never,
    ...args: infer TArgs
  ) => infer TResult
    ? (...args: TArgs) => Promise<CommandWireReturn<Awaited<TResult>>>
    : never;
};

type CommandScopeReaders = {
  getCurrentTask: () => CurrentTaskInfo | undefined;
  isRunningConcurrentTests: () => boolean;
};

type CommandRuntimeState = {
  scopeReaders: CommandScopeReaders | undefined;
  pendingCleanupScopes: Set<string>;
};

const COMMAND_STATE_SYMBOL = Symbol.for('rstest.browser.commandState');

type GlobalWithCommandState = typeof globalThis & {
  [COMMAND_STATE_SYMBOL]?: CommandRuntimeState;
};

// Share lifecycle state via a realm-level symbol so `rs.resetModules()` reloads
// of `@rstest/browser` stay connected to the running browser runner.
const getCommandState = (): CommandRuntimeState => {
  const store = globalThis as GlobalWithCommandState;
  store[COMMAND_STATE_SYMBOL] ??= {
    scopeReaders: undefined,
    pendingCleanupScopes: new Set<string>(),
  };
  return store[COMMAND_STATE_SYMBOL];
};

export const setCommandScopeReaders = (
  readers: CommandScopeReaders | undefined,
): void => {
  getCommandState().scopeReaders = readers;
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

const resolveInvocationScopeId = (testPath: string): string => {
  const { scopeReaders } = getCommandState();
  if (scopeReaders && !scopeReaders.isRunningConcurrentTests()) {
    const current = scopeReaders.getCurrentTask();
    if (current?.taskId) {
      return current.taskId;
    }
  }
  return getFileTaskId(testPath);
};

const dispatchCleanup = (scopeIds: string[]): Promise<void> => {
  const { testPath, projectName, instanceName } = getCommandTarget();
  const requestId = createRequestId('browser-command-cleanup');
  const timeoutMs = getRpcTimeout('framework');
  const request: BrowserDispatchRequest = {
    requestId,
    namespace: DISPATCH_NAMESPACE_COMMANDS,
    method: 'cleanup',
    args: {
      scopeIds,
      testPath,
      projectName,
      ...(instanceName === undefined ? {} : { instanceName }),
    } satisfies CommandDispatchCleanupArgs,
    target: {
      testFile: testPath,
      projectName,
    },
  };
  return dispatchRpc<void>({
    requestId,
    request,
    timeoutMs,
    staleMessage: 'Stale browser command cleanup request ignored.',
    timeoutMessage: `Browser command cleanup timed out after ${timeoutMs / 1000}s.`,
  });
};

export const cleanupCommandsForScope = (
  scopeId: string | undefined,
): Promise<void> | undefined => {
  const { pendingCleanupScopes } = getCommandState();
  if (!scopeId || !pendingCleanupScopes.has(scopeId)) {
    return undefined;
  }
  pendingCleanupScopes.delete(scopeId);
  return dispatchCleanup([scopeId]);
};

export const cleanupAllPendingCommands = (): Promise<void> | undefined => {
  const { pendingCleanupScopes } = getCommandState();
  if (pendingCleanupScopes.size === 0) {
    return undefined;
  }
  const scopeIds = Array.from(pendingCleanupScopes);
  pendingCleanupScopes.clear();
  return dispatchCleanup(scopeIds);
};

const invokeBrowserCommand = async (
  name: string,
  args: unknown[],
): Promise<unknown> => {
  const { testPath, projectName, instanceName } = getCommandTarget();
  const scopeId = resolveInvocationScopeId(testPath);
  const requestId = createRequestId('browser-command');
  const rpcTimeout = getRpcTimeout();
  const encodedArgs = encodeCommandArgs(args, {
    encodeLocator: (value) =>
      isLocator(value) ? getLocatorIr(value) : undefined,
  });

  // Record the scope before awaiting so cleanups registered before a thrown
  // command error still run when the test or file ends.
  getCommandState().pendingCleanupScopes.add(scopeId);

  const request: BrowserDispatchRequest = {
    requestId,
    namespace: DISPATCH_NAMESPACE_COMMANDS,
    method: 'invoke',
    args: {
      name,
      args: encodedArgs,
      testPath,
      projectName,
      ...(instanceName === undefined ? {} : { instanceName }),
      scopeId,
    } satisfies CommandDispatchInvokeArgs,
    target: {
      testFile: testPath,
      projectName,
    },
  };

  const wireResult = await dispatchRpc<unknown>({
    requestId,
    request,
    timeoutMs: rpcTimeout,
    staleMessage: `Stale browser command request ignored: ${name}`,
    timeoutMessage: `Browser command timeout after ${rpcTimeout / 1000}s: ${name}`,
  });

  return decodeCommandValue(wireResult);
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
