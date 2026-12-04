import type { BrowserExpectConfig } from '@rstest/core';
import type { Locator, LocatorAriaRole } from './locator';

export type BrowserElementExpect = {
  not: BrowserElementExpect;
  toBeVisible: (options?: {
    timeout?: number;
    visible?: boolean;
  }) => Promise<void>;
  toBeHidden: (options?: { timeout?: number }) => Promise<void>;
  toBeEnabled: (options?: {
    timeout?: number;
    enabled?: boolean;
  }) => Promise<void>;
  toBeDisabled: (options?: { timeout?: number }) => Promise<void>;
  toBeChecked: (options?: {
    timeout?: number;
    checked?: boolean;
    indeterminate?: boolean;
  }) => Promise<void>;
  toBeUnchecked: (options?: { timeout?: number }) => Promise<void>;
  toBeAttached: (options?: {
    timeout?: number;
    attached?: boolean;
  }) => Promise<void>;
  toBeDetached: (options?: { timeout?: number }) => Promise<void>;
  toBeEditable: (options?: {
    timeout?: number;
    editable?: boolean;
  }) => Promise<void>;
  toBeFocused: (options?: { timeout?: number }) => Promise<void>;
  toBeEmpty: (options?: { timeout?: number }) => Promise<void>;
  toBeInViewport: (options?: {
    timeout?: number;
    ratio?: number;
  }) => Promise<void>;
  toHaveText: (
    text: string | RegExp | readonly (string | RegExp)[],
    options?: {
      timeout?: number;
      ignoreCase?: boolean;
      useInnerText?: boolean;
    },
  ) => Promise<void>;
  toHaveRole: (
    role: LocatorAriaRole | (string & {}),
    options?: { timeout?: number },
  ) => Promise<void>;
  toHaveAccessibleName: (
    name: string | RegExp,
    options?: { timeout?: number; ignoreCase?: boolean },
  ) => Promise<void>;
  toHaveAccessibleDescription: (
    description: string | RegExp,
    options?: { timeout?: number; ignoreCase?: boolean },
  ) => Promise<void>;
  toContainText: (
    text: string | RegExp | readonly (string | RegExp)[],
    options?: {
      timeout?: number;
      ignoreCase?: boolean;
      useInnerText?: boolean;
    },
  ) => Promise<void>;
  toHaveValue: (
    value: string | RegExp,
    options?: { timeout?: number },
  ) => Promise<void>;
  toHaveValues: (
    values: (string | RegExp)[],
    options?: { timeout?: number },
  ) => Promise<void>;
  toHaveId: (
    value: string | RegExp,
    options?: { timeout?: number },
  ) => Promise<void>;
  toHaveAttribute: {
    (name: string, options?: { timeout?: number }): Promise<void>;
    (
      name: string,
      value?: string | RegExp,
      options?: { timeout?: number; ignoreCase?: boolean },
    ): Promise<void>;
  };
  toHaveClass: (
    value: string | RegExp | readonly (string | RegExp)[],
    options?: { timeout?: number },
  ) => Promise<void>;
  toContainClass: (
    value: string | readonly string[],
    options?: { timeout?: number },
  ) => Promise<void>;
  toHaveCount: (count: number, options?: { timeout?: number }) => Promise<void>;
  toHaveCSS: (
    name: string,
    value: string | RegExp,
    options?: { timeout?: number },
  ) => Promise<void>;
  toHaveJSProperty: (
    name: string,
    value: unknown,
    options?: { timeout?: number },
  ) => Promise<void>;
};

type BrowserScreenshotConfig = NonNullable<
  BrowserExpectConfig['toMatchScreenshot']
>;

export type ToMatchScreenshotOptions = NonNullable<
  BrowserScreenshotConfig['comparatorOptions']
> &
  Omit<
    BrowserScreenshotConfig,
    'comparatorOptions' | 'screenshotDirectory' | 'resolveScreenshotPath'
  > & {
    /** Mask dynamic content with browser-mode Locators. */
    mask?: Locator[];
    /** Capture the full page instead of the viewport. Only supported by page assertions. */
    fullPage?: boolean;
  };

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
