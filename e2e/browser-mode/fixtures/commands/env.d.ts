import type { InferBrowserCommands } from '@rstest/browser';
import type { testCommands } from './commands';

declare module '@rstest/browser' {
  interface BrowserCommands extends InferBrowserCommands<typeof testCommands> {
    onlyAlpha(): Promise<string>;
    onlyBeta(): Promise<string>;
    missingCommand(): Promise<void>;
  }
}
