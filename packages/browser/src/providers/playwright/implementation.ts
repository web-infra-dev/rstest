import type { BrowserCommandProvider } from '@rstest/core';
import type { Page } from 'playwright';
import type {
  BrowserProviderImplementation,
  BrowserProviderRuntime,
} from '../index';
import { createPlaywrightCommandProvider } from './commandProvider';
import { dispatchPlaywrightBrowserRpc } from './dispatchBrowserRpc';
import { launchPlaywrightBrowser } from './runtime';
import { createPlaywrightV8CoverageCollector } from './v8Coverage';

export const playwrightProviderImplementation: BrowserProviderImplementation = {
  name: 'playwright',
  async launchRuntime({
    browserName,
    headless,
    providerOptions,
  }): Promise<BrowserProviderRuntime> {
    return launchPlaywrightBrowser({
      browserName,
      headless,
      providerOptions,
    });
  },
  createV8CoverageCollector({ browserName }) {
    return browserName === 'chromium'
      ? createPlaywrightV8CoverageCollector()
      : null;
  },
  async dispatchRpc({ containerPage, runnerPage, ...input }): Promise<unknown> {
    return dispatchPlaywrightBrowserRpc({
      ...input,
      containerPage: containerPage as Page | undefined,
      runnerPage: runnerPage as Page | undefined,
    });
  },
  async createCommandProvider({
    containerPage,
    runnerPage,
    ...input
  }): Promise<BrowserCommandProvider> {
    return createPlaywrightCommandProvider({
      ...input,
      containerPage: containerPage as Page | undefined,
      runnerPage: runnerPage as Page | undefined,
    });
  },
};
