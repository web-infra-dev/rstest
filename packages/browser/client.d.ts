// Re-exports the rolled-up client declarations and attaches the `@rstest/core`
// module augmentation (API Extractor strips `declare module` blocks during rollup).
import type {
  BrowserElementExpect,
  Locator,
  ToMatchScreenshotOptions,
} from './dist/client/index.js';

export * from './dist/client/index.js';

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
