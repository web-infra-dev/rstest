export type BrowserLocatorText =
  | { type: 'string'; value: string }
  | { type: 'regexp'; source: string; flags?: string };

export type BrowserLocatorFilterOptions = {
  hasText?: BrowserLocatorText;
  hasNotText?: BrowserLocatorText;
  has?: BrowserLocatorIR;
  hasNot?: BrowserLocatorIR;
};

type BrowserLocatorStep =
  | { type: 'element'; id: string }
  | { type: 'contentFrame' }
  | {
      type: 'getByRole';
      role: string;
      options?: {
        name?: BrowserLocatorText;
        exact?: boolean;
        checked?: boolean;
        disabled?: boolean;
        expanded?: boolean;
        selected?: boolean;
        pressed?: boolean;
        includeHidden?: boolean;
        level?: number;
      };
    }
  | {
      type: 'locator';
      selector: string;
      options?: BrowserLocatorFilterOptions;
    }
  | {
      type: 'getByText';
      text: BrowserLocatorText;
      options?: { exact?: boolean };
    }
  | {
      type: 'getByLabel';
      text: BrowserLocatorText;
      options?: { exact?: boolean };
    }
  | {
      type: 'getByPlaceholder';
      text: BrowserLocatorText;
      options?: { exact?: boolean };
    }
  | {
      type: 'getByAltText';
      text: BrowserLocatorText;
      options?: { exact?: boolean };
    }
  | {
      type: 'getByTitle';
      text: BrowserLocatorText;
      options?: { exact?: boolean };
    }
  | {
      type: 'getByTestId';
      text: BrowserLocatorText;
    }
  | {
      type: 'filter';
      options: BrowserLocatorFilterOptions & {
        visible?: boolean;
      };
    }
  | { type: 'and'; locator: BrowserLocatorIR }
  | { type: 'or'; locator: BrowserLocatorIR }
  | { type: 'nth'; index: number }
  | { type: 'first' }
  | { type: 'last' };

export type BrowserLocatorIR = {
  steps: BrowserLocatorStep[];
};

export type ScreenshotMatchOutcome = 'added' | 'updated' | 'matched';

export type BrowserRpcRequest = {
  id: string;
  /** Absolute test file path for locating runner iframe */
  testPath: string;
  /** Project identity; paths alone do not distinguish overlapping projects. */
  projectName: string;
  /**
   * Instance identity of the requesting page, so per-instance lookups
   * (`expect.toMatchScreenshot`, reference paths, failure screenshots)
   * attribute correctly when several instances run the same file. Set by the
   * runner options.
   */
  instanceName?: string;
  kind:
    'locator' | 'expect' | 'screenshot' | 'config' | 'keyboard' | 'viewport';
  locator: BrowserLocatorIR;
  method: string;
  args: unknown[];
  /**
   * Negation for expect matchers (equivalent to Playwright expect(...).not).
   * Only meaningful for kind === 'expect'.
   */
  isNot?: boolean;
  /** Optional assertion timeout override (ms). Falls back to the host-provided assertion timeout. */
  timeout?: number;
  /** Whether timeout was explicitly supplied to the element matcher. */
  timeoutIsExplicit?: boolean;
  /** Screenshot target; omitted for Locator screenshots. */
  screenshotTarget?: 'page';
};

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null;
};

export type SerializedFilePayload = {
  name: string;
  mimeType: string;
  base64: string;
};

export const isSerializedFilePayload = (
  value: unknown,
): value is SerializedFilePayload =>
  isRecord(value) &&
  typeof value.name === 'string' &&
  typeof value.mimeType === 'string' &&
  typeof value.base64 === 'string';

const readString = (
  value: Record<string, unknown>,
  key: string,
  label: string,
): string => {
  const result = value[key];
  if (typeof result !== 'string') {
    throw new Error(`Invalid browser RPC request: ${label} must be a string`);
  }
  return result;
};

const readUnknownArray = (
  value: Record<string, unknown>,
  key: string,
  label: string,
): unknown[] => {
  const result = value[key];
  if (!Array.isArray(result)) {
    throw new Error(`Invalid browser RPC request: ${label} must be an array`);
  }
  return result;
};

const parseBrowserLocatorIR = (
  value: unknown,
  label: string,
): BrowserLocatorIR => {
  if (!isRecord(value)) {
    throw new Error(`Invalid browser RPC request: ${label} must be an object`);
  }

  const steps = value.steps;
  if (!Array.isArray(steps)) {
    throw new Error(
      `Invalid browser RPC request: ${label}.steps must be an array`,
    );
  }

  return value as BrowserLocatorIR;
};

