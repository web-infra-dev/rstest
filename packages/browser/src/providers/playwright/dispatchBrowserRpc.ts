/**
 * Contains adapted logic from Playwright matchers:
 * https://github.com/microsoft/playwright/blob/main/packages/playwright/src/matchers/matchers.ts
 * Copyright (c) Microsoft Corporation, Apache-2.0.
 */
import { setTimeout as delay } from 'node:timers/promises';
import type { FrameLocator, Locator, Page } from 'playwright';
import { PNG } from 'pngjs';
import type { ToMatchScreenshotOptions } from '../../client/augmentExpect';
import { assertPathWithinRoot } from '../../hostSecurity';
import { RSTEST_VIEWPORT_EVENT } from '../../protocol';
import { parseViewportSize, type ViewportSize } from '../../viewport';
import {
  supportedScreenshotMatchers,
  supportedExpectElementMatchers,
  supportedLocatorActions,
} from '../../browserRpcRegistry';
import type {
  BrowserLocatorIR,
  BrowserLocatorText,
  BrowserRpcRequest,
} from '../../rpcProtocol';
import {
  resolveScreenshotComparisonOptions,
  compareScreenshotPixels,
} from '../../screenshotSnapshots';
import { createSerialTaskQueue } from '../../serialTaskQueue';
import { compilePlaywrightLocator } from './compileLocator';
import { formatExpectError, serializeExpectedText } from './expectUtils';

const MIN_SCREENSHOT_STABILITY_TIMEOUT = 100;
const SUPPORTED_SCREENSHOT_OPTIONS: ReadonlySet<string> = new Set(
  Object.keys({
    threshold: true,
    maxDiffPixels: true,
    maxDiffPixelRatio: true,
    stabilityTimeout: true,
    mask: true,
    maskColor: true,
    fullPage: true,
    style: true,
    caret: true,
    scale: true,
    omitBackground: true,
  } satisfies Record<keyof ToMatchScreenshotOptions, true>),
);
const keyboardQueues = new WeakMap<
  Page,
  ReturnType<typeof createSerialTaskQueue>
>();
const viewportQueues = new WeakMap<
  Page,
  ReturnType<typeof createSerialTaskQueue>
>();
const initialViewportByPage = new WeakMap<Page, ViewportSize>();

// ---------------------------------------------------------------------------
// Iframe lookup
// ---------------------------------------------------------------------------

