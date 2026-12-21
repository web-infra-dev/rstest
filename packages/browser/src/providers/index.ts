import type { BrowserCommandProvider } from '@rstest/core';
import type { BrowserProvider } from '@rstest/core/internal/browser';
import type { BrowserRpcRequest } from '../rpcProtocol';
import { playwrightProviderImplementation } from './playwright';

/**
 * Browser provider contract hub.
 *
 * When adding a new built-in provider, implement `BrowserProviderImplementation`
 * and register it in `providerImplementations` below.
 *
 * Internal provider boundary. Playwright is the only supported provider today.
 * Keep provider-owned options opaque at the framework boundary and avoid
 * generalizing this contract for a hypothetical implementation. If another
 * provider is added, keep its config decoding and runtime behavior in its
 * implementation and promote only genuinely shared behavior into this layer.
 *
 * The provider-name union is owned by `@rstest/core` (see `BROWSER_PROVIDERS`)
 * because core's CLI `init` templates need it but cannot import this package
 * (peer-dependency direction). `providerImplementations` below is keyed by the
 * re-exported union, so a provider added in core without an implementation here
 * is a compile error.
 */
export type { BrowserProvider };

/** Minimal console shape needed by host logging bridge. */
export type BrowserConsoleMessage = {
  text: () => string;
};

/**
 * Minimal page API surface required by hostController.
 *
 * This is a structural type (shape interface), NOT a direct Playwright import.
 * It currently mirrors a subset of Playwright's Page API because that is the
 * only provider. When adding a second provider whose page primitive diverges
 * (e.g. WebDriver BiDi), consider pushing page-level orchestration (goto,
 * exposeFunction, addInitScript, event listeners) into provider-specific
 * implementations so hostController only calls high-level semantic methods.
 */
export type BrowserProviderPage = {
  goto: (url: string, options?: { waitUntil?: 'load' }) => Promise<unknown>;
  exposeFunction: (name: string, fn: (...args: any[]) => any) => Promise<void>;
  addInitScript: (script: string) => Promise<void>;
  on: {
    (
      event: 'console',
      listener: (message: BrowserConsoleMessage) => void,
    ): void;
    // Page died: renderer crash or unexpected close. Headless scheduling wires
    // these to fail the file immediately. Listeners take no payload.
    (event: 'crash' | 'close', listener: () => void): void;
  };
  close: () => Promise<void>;
  [Symbol.asyncDispose]: () => Promise<void>;
};

export type BrowserV8CoverageEntry = {
  url: string;
  scriptId: string;
  source?: string;
  functions: {
    functionName: string;
    isBlockCoverage: boolean;
    ranges: {
      startOffset: number;
      endOffset: number;
      count: number;
    }[];
  }[];
};

export type BrowserV8CoverageCollector = {
  start: (page: BrowserProviderPage) => Promise<void>;
  take: (page: BrowserProviderPage) => Promise<BrowserV8CoverageEntry[]>;
};

/** Minimal browser context API surface required by hostController. */
export type BrowserProviderContext = {
  newPage: () => Promise<BrowserProviderPage>;
  pages: () => BrowserProviderPage[];
  close: () => Promise<void>;
  [Symbol.asyncDispose]: () => Promise<void>;
};

/** Minimal browser API surface required by hostController. */
export type BrowserProviderBrowser = {
  close: () => Promise<void>;
  [Symbol.asyncDispose]: () => Promise<void>;
  newContext: (options: {
    viewport: { width: number; height: number } | null;
    providerOptions?: Record<string, unknown>;
  }) => Promise<BrowserProviderContext>;
};

/** Provider launch result consumed by hostController. */
export type BrowserProviderRuntime = {
  browser: BrowserProviderBrowser;
};

/** Input contract for browser launch. */
type LaunchBrowserInput = {
  browserName: 'chromium' | 'firefox' | 'webkit';
  headless: boolean | undefined;
  providerOptions: Record<string, unknown>;
};

/** Input contract for provider-side browser RPC dispatch. */
type DispatchBrowserRpcInput = {
  containerPage?: BrowserProviderPage;
  runnerPage?: BrowserProviderPage;
  request: BrowserRpcRequest;
  projectRoot?: string;
  matchesScreenshotReference?: (first: Buffer) => Promise<boolean>;
  isRequestCurrent?: () => boolean;
  timeoutFallbackMs: number;
};

/** Input contract for provider-side custom browser command context assembly. */
export type CreateCommandProviderInput = {
  containerPage?: BrowserProviderPage;
  runnerPage?: BrowserProviderPage;
  testPath: string;
  projectName: string;
  timeoutFallbackMs: number;
};

/**
 * Core provider implementation contract.
 *
 * Any new built-in provider must:
 * - launch browser runtime for test execution
 * - execute browser RPC requests (locator actions + assertions)
 * - assemble provider handles for custom host commands
 */
export type BrowserProviderImplementation = {
  name: BrowserProvider;
  launchRuntime: (input: LaunchBrowserInput) => Promise<BrowserProviderRuntime>;
  createV8CoverageCollector?: (input: {
    browserName: LaunchBrowserInput['browserName'];
  }) => BrowserV8CoverageCollector | null;
  dispatchRpc: (input: DispatchBrowserRpcInput) => Promise<unknown>;
  createCommandProvider: (
    input: CreateCommandProviderInput,
  ) => Promise<BrowserCommandProvider>;
};

const providerImplementations: Record<
  BrowserProvider,
  BrowserProviderImplementation
> = {
  playwright: playwrightProviderImplementation,
};

export function getBrowserProviderImplementation(
  provider: BrowserProvider,
): BrowserProviderImplementation {
  const implementation = providerImplementations[provider];
  if (!implementation) {
    throw new Error(`Unsupported browser provider: ${String(provider)}`);
  }
  return implementation;
}