export const validateBrowserRpcRequest = (
  payload: unknown,
): BrowserRpcRequest => {
  if (!isRecord(payload)) {
    throw new Error('Invalid browser RPC request: payload must be an object');
  }

  const kind = readString(payload, 'kind', 'kind');
  if (
    kind !== 'locator' &&
    kind !== 'expect' &&
    kind !== 'screenshot' &&
    kind !== 'config' &&
    kind !== 'keyboard' &&
    kind !== 'viewport'
  ) {
    throw new Error(
      `Invalid browser RPC request: unsupported kind ${JSON.stringify(kind)}`,
    );
  }

  const request: BrowserRpcRequest = {
    id: readString(payload, 'id', 'id'),
    testPath: readString(payload, 'testPath', 'testPath'),
    projectName: readString(payload, 'projectName', 'projectName'),
    kind,
    locator: parseBrowserLocatorIR(payload.locator, 'locator'),
    method: readString(payload, 'method', 'method'),
    args: readUnknownArray(payload, 'args', 'args'),
  };

  const screenshotTarget = payload.screenshotTarget;
  if (screenshotTarget !== undefined) {
    if (screenshotTarget !== 'page') {
      throw new Error(
        'Invalid browser RPC request: screenshotTarget must be "page"',
      );
    }
    request.screenshotTarget = screenshotTarget;
  }

  const isNot = payload.isNot;
  if (isNot !== undefined) {
    if (typeof isNot !== 'boolean') {
      throw new Error('Invalid browser RPC request: isNot must be a boolean');
    }
    request.isNot = isNot;
  }

  const timeout = payload.timeout;
  if (timeout !== undefined) {
    if (typeof timeout !== 'number') {
      throw new Error('Invalid browser RPC request: timeout must be a number');
    }
    request.timeout = timeout;
  }

  const timeoutIsExplicit = payload.timeoutIsExplicit;
  if (timeoutIsExplicit !== undefined) {
    if (typeof timeoutIsExplicit !== 'boolean') {
      throw new Error(
        'Invalid browser RPC request: timeoutIsExplicit must be a boolean',
      );
    }
    request.timeoutIsExplicit = timeoutIsExplicit;
  }

  const instanceName = payload.instanceName;
  if (instanceName !== undefined) {
    if (typeof instanceName !== 'string') {
      throw new Error(
        'Invalid browser RPC request: instanceName must be a string',
      );
    }
    // The host resolves the requesting row by `(projectName, instanceName)`,
    // so a name no row carries never matches one.
    request.instanceName = instanceName;
  }

  return request;
};

/**
 * Single source of truth for snapshot RPC methods and their argument shapes.
 * The request union, the client sender, both host-side mappers, and every
 * exhaustiveness check derive from this map — adding or renaming a method here
 * forces a compile error at every site that has not been updated.
 */
export type SnapshotRpcMethodArgs = {
  resolveSnapshotPath: { testPath: string };
  readSnapshotFile: { filepath: string };
  readSnapshotBinaryFile: { filepath: string };
  saveSnapshotFile: { filepath: string; content: string };
  removeSnapshotFile: { filepath: string };
};

export type SnapshotRpcMethodResult = {
  resolveSnapshotPath: string;
  readSnapshotFile: string | null;
  readSnapshotBinaryFile: string | null;
  saveSnapshotFile: void;
  removeSnapshotFile: void;
};

export type SnapshotRpcMethod = keyof SnapshotRpcMethodArgs;

/**
 * Snapshot RPC request from runner iframe.
 * The container will forward these to the host via WebSocket RPC.
 */
export type SnapshotRpcRequest = {
  [M in SnapshotRpcMethod]: {
    id: string;
    method: M;
    args: SnapshotRpcMethodArgs[M];
  };
}[SnapshotRpcMethod];

/**
 * Client-side snapshot RPC call (request without the transport `id`).
 * Distributive over {@link SnapshotRpcMethod} so `method` and `args` stay paired
 * at the call site — a mismatched pair fails to compile.
 */
export type SnapshotRpcCall = {
  [M in SnapshotRpcMethod]: {
    method: M;
    args: SnapshotRpcMethodArgs[M];
  };
}[SnapshotRpcMethod];