const escapeCssAttrValue = (value: string): string => {
  return value
    .replace(/[\\']/g, '\\$&')
    .split('')
    .map((character) => {
      const code = character.charCodeAt(0);
      if (code === 0) {
        return '\uFFFD';
      }
      return code <= 0x1f || code === 0x7f
        ? `\\${code.toString(16)} `
        : character;
    })
    .join('');
};

const getRunnerFrame = async (
  containerPage: Page,
  testPath: string,
  projectName: string,
  timeoutMs: number,
): Promise<{ frame: FrameLocator; iframe: Locator }> => {
  const selector =
    `iframe[data-test-file='${escapeCssAttrValue(testPath)}']` +
    `[data-test-project='${escapeCssAttrValue(projectName)}']`;
  const iframe = containerPage.locator(selector);

  const count = await iframe.count();
  if (count === 0) {
    const known = await containerPage
      .locator('iframe[data-test-file]')
      .evaluateAll((nodes) =>
        nodes.map((n) => {
          const iframe = n as HTMLIFrameElement;
          return {
            testPath: iframe.dataset.testFile,
            projectName: iframe.dataset.testProject,
          };
        }),
      );
    throw new Error(
      `Runner iframe not found for testPath ${JSON.stringify(testPath)} and project ${JSON.stringify(projectName)}. ` +
        `Known iframes: ${JSON.stringify(known)}. ` +
        `Timeout: ${timeoutMs}ms`,
    );
  }

  return { frame: containerPage.frameLocator(selector), iframe };
};

// ---------------------------------------------------------------------------
// Table-driven expect matcher dispatch
// ---------------------------------------------------------------------------

type PlaywrightExpectResult = {
  matches: boolean;
  errorMessage?: string;
  log?: string[];
};

/**
 * Playwright re-checks a pending assertion at growing intervals of up to
 * 500ms, so a condition that becomes true between two checks is noticed up to
 * 500ms late. The full-timeout call stays the authority for the deadline and
 * the failure report; short probes only end the wait early once the condition
 * holds, and abort the full call (Playwright >= 1.62 honours the signal).
 */
const EXPECT_PROBE_INTERVAL_MS = 50;

const expectWithProbes = async (
  locator: Locator,
  expectMethod: string,
  options: { isNot: boolean; timeout: number } & Record<string, unknown>,
): Promise<PlaywrightExpectResult> => {
  const expectOnce = (
    overrides: Record<string, unknown>,
  ): Promise<PlaywrightExpectResult> =>
    (locator as any)._expect(expectMethod, { ...options, ...overrides });

  // An explicit `timeout: 0` means "no deadline" to Playwright, so it is probed too.
  if (options.timeout !== 0 && options.timeout <= EXPECT_PROBE_INTERVAL_MS) {
    return expectOnce({});
  }

  const fullCall = new AbortController();
  const probing = new AbortController();
  const probe = async (): Promise<PlaywrightExpectResult> => {
    while (true) {
      await delay(EXPECT_PROBE_INTERVAL_MS, undefined, {
        signal: probing.signal,
      });
      // `timeout: 0` would wait forever; 1ms makes the probe a single check.
      // Probe errors are left for the full call to report.
      const result = await expectOnce({ timeout: 1 }).catch(() => undefined);
      if (result?.matches === !options.isNot) {
        fullCall.abort();
        return result;
      }
    }
  };

  try {
    return await Promise.race([
      expectOnce({ signal: fullCall.signal }),
      probe(),
    ]);
  } finally {
    probing.abort();
  }
};

/**
 * Calls Playwright's internal `_expect()` and throws on mismatch.
 *
 * NOTE: `_expect()` is a Playwright semi-internal API used by its own test
 * runner to implement all web-first assertions. It is not part of the public
 * docs but is stable across minor versions. All Playwright-specific coupling
 * is intentionally confined to this provider module.
 * See: https://github.com/nicolo-ribaudo/playwright/blob/HEAD/packages/playwright-core/src/client/locator.ts
 */
const formatExpectedTextValue = (expected: BrowserLocatorText): string =>
  expected.type === 'string'
    ? JSON.stringify(expected.value)
    : `/${expected.source}/${expected.flags ?? ''}`;

const callExpect = async (
  locator: Locator,
  expectMethod: string,
  options: { isNot: boolean; timeout: number } & Record<string, unknown>,
  description: string,
  expectedText?: BrowserLocatorText | BrowserLocatorText[],
): Promise<null> => {
  const result = await expectWithProbes(locator, expectMethod, options);
  if (result.matches !== !options.isNot) {
    const details = formatExpectError(result);
    if (!expectedText) throw new Error(details || description);
    const value = Array.isArray(expectedText)
      ? `[${expectedText.map(formatExpectedTextValue).join(', ')}]`
      : formatExpectedTextValue(expectedText);
    const assertion = `${options.isNot ? 'not.' : ''}${description}(${value})`;
    throw new Error([assertion, details].filter(Boolean).join('\n'));
  }
  return null;
};

const normalizePlaywrightTimeout = (
  timeout: number,
  isExplicit: boolean,
): number => (isExplicit ? timeout : Math.max(timeout, 1));

const assertSerializedText = (
  value: unknown,
  matcherName: string,
): BrowserLocatorText => {
  const t = value as any;
  if (!t || (t.type !== 'string' && t.type !== 'regexp')) {
    throw new Error(`${matcherName} expects a serialized text matcher`);
  }
  return t as BrowserLocatorText;
};

const readMatcherOptionsObject = (
  value: unknown,
  matcherName: string,
): Record<string, unknown> | undefined => {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${matcherName} options must be an object`);
  }
  return value as Record<string, unknown>;
};

const readOptionalBooleanOption = (
  options: Record<string, unknown> | undefined,
  key: string,
  matcherName: string,
): boolean | undefined => {
  const value = options?.[key];
  if (value !== undefined && typeof value !== 'boolean') {
    throw new TypeError(
      `${matcherName} expects ${key} to be a boolean, got ${typeof value}`,
    );
  }
  return value;
};

const assertStringArg = (
  value: unknown,
  matcherName: string,
  label: string,
): string => {
  if (typeof value !== 'string' || !value) {
    throw new Error(`${matcherName} expects ${label}`);
  }
  return value;
};

const captureStableScreenshot = async (
  target: Locator | Page,
  options: Record<string, unknown>,
  comparison: ReturnType<typeof resolveScreenshotComparisonOptions>,
  requestDeadline: number | undefined,
  beforeCapture?: () => Promise<void>,
  matchesReference?: (first: Buffer) => Promise<boolean>,
): Promise<Buffer | null> => {
  const { stabilityTimeout = 5_000, ...playwrightOptions } = options;
  if (
    typeof stabilityTimeout !== 'number' ||
    !Number.isFinite(stabilityTimeout) ||
    stabilityTimeout < 0 ||
    (stabilityTimeout > 0 &&
      stabilityTimeout < MIN_SCREENSHOT_STABILITY_TIMEOUT)
  ) {
    throw new Error(
      `toMatchScreenshot stabilityTimeout must be 0 or at least ${MIN_SCREENSHOT_STABILITY_TIMEOUT}ms.`,
    );
  }
  const screenshotOptions = { animations: 'disabled', ...playwrightOptions };
  const capture = async (deadline = requestDeadline) => {
    await beforeCapture?.();
    const timeout = deadline ? deadline - Date.now() : undefined;
    if (timeout !== undefined && timeout <= 0) {
      throw new Error('Screenshot capture exceeded the active test timeout.');
    }
    return target.screenshot({
      ...screenshotOptions,
      ...(timeout === undefined ? {} : { timeout }),
    } as any);
  };
  const first = await capture();
  if (stabilityTimeout === 0) return first;

  if (await matchesReference?.(first)) return null;

  const stabilityDeadline = Date.now() + stabilityTimeout;
  let previousBuffer = first;
  let previousImage: PNG | undefined;
  while (
    Date.now() < stabilityDeadline &&
    (!requestDeadline || Date.now() < requestDeadline)
  ) {
    const requestDelay = requestDeadline
      ? requestDeadline - Date.now()
      : Number.POSITIVE_INFINITY;
    const delay = Math.min(50, stabilityDeadline - Date.now(), requestDelay);
    await new Promise((resolve) => setTimeout(resolve, delay));
    if (requestDeadline && Date.now() >= requestDeadline) {
      throw new Error('Screenshot capture exceeded the active test timeout.');
    }
    if (Date.now() >= stabilityDeadline) {
      throw new Error(
        `Screenshot did not become stable within ${stabilityTimeout}ms. Increase stabilityTimeout or mask dynamic content.`,
      );
    }
    const captureDeadline = requestDeadline
      ? Math.min(requestDeadline, stabilityDeadline)
      : stabilityDeadline;
    const current = await capture(captureDeadline);
    if (Date.now() >= stabilityDeadline) {
      throw new Error(
        `Screenshot did not become stable within ${stabilityTimeout}ms. Increase stabilityTimeout or mask dynamic content.`,
      );
    }
    if (current.equals(previousBuffer)) return current;
    previousImage ??= PNG.sync.read(previousBuffer);
    const decoded = PNG.sync.read(current);
    if (
      previousImage.width === decoded.width &&
      previousImage.height === decoded.height
    ) {
      const { differentPixels, maxDiffPixels } = compareScreenshotPixels(
        previousImage,
        decoded,
        comparison,
      );
      if (differentPixels <= maxDiffPixels) return current;
    }
    previousBuffer = current;
    previousImage = decoded;
  }

  throw new Error(
    `Screenshot did not become stable within ${stabilityTimeout}ms. Increase stabilityTimeout or mask dynamic content.`,
  );
};

const readScreenshotOptions = async (
  root: FrameLocator | Page,
  value: unknown = {},
): Promise<{
  capture: Record<string, unknown>;
  comparison: ReturnType<typeof resolveScreenshotComparisonOptions>;
}> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('toMatchScreenshot options must be an object.');
  }
  const options = { ...(value as Record<string, unknown>) };
  const unsupportedOption = Object.keys(options).find(
    (key) => !SUPPORTED_SCREENSHOT_OPTIONS.has(key),
  );
  if (unsupportedOption) {
    throw new Error(
      `Unsupported toMatchScreenshot option: ${unsupportedOption}`,
    );
  }

  const mask = options.mask;
  delete options.mask;
  if (mask !== undefined) {
    if (!Array.isArray(mask)) {
      throw new Error('toMatchScreenshot mask must be an array of Locators.');
    }
    options.mask = mask.map((item) => {
      if (!item || typeof item !== 'object') {
        throw new Error('toMatchScreenshot mask must contain Locators.');
      }
      return compilePlaywrightLocator(root, item as BrowserLocatorIR);
    });
  }

  return {
    comparison: resolveScreenshotComparisonOptions(options),
    capture: {
      ...(options.stabilityTimeout === undefined
        ? {}
        : { stabilityTimeout: options.stabilityTimeout }),
      ...(options.mask === undefined ? {} : { mask: options.mask }),
      ...(options.maskColor === undefined
        ? {}
        : { maskColor: options.maskColor }),
      ...(options.fullPage === undefined ? {} : { fullPage: options.fullPage }),
      ...(options.style === undefined ? {} : { style: options.style }),
      ...(options.caret === undefined ? {} : { caret: options.caret }),
      ...(options.scale === undefined ? {} : { scale: options.scale }),
      ...(options.omitBackground === undefined
        ? {}
        : { omitBackground: options.omitBackground }),
    },
  };
};

/** Boolean state matchers, optionally supporting an inversion flag (e.g. `{ visible: false }`). */
const booleanStateMatchers: Record<
  string,
  string | { optionKey: string; trueMethod: string; falseMethod: string }
> = {
  toBeVisible: {
    optionKey: 'visible',
    trueMethod: 'to.be.visible',
    falseMethod: 'to.be.hidden',
  },
  toBeHidden: 'to.be.hidden',
  toBeEnabled: {
    optionKey: 'enabled',
    trueMethod: 'to.be.enabled',
    falseMethod: 'to.be.disabled',
  },
  toBeDisabled: 'to.be.disabled',
  toBeAttached: {
    optionKey: 'attached',
    trueMethod: 'to.be.attached',
    falseMethod: 'to.be.detached',
  },
  toBeDetached: 'to.be.detached',
  toBeEditable: {
    optionKey: 'editable',
    trueMethod: 'to.be.editable',
    falseMethod: 'to.be.readonly',
  },
  toBeFocused: 'to.be.focused',
  toBeEmpty: 'to.be.empty',
};

/** Text matchers that take a serialized text arg (or array when `arrayExpectMethod` is set). */
const textMatchers: Record<
  string,
  {
    expectMethod: string;
    arrayExpectMethod?: string;
    textOptions?: { matchSubstring?: boolean; normalizeWhiteSpace?: boolean };
    supportsIgnoreCase?: boolean;
    supportsUseInnerText?: boolean;
  }
> = {
  toHaveId: { expectMethod: 'to.have.id' },
  toHaveRole: { expectMethod: 'to.have.role' },
  toHaveAccessibleName: {
    expectMethod: 'to.have.accessible.name',
    textOptions: { normalizeWhiteSpace: true },
    supportsIgnoreCase: true,
  },
  toHaveAccessibleDescription: {
    expectMethod: 'to.have.accessible.description',
    textOptions: { normalizeWhiteSpace: true },
    supportsIgnoreCase: true,
  },
  toHaveText: {
    expectMethod: 'to.have.text',
    arrayExpectMethod: 'to.have.text.array',
    textOptions: { normalizeWhiteSpace: true },
    supportsIgnoreCase: true,
    supportsUseInnerText: true,
  },
  toContainText: {
    expectMethod: 'to.have.text',
    arrayExpectMethod: 'to.contain.text.array',
    textOptions: { matchSubstring: true, normalizeWhiteSpace: true },
    supportsIgnoreCase: true,
    supportsUseInnerText: true,
  },
  toHaveValue: { expectMethod: 'to.have.value' },
  toHaveClass: {
    expectMethod: 'to.have.class',
    arrayExpectMethod: 'to.have.class.array',
  },
};

/**
 * Dispatches an expect matcher call on the given Playwright locator.
 * Returns `null` on success, throws on mismatch or invalid args.
 */
const dispatchExpectMatcher = (
  locator: Locator,
  request: BrowserRpcRequest,
  isNot: boolean,
  timeout: number,
): Promise<null> => {
  const { method, args } = request;

  // --- Boolean state matchers ---
  const stateDef = booleanStateMatchers[method];
  if (stateDef) {
    let expectMethod: string;
    if (typeof stateDef === 'string') {
      expectMethod = stateDef;
    } else {
      const matcherOptions = readMatcherOptionsObject(args[0], method);
      const expectedState = readOptionalBooleanOption(
        matcherOptions,
        stateDef.optionKey,
        method,
      );
      expectMethod =
        expectedState === false ? stateDef.falseMethod : stateDef.trueMethod;
    }
    return callExpect(
      locator,
      expectMethod,
      { isNot, timeout },
      `Expected element ${method
        .replace('toBe', 'to be ')
        .replace(/([A-Z])/g, ' $1')
        .trim()
        .toLowerCase()}`,
    );
  }

  // --- Text matchers (single or array serialized text arg) ---
  const textDef = textMatchers[method];
  if (textDef) {
    const matcherOptions =
      textDef.supportsIgnoreCase || textDef.supportsUseInnerText
        ? readMatcherOptionsObject(args[1], method)
        : undefined;
    const ignoreCase = textDef.supportsIgnoreCase
      ? readOptionalBooleanOption(matcherOptions, 'ignoreCase', method)
      : undefined;
    const useInnerText = textDef.supportsUseInnerText
      ? readOptionalBooleanOption(matcherOptions, 'useInnerText', method)
      : undefined;
    const serializeOptions =
      ignoreCase === undefined
        ? textDef.textOptions
        : { ...textDef.textOptions, ignoreCase };

    if (textDef.arrayExpectMethod && Array.isArray(args[0])) {
      const expectedItems = args[0].map((item) =>
        assertSerializedText(item, method),
      );
      const expectedText = expectedItems.flatMap((item) =>
        serializeExpectedText(item, serializeOptions),
      );
      return callExpect(
        locator,
        textDef.arrayExpectMethod,
        {
          isNot,
          timeout,
          expectedText,
          ...(useInnerText === undefined ? {} : { useInnerText }),
        },
        method,
        expectedItems,
      );
    }

    const expected = assertSerializedText(args[0], method);
    if (method === 'toHaveRole' && expected.type !== 'string') {
      throw new TypeError('toHaveRole expects a string role');
    }
    return callExpect(
      locator,
      textDef.expectMethod,
      {
        isNot,
        timeout,
        expectedText: serializeExpectedText(expected, serializeOptions),
        ...(useInnerText === undefined ? {} : { useInnerText }),
      },
      method,
      expected,
    );
  }

  // --- Matchers with custom arg handling ---
  switch (method) {
    case 'toContainClass': {
      const raw = args[0];
      const isArray = Array.isArray(raw);
      const values = isArray ? raw : [raw];
      if (values.some((value) => typeof value !== 'string')) {
        throw new TypeError(
          'toContainClass expects a string or an array of strings',
        );
      }
      const classNames = values as string[];
      return callExpect(
        locator,
        isArray ? 'to.contain.class.array' : 'to.contain.class',
        {
          isNot,
          timeout,
          expectedText: classNames.map((value) => ({ string: value })),
        },
        method,
        isArray
          ? classNames.map((value) => ({ type: 'string' as const, value }))
          : { type: 'string', value: classNames[0]! },
      );
    }
    case 'toHaveValues': {
      const values = args[0];
      if (!Array.isArray(values)) {
        throw new TypeError('toHaveValues expects an array of text matchers');
      }
      const expectedText = values.flatMap((value) =>
        serializeExpectedText(assertSerializedText(value, method)),
      );
      return callExpect(
        locator,
        'to.have.values',
        { isNot, timeout, expectedText },
        'Expected element toHaveValues',
      );
    }
    case 'toBeInViewport': {
      const ratio = args[0];
      if (ratio !== undefined && typeof ratio !== 'number') {
        throw new Error(
          `toBeInViewport expects ratio to be a number, got ${typeof ratio}`,
        );
      }
      return callExpect(
        locator,
        'to.be.in.viewport',
        { isNot, timeout, expectedNumber: ratio },
        'Expected element to be in viewport',
      );
    }
    case 'toBeChecked': {
      const matcherOptions = readMatcherOptionsObject(args[0], 'toBeChecked');
      const checked = readOptionalBooleanOption(
        matcherOptions,
        'checked',
        'toBeChecked',
      );
      const indeterminate = readOptionalBooleanOption(
        matcherOptions,
        'indeterminate',
        'toBeChecked',
      );
      const expectedValue: { checked?: boolean; indeterminate?: boolean } = {};
      if (indeterminate !== undefined) {
        expectedValue.indeterminate = indeterminate;
        if (checked !== undefined) {
          expectedValue.checked = checked;
        }
      } else {
        expectedValue.checked = checked ?? true;
      }
      return callExpect(
        locator,
        'to.be.checked',
        { isNot, timeout, expectedValue },
        'Expected element to be checked',
      );
    }
    case 'toBeUnchecked':
      return callExpect(
        locator,
        'to.be.checked',
        { isNot, timeout, expectedValue: { checked: false } },
        'Expected element to be unchecked',
      );
    case 'toHaveCount': {
      const expected = args[0];
      if (typeof expected !== 'number') {
        throw new Error(`toHaveCount expects a number, got ${typeof expected}`);
      }
      return callExpect(
        locator,
        'to.have.count',
        { isNot, timeout, expectedNumber: expected },
        `Expected count ${expected}`,
      );
    }
    case 'toHaveAttribute': {
      const name = assertStringArg(
        args[0],
        'toHaveAttribute',
        'an attribute name',
      );
      if (args.length < 2) {
        return callExpect(
          locator,
          'to.have.attribute',
          { isNot, timeout, expressionArg: name },
          `Expected attribute ${name} to be present`,
        );
      }
      const expected = assertSerializedText(args[1], 'toHaveAttribute');
      const matcherOptions = readMatcherOptionsObject(
        args[2],
        'toHaveAttribute',
      );
      const ignoreCase = readOptionalBooleanOption(
        matcherOptions,
        'ignoreCase',
        'toHaveAttribute',
      );
      return callExpect(
        locator,
        'to.have.attribute.value',
        {
          isNot,
          timeout,
          expressionArg: name,
          expectedText: serializeExpectedText(
            expected,
            ignoreCase === undefined ? undefined : { ignoreCase },
          ),
        },
        `Expected attribute ${name} to match`,
      );
    }
    case 'toHaveCSS': {
      const name = assertStringArg(args[0], 'toHaveCSS', 'a CSS property name');
      const expected = assertSerializedText(args[1], 'toHaveCSS');
      return callExpect(
        locator,
        'to.have.css',
        {
          isNot,
          timeout,
          expressionArg: name,
          expectedText: serializeExpectedText(expected),
        },
        `Expected CSS ${name} to match`,
      );
    }
    case 'toHaveJSProperty': {
      const name = assertStringArg(
        args[0],
        'toHaveJSProperty',
        'a property name',
      );
      const expectedValue = args[1];
      try {
        JSON.stringify(expectedValue);
      } catch {
        throw new Error(
          'toHaveJSProperty expects a JSON-serializable expected value',
        );
      }
      return callExpect(
        locator,
        'to.have.property',
        { isNot, timeout, expressionArg: name, expectedValue },
        `Expected JS property ${name} to match`,
      );
    }
  }

  throw new Error(`Unhandled expect matcher: ${method}`);
};

// ---------------------------------------------------------------------------
// Config dispatch
// ---------------------------------------------------------------------------

const dispatchConfigMethod = async (
  request: BrowserRpcRequest,
): Promise<null> => {
  switch (request.method) {
    case 'setTestIdAttribute': {
      const attr = request.args[0];
      if (typeof attr !== 'string' || !attr) {
        throw new Error(
          'setTestIdAttribute expects a non-empty string argument',
        );
      }
      const playwright = await import('playwright');
      playwright.selectors.setTestIdAttribute(attr);
      return null;
    }
    default:
      throw new Error(`Unknown config method: ${request.method}`);
  }
};

// ---------------------------------------------------------------------------
// Public entry
// ---------------------------------------------------------------------------

export async function dispatchPlaywrightBrowserRpc({
  containerPage,
  runnerPage,
  request,
  projectRoot,
  matchesScreenshotReference,
  isRequestCurrent,
  timeoutFallbackMs,
}: {
  containerPage?: Page;
  runnerPage?: Page;
  request: BrowserRpcRequest;
  projectRoot?: string;
  matchesScreenshotReference?: (first: Buffer) => Promise<boolean>;
  isRequestCurrent?: () => boolean;
  timeoutFallbackMs: number;
}): Promise<unknown> {
  // Config operations don't need a locator or runner frame.
  if (request.kind === 'config') {
    return dispatchConfigMethod(request);
  }

  const testPath = request.testPath;
  if (!testPath) {
    throw new Error('Browser RPC request is missing testPath');
  }

  const timeout =
    typeof request.timeout === 'number' ? request.timeout : timeoutFallbackMs;
  const requestDeadline = timeout > 0 ? Date.now() + timeout : undefined;

  const targetPage = runnerPage ?? containerPage;
  if (!targetPage) {
    throw new Error('Browser container page is not initialized');
  }

  if (request.kind === 'viewport') {
    if (request.method !== 'set' && request.method !== 'reset') {
      throw new Error(`Viewport method not supported: ${request.method}`);
    }
    const size =
      request.method === 'set'
        ? parseViewportSize(request.args[0], request.args[1])
        : undefined;
    let queue = viewportQueues.get(targetPage);
    if (!queue) {
      queue = createSerialTaskQueue();
      viewportQueues.set(targetPage, queue);
    }
    return queue.enqueue(async () => {
      if (isRequestCurrent && !isRequestCurrent()) {
        throw new Error('Viewport request belongs to an inactive browser run.');
      }
      if (runnerPage) {
        if (request.method === 'reset') {
          const original = initialViewportByPage.get(runnerPage);
          if (original) {
            await runnerPage.setViewportSize(original);
            initialViewportByPage.delete(runnerPage);
          }
        } else if (size) {
          if (!initialViewportByPage.has(runnerPage)) {
            const original =
              runnerPage.viewportSize() ??
              (await runnerPage.evaluate(() => ({
                width: window.innerWidth,
                height: window.innerHeight,
              })));
            initialViewportByPage.set(runnerPage, original);
          }
          await runnerPage.setViewportSize(size);
        }
        return;
      }
      const { iframe } = await getRunnerFrame(
        targetPage,
        testPath,
        request.projectName,
        timeout,
      );
      if (isRequestCurrent && !isRequestCurrent()) {
        throw new Error('Viewport request belongs to an inactive browser run.');
      }
      const applied = await iframe.evaluate(
        (element, { eventName, change }) => {
          window.dispatchEvent(new CustomEvent(eventName, { detail: change }));
          // Reading layout after the synchronous UI commit applies media queries before acknowledging.
          // getRunnerFrame selects an iframe; Locator.evaluate types it as Element.
          const runner = element as HTMLIFrameElement;
          const view = runner.contentWindow;
          return { width: view?.innerWidth, height: view?.innerHeight };
        },
        {
          eventName: RSTEST_VIEWPORT_EVENT,
          change: {
            testPath,
            viewport: size,
          },
        },
      );
      if (
        size &&
        (applied.width !== size.width || applied.height !== size.height)
      ) {
        throw new Error(
          `Failed to apply viewport ${size.width}x${size.height} to the runner iframe.`,
        );
      }
    });
  }

  if (request.kind === 'keyboard') {
    if (request.method !== 'press') {
      throw new Error(`Keyboard method not supported: ${request.method}`);
    }
    const key = assertStringArg(request.args[0], 'keyboard.press', 'a key');
    let queue = keyboardQueues.get(targetPage);
    if (!queue) {
      queue = createSerialTaskQueue();
      keyboardQueues.set(targetPage, queue);
    }
    return queue.enqueue(async () => {
      if (isRequestCurrent && !isRequestCurrent()) {
        return;
      }
      if (!runnerPage) {
        const { iframe } = await getRunnerFrame(
          targetPage,
          testPath,
          request.projectName,
          timeout > 0 ? timeout : 0,
        );
        await iframe.evaluate((element) => {
          // Focusing an already active iframe would reset native Tab navigation.
          if (
            element instanceof HTMLIFrameElement &&
            document.activeElement !== element
          ) {
            element.focus({ preventScroll: true });
          }
        });
        // Frame lookup and focus yield to watch invalidation before input starts.
        if (isRequestCurrent && !isRequestCurrent()) {
          return;
        }
      }
      await targetPage.keyboard.press(
        key,
        // RPC arguments cross the untyped transport boundary.
        request.args[1] as Parameters<Page['keyboard']['press']>[1],
      );
    });
  }

  let locatorRoot: FrameLocator | Page;
  let headedRunner: Awaited<ReturnType<typeof getRunnerFrame>> | undefined;
  if (runnerPage) {
    locatorRoot = runnerPage;
  } else {
    headedRunner = await getRunnerFrame(
      targetPage,
      testPath,
      request.projectName,
      timeout > 0 ? timeout : 0,
    );
    locatorRoot = headedRunner.frame;
  }

  const locator = compilePlaywrightLocator(
    locatorRoot,
    request.locator as BrowserLocatorIR,
  );

  if (request.kind === 'screenshot') {
    if (
      request.method !== 'captureFailure' &&
      !supportedScreenshotMatchers.has(request.method)
    ) {
      throw new Error(`Screenshot matcher not supported: ${request.method}`);
    }
    const isFailureCapture = request.method === 'captureFailure';
    const { capture: options, comparison } = await readScreenshotOptions(
      locatorRoot,
      isFailureCapture ? undefined : request.args[1],
    );
    let screenshotTarget: Locator | Page = locator;
    let restoreScreenshotState: (() => Promise<void>) | undefined;
    let beforeScreenshotCapture: (() => Promise<void>) | undefined;
    if (request.screenshotTarget === 'page') {
      if (runnerPage) {
        screenshotTarget = runnerPage;
      } else if (headedRunner) {
        const root = headedRunner.frame.locator(':root');
        if (options.fullPage === true) {
          const originalSize = await root.evaluate((element) => {
            const htmlElement = element as HTMLElement;
            return {
              width: htmlElement.style.width,
              height: htmlElement.style.height,
            };
          });
          beforeScreenshotCapture = async () => {
            await root.evaluate((element, size) => {
              const htmlElement = element as HTMLElement;
              htmlElement.style.width = size.width;
              htmlElement.style.height = size.height;
            }, originalSize);
            const styleTag =
              typeof options.style === 'string'
                ? await headedRunner.frame
                    .locator('head')
                    .evaluateHandle((head, content) => {
                      const style = document.createElement('style');
                      style.textContent = content;
                      head.appendChild(style);
                      return style;
                    }, options.style)
                : undefined;
            let scrollSize: { width: number; height: number };
            try {
              scrollSize = await root.evaluate((element) => ({
                width: element.scrollWidth,
                height: element.scrollHeight,
              }));
            } finally {
              await styleTag?.evaluate((element) => element.remove());
              await styleTag?.dispose();
            }
            await root.evaluate((element, size) => {
              const htmlElement = element as HTMLElement;
              htmlElement.style.width = `${size.width}px`;
              htmlElement.style.height = `${size.height}px`;
            }, scrollSize);
          };
          restoreScreenshotState = async () => {
            await root.evaluate((element, size) => {
              const htmlElement = element as HTMLElement;
              htmlElement.style.width = size.width;
              htmlElement.style.height = size.height;
            }, originalSize);
          };
        } else {
          screenshotTarget = headedRunner.iframe;
        }
        delete options.fullPage;
      } else {
        throw new Error(
          'Browser runner frame is not available for screenshot capture.',
        );
      }
    }
    if (request.screenshotTarget !== 'page' && options.fullPage !== undefined) {
      throw new Error(
        'toMatchScreenshot fullPage is only supported when asserting the page.',
      );
    }
    let screenshot: Buffer | null;
    try {
      if (isFailureCapture) {
        const screenshotTimeout = requestDeadline
          ? Math.max(1, requestDeadline - Date.now())
          : undefined;
        screenshot = await screenshotTarget.screenshot({
          animations: 'disabled',
          ...(screenshotTimeout === undefined
            ? {}
            : { timeout: screenshotTimeout }),
        });
      } else {
        screenshot = await captureStableScreenshot(
          screenshotTarget,
          options,
          comparison,
          requestDeadline,
          beforeScreenshotCapture,
          matchesScreenshotReference,
        );
      }
    } finally {
      await restoreScreenshotState?.();
    }
    return screenshot?.toString('base64') ?? null;
  }

  if (request.kind === 'locator') {
    if (!supportedLocatorActions.has(request.method)) {
      throw new Error(`Locator method not supported: ${request.method}`);
    }
    if (request.method === 'dragTo') {
      if (
        !request.args[0] ||
        !Array.isArray((request.args[0] as BrowserLocatorIR).steps)
      ) {
        throw new TypeError('Locator.dragTo() expects a target Locator.');
      }
      const dragTarget = compilePlaywrightLocator(
        locatorRoot,
        request.args[0] as BrowserLocatorIR,
      );
      return await locator.dragTo(
        dragTarget,
        request.args[1] as Parameters<Locator['dragTo']>[1],
      );
    }
    if (request.method === 'setInputFiles') {
      const files = request.args[0];
      const isStringArray =
        Array.isArray(files) &&
        files.every((value): value is string => typeof value === 'string');
      if (typeof files !== 'string' && !isStringArray) {
        throw new TypeError(
          'Locator.setInputFiles() only supports file path string or string[] in browser mode.',
        );
      }
      const options = request.args[1] as Parameters<
        Locator['setInputFiles']
      >[1];
      if (isStringArray && files.length === 0) {
        return await locator.setInputFiles([], options);
      }
      if (!projectRoot) {
        throw new Error(
          'Locator.setInputFiles() requires a project root to validate file paths.',
        );
      }
      const validatedFiles = isStringArray
        ? await Promise.all(
            files.map((filepath) =>
              assertPathWithinRoot(
                filepath,
                projectRoot,
                'Locator.setInputFiles()',
              ),
            ),
          )
        : await assertPathWithinRoot(
            files,
            projectRoot,
            'Locator.setInputFiles()',
          );
      return await locator.setInputFiles(validatedFiles, options);
    }
    const target: any = locator as any;
    return await target[request.method](...request.args);
  }

  if (request.kind === 'expect') {
    if (!supportedExpectElementMatchers.has(request.method)) {
      throw new Error(`Expect matcher not supported: ${request.method}`);
    }
    return dispatchExpectMatcher(
      locator,
      request,
      !!request.isNot,
      normalizePlaywrightTimeout(timeout, request.timeoutIsExplicit === true),
    );
  }

  throw new Error(`Unknown browser rpc kind: ${request.kind}`);
}
