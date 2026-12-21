import type {
  BrowserProviderContext,
  BrowserProviderPage,
  BrowserProviderRuntime,
} from '../index';
import {
  ELEMENT_LOCATOR_REGISTRY_KEY,
  ELEMENT_LOCATOR_SELECTOR_ENGINE,
} from '../../elementLocator';
import { createElementLocatorEngine } from './elementLocatorEngine';

let elementLocatorRegistration: Promise<void> | undefined;

type PlaywrightPageLike = Omit<BrowserProviderPage, typeof Symbol.asyncDispose>;
type PlaywrightContextLike = Omit<
  BrowserProviderContext,
  'newPage' | 'pages' | typeof Symbol.asyncDispose
> & {
  newPage: () => Promise<PlaywrightPageLike>;
  pages: () => PlaywrightPageLike[];
};

type AsyncDisposableResource<T> = T & {
  [Symbol.asyncDispose]: () => Promise<void>;
};

type PlaywrightBrowserLike = Omit<
  BrowserProviderRuntime['browser'],
  typeof Symbol.asyncDispose
>;

const patchedContexts = new WeakSet<PlaywrightContextLike>();

const withAsyncDispose = <T extends { close: () => Promise<void> }>(
  resource: T,
): AsyncDisposableResource<T> => {
  if (typeof Symbol.asyncDispose === 'symbol') {
    const existing = Object.getOwnPropertyDescriptor(
      resource,
      Symbol.asyncDispose,
    );
    if (!existing) {
      Object.defineProperty(resource, Symbol.asyncDispose, {
        configurable: true,
        value: () => resource.close(),
      });
    }
  }

  return resource as AsyncDisposableResource<T>;
};

const wrapPage = (page: PlaywrightPageLike): BrowserProviderPage =>
  withAsyncDispose(page) as BrowserProviderPage;

const wrapContext = (
  context: PlaywrightContextLike,
): BrowserProviderContext => {
  if (patchedContexts.has(context)) {
    return withAsyncDispose(context) as BrowserProviderContext;
  }

  patchedContexts.add(context);
  const originalNewPage = context.newPage.bind(context);
  context.newPage = async () => wrapPage(await originalNewPage());

  const originalPages = context.pages.bind(context);
  context.pages = () => originalPages().map(wrapPage);

  return withAsyncDispose(context) as BrowserProviderContext;
};

export async function launchPlaywrightBrowser({
  browserName,
  headless,
  providerOptions,
}: {
  browserName: 'chromium' | 'firefox' | 'webkit';
  headless: boolean | undefined;
  providerOptions: Record<string, unknown>;
}): Promise<BrowserProviderRuntime> {
  const playwright = await import('playwright');
  elementLocatorRegistration ??= playwright.selectors.register(
    ELEMENT_LOCATOR_SELECTOR_ENGINE,
    {
      content: `(${createElementLocatorEngine.toString()})(${JSON.stringify(ELEMENT_LOCATOR_REGISTRY_KEY)})`,
    },
    { contentScript: false },
  );
  await elementLocatorRegistration;
  const browserType = playwright[browserName];
  const launchOptions = providerOptions.launch as
    Record<string, unknown> | undefined;
  const launchArgs = Array.isArray(launchOptions?.args)
    ? launchOptions.args
    : browserName === 'chromium'
      ? [
          '--disable-popup-blocking',
          '--no-first-run',
          '--no-default-browser-check',
        ]
      : undefined;

  const browser = await browserType.launch({
    ...launchOptions,
    // The host (Rstest CLI or embedder) owns signal handling, not Playwright.
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    headless,
    args: launchArgs,
  });

  const wrappedBrowser = withAsyncDispose({
    close: async () => browser.close(),
    newContext: async ({
      providerOptions: contextProviderOptions,
      viewport,
    }) => {
      const contextOptions = contextProviderOptions?.context as
        Record<string, unknown> | undefined;
      const context = await browser.newContext({
        ...contextOptions,
        viewport,
      });

      return wrapContext(context as unknown as PlaywrightContextLike);
    },
  } satisfies PlaywrightBrowserLike) as BrowserProviderRuntime['browser'];

  return {
    browser: wrappedBrowser,
  };
}
