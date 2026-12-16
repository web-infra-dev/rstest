// Re-exports the rolled-up client declarations and attaches the `@rstest/core`
// module augmentation (API Extractor strips `declare module` blocks during rollup).
import type {
  BrowserElementExpect,
  Locator,
  ToMatchScreenshotOptions,
} from './dist/client/index.js';

export * from './dist/client/index.js';

/**
 * Augment this interface via `declare module '@rstest/browser'` to add type
 * definitions for custom commands configured in `browser.commands`.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface BrowserCommands {}

/**
 * Invoke custom host-side commands configured in `browser.commands`.
 */
export declare const commands: BrowserCommands;

declare module '@rstest/core' {
  interface Assertion {
    toMatchScreenshot(options?: ToMatchScreenshotOptions): Promise<void>;
    toMatchScreenshot(
      name?: string,
      options?: ToMatchScreenshotOptions,
    ): Promise<void>;
  }

  interface ExpectStatic {
    element: (locator: Locator | Element) => BrowserElementExpect;
  }
}
