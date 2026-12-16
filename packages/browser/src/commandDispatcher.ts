import type { BrowserCommandContext } from '@rstest/core';
import type {
  BrowserDispatchHandler,
  BrowserDispatchRequest,
  BrowserProjectRuntime,
  CommandDispatchInvokeArgs,
} from './protocol';
import type {
  BrowserProviderImplementation,
  BrowserProviderPage,
} from './providers';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const validateInvokeArgs = (value: unknown): CommandDispatchInvokeArgs => {
  if (!isRecord(value)) {
    throw new Error(
      'Invalid browser command request: payload must be an object.',
    );
  }
  const { name, args, testPath, projectName, instanceName } = value;
  if (typeof name !== 'string' || name.length === 0) {
    throw new Error(
      'Invalid browser command request: name must be a non-empty string.',
    );
  }
  if (!Array.isArray(args)) {
    throw new Error('Invalid browser command request: args must be an array.');
  }
  if (typeof testPath !== 'string' || testPath.length === 0) {
    throw new Error(
      'Invalid browser command request: testPath must be a string.',
    );
  }
  if (typeof projectName !== 'string') {
    throw new Error(
      'Invalid browser command request: projectName must be a string.',
    );
  }
  if (instanceName !== undefined && typeof instanceName !== 'string') {
    throw new Error(
      'Invalid browser command request: instanceName must be a string.',
    );
  }
  return {
    name,
    args,
    testPath,
    projectName,
    ...(instanceName === undefined ? {} : { instanceName }),
  };
};

export type CreateBrowserCommandHandlerOptions = {
  resolveRow: (
    projectName: string,
    instanceName?: string,
  ) => BrowserProjectRuntime | undefined;
  resolveProvider: (
    projectName: string,
    testPath: string,
  ) => BrowserProviderImplementation;
  resolvePages: (
    target?: BrowserDispatchRequest['target'],
    runId?: string,
  ) => {
    runnerPage?: BrowserProviderPage;
    containerPage?: BrowserProviderPage;
  };
  timeoutFallbackMs: number;
};

export const createBrowserCommandHandler = ({
  resolveRow,
  resolveProvider,
  resolvePages,
  timeoutFallbackMs,
}: CreateBrowserCommandHandlerOptions): BrowserDispatchHandler => {
  return async (dispatchRequest) => {
    if (dispatchRequest.method !== 'invoke') {
      throw new Error(
        `Unsupported browser command dispatch method: ${dispatchRequest.method}`,
      );
    }

    const payload = validateInvokeArgs(dispatchRequest.args);
    // Trust host-stamped identity over client-supplied payload fields so a
    // project can never invoke commands belonging to another project.
    const projectName =
      dispatchRequest.target?.projectName ?? payload.projectName;
    const instanceName =
      dispatchRequest.target?.instanceName ?? payload.instanceName;

    const row = resolveRow(projectName, instanceName);
    if (!row) {
      throw new Error(
        `Unknown browser project "${projectName}"${instanceName ? ` (instance "${instanceName}")` : ''} for browser command "${payload.name}".`,
      );
    }

    const command =
      row.commands &&
      Object.prototype.hasOwnProperty.call(row.commands, payload.name)
        ? row.commands[payload.name]
        : undefined;
    if (typeof command !== 'function') {
      throw new Error(
        `Unknown browser command "${payload.name}" in project "${row.name}". Configure it under \`browser.commands\` in your Rstest config.`,
      );
    }

    const { runnerPage, containerPage } = resolvePages(
      dispatchRequest.target,
      dispatchRequest.runId,
    );
    if (dispatchRequest.target?.sessionId && !runnerPage) {
      throw new Error(
        `Runner page session not found for browser command: ${dispatchRequest.target.sessionId}`,
      );
    }
    if (!runnerPage && !containerPage) {
      throw new Error('Browser page is not initialized for browser command.');
    }

    const implementation = resolveProvider(row.name, payload.testPath);
    const provider = await implementation.createCommandProvider({
      containerPage: runnerPage ? undefined : containerPage,
      runnerPage,
      testPath: payload.testPath,
      projectName: row.name,
      timeoutFallbackMs,
    });

    const ctx: BrowserCommandContext = {
      projectName: row.name,
      projectRoot: row.projectRoot,
      instanceName: row.instanceName,
      browserName: row.browserName,
      testPath: payload.testPath,
      headless: row.headless,
      provider,
    };

    return command(ctx, ...payload.args);
  };
};
