import { describe, expect as rstestExpect, it, rs, rstest } from '@rstest/core';
import { expect, test } from '../src';
import type { Locator, Page } from '../src';

const createLocator = ({
  attributes = {},
  count = 1,
  css = '',
  texts,
  value = 'Hello',
}: {
  attributes?: Record<string, string>;
  count?: number;
  css?: string;
  texts: string[];
  value?: string;
}) => {
  const createElement = (textContent: string) => {
    const element = {
      children: [],
      getBoundingClientRect: () => ({
        bottom: 10,
        height: 10,
        left: 0,
        right: 10,
        top: 0,
        width: 10,
      }),
      getComputedStyle: () => ({ getPropertyValue: () => css }),
      id: 'app',
      ownerDocument: {},
      textContent,
      value,
    } as unknown as Element;
    Object.defineProperty(element, 'id', {
      configurable: true,
      value: 'app',
    });
    return element;
  };

  return {
    count: async () => count,
    evaluate: async (
      callback: (element: Element, arg?: string) => unknown,
      arg?: string,
    ) => {
      globalThis.getComputedStyle = () =>
        ({ getPropertyValue: () => css }) as unknown as CSSStyleDeclaration;
      globalThis.innerHeight = 100;
      globalThis.innerWidth = 100;
      return callback(createElement(texts.join('')), arg);
    },
    evaluateAll: async () => (count === 1 ? [texts.join('')] : texts),
    getAttribute: async (name: string) =>
      attributes[name] ??
      (name === 'class' ? 'card title' : name === 'id' ? 'app' : null),
    inputValue: async () => value,
    isChecked: async () => true,
    isDisabled: async () => false,
    isEditable: async () => true,
    isEnabled: async () => true,
    isHidden: async () => false,
    isVisible: async () => true,
    textContent: async () => texts.join(''),
  } as unknown as Locator;
};

const createPage = (title: string) =>
  ({
    goto: async () => null,
    locator: () => createLocator({ texts: [] }),
    title: async () => title,
    url: () => 'https://example.com/dashboard',
  }) as unknown as Page;

const realPerformanceNow = performance.now.bind(performance);

describe('@rstest/playwright expect', () => {
  it('supports locator text assertions', async () => {
    const locator = createLocator({ texts: ['  Hello\n', ' Rstest  '] });

    await expect(locator).toContainText('Rstest');
    await expect(createLocator({ texts: ['  Hello\n Rstest  '] })).toHaveText(
      'Hello Rstest',
    );
    await expect(createLocator({ texts: ['Hello Rstest'] })).not.toHaveText(
      'Hello',
    );
  });

  it('preserves locator strictness for single text assertions', async () => {
    const locator = createLocator({ count: 2, texts: ['Save', 'Cancel'] });

    await rstestExpect(
      expect(locator).toHaveText('SaveCancel', { timeout: 100 }),
    ).rejects.toThrow('Expected locator to resolve to 1 element');
    await rstestExpect(
      expect(locator).toContainText('SaveCancel', { timeout: 100 }),
    ).rejects.toThrow('Expected locator to resolve to 1 element');
  });

  it('supports locator list, count, and css assertions', async () => {
    const locator = createLocator({
      count: 2,
      css: 'block',
      texts: ['Hello', 'Rstest'],
    });

    await expect(locator).toHaveText(['Hello', /Rstest/]);
    await expect(locator).toHaveCount(2);
    await expect(locator).toHaveCSS('display', 'block');
    await expect(locator).toBeAttached();
  });

  it('supports element state and attribute assertions', async () => {
    const locator = createLocator({ texts: ['Hello'] });

    await expect(locator).toBeVisible();
    await expect(locator).not.toBeHidden();
    await expect(locator).toBeEnabled();
    await expect(locator).not.toBeDisabled();
    await expect(locator).toBeChecked();
    await expect(locator).not.toBeUnchecked();
    await expect(locator).toBeEditable();
    await expect(locator).not.toBeEmpty();
  });

  it('retries visibility assertions until the locator becomes visible', async () => {
    const realTimers = rstest.getRealTimers();
    let currentTime = 0;
    let pollTimerResolved = false;
    const getRealSystemTime = rstest
      .spyOn(rstest, 'getRealSystemTime')
      .mockImplementation(() => currentTime);
    const getRealTimers = rstest
      .spyOn(rstest, 'getRealTimers')
      .mockReturnValue({
        ...realTimers,
        setTimeout: ((callback: () => void, timeout: number) => {
          if (timeout === 50 && !pollTimerResolved) {
            pollTimerResolved = true;
            currentTime = 50;
            callback();
          }
          return realTimers.setTimeout(() => {}, 0);
        }) as typeof realTimers.setTimeout,
      });
    let attempts = 0;
    const locator = {
      ...createLocator({ texts: ['Hello'] }),
      isVisible: async () => ++attempts >= 2,
    } as unknown as Locator;

    try {
      await expect(locator).toBeVisible({ timeout: 100 });
    } finally {
      getRealSystemTime.mockRestore();
      getRealTimers.mockRestore();
    }
  });

  it('caps explicit assertion timeouts at the active test deadline', async () => {
    const getCurrentTimeout = rstest
      .spyOn(rstest, 'getCurrentTimeout')
      .mockReturnValue(20);
    // Advance the clock on each read to catch any extra clock read between
    // deadline setup and starting the first attempt.
    let now = 1000;
    const getRealSystemTime = rstest
      .spyOn(rstest, 'getRealSystemTime')
      .mockImplementation(() => now++);
    const locator = {
      ...createLocator({ texts: ['Hello'] }),
      isVisible: () => new Promise<boolean>(() => {}),
    } as unknown as Locator;

    try {
      await rstestExpect(
        expect(locator).toBeVisible({ timeout: 100 }),
      ).rejects.toThrow('Playwright assertion timed out after 20ms.');
    } finally {
      getRealSystemTime.mockRestore();
      getCurrentTimeout.mockRestore();
    }
  });

  it('expires a locator assertion when Date.now is mocked', async () => {
    const visibleAt = performance.now() + 150;
    const locator = {
      ...createLocator({ texts: ['Hello'] }),
      isVisible: async () => performance.now() >= visibleAt,
    } as unknown as Locator;
    const spy = rstest.spyOn(Date, 'now').mockReturnValue(0);
    try {
      await rstestExpect(
        expect(locator).toBeVisible({ timeout: 25 }),
      ).rejects.toThrow('Expected locator to be visible');
    } finally {
      spy.mockRestore();
    }
  });

  it('supports viewport assertions', async () => {
    const locator = createLocator({ texts: ['Hello'] });

    await expect(locator).toBeInViewport();
  });

  it('supports attached assertions', async () => {
    const locator = createLocator({ texts: ['Hello'] });

    await expect(locator).toBeAttached();
  });

  it('supports attribute value assertions', async () => {
    const locator = createLocator({ texts: ['Hello'] });

    await expect(locator).toHaveAttribute('id', 'app');
  });

  it('supports class assertions', async () => {
    const locator = createLocator({ texts: ['Hello'] });

    await expect(locator).toHaveClass(/card/);
  });

  it('supports id assertions', async () => {
    const locator = createLocator({ texts: ['Hello'] });

    await expect(locator).toHaveId('app');
  });

  it('supports value assertions', async () => {
    const locator = createLocator({ texts: ['Hello'] });

    await expect(locator).toHaveValue('Hello');
  });

  it('preserves significant whitespace in value assertions', async () => {
    const locator = createLocator({ texts: ['Hello'], value: 'a b' });

    await rstestExpect(
      expect(locator).toHaveValue('a  b', { timeout: 1 }),
    ).rejects.toThrow('Expected locator to have value');
  });

  it('preserves significant whitespace in non-text exact assertions', async () => {
    const locator = createLocator({
      attributes: {
        class: 'card title',
        'data-value': 'a b',
        id: 'app',
      },
      css: '10px 20px',
      texts: ['Hello'],
    });

    await rstestExpect(
      expect(locator).toHaveAttribute('data-value', 'a  b', { timeout: 1 }),
    ).rejects.toThrow('Expected locator to have attribute data-value');
    await rstestExpect(
      expect(locator).toHaveClass('card  title', { timeout: 1 }),
    ).rejects.toThrow('Expected locator to have class');
    await rstestExpect(
      expect(locator).toHaveCSS('margin', '10px   20px', { timeout: 1 }),
    ).rejects.toThrow('Expected locator to have CSS margin');
    await rstestExpect(
      expect(locator).toHaveId(' app ', { timeout: 1 }),
    ).rejects.toThrow('Expected locator to have id');
  });

  it('supports attribute presence assertions', async () => {
    const locator = createLocator({ texts: ['Hello'] });

    await expect(locator).toHaveAttribute('id');
  });

  it('supports JS property assertions', async () => {
    const locator = createLocator({ texts: ['Hello'] });

    await expect(locator).toHaveJSProperty('id', 'app');
  });

  it('supports page title assertions', async () => {
    const page = createPage('Example Domain');

    await expect(page).toHaveTitle(/Example/);
    await expect(page).toHaveURL(/dashboard/);
    await expect(page).not.toHaveTitle('Other');
  });

  it('counts custom Playwright assertions once', async () => {
    const page = createPage('Example Domain');

    expect.assertions(1);
    await expect(page).toHaveTitle(/Example/);
  });

  it('does not overcount retried Playwright assertions', async () => {
    const locator = createLocator({ count: 0, texts: ['Hello'] });

    expect.assertions(2);
    try {
      await expect(locator).toBeAttached({ timeout: 1 });
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
    }
  });

  test.fails('records soft custom assertion failures', async () => {
    const page = createPage('Example Domain');

    await expect.soft(page).toHaveTitle('Other', { timeout: 1 });
  });

  it('keeps regular Rstest assertions available', () => {
    const locator = createLocator({ texts: ['Hello'] });

    expect(locator).toBeTruthy();
    expect.soft(locator).toBeTruthy();
  });

  it('reports custom assertion failures', async () => {
    const locator = createLocator({ count: 0, texts: ['Hello'] });

    await rstestExpect(
      expect(locator, 'custom message').toBeAttached({ timeout: 1 }),
    ).rejects.toThrow('custom message');
  });

  it('bounds each Playwright polling attempt by the assertion timeout', async () => {
    const locator = {
      ...createLocator({ texts: ['Hello'] }),
      evaluate: () => new Promise<void>(() => {}),
    } as unknown as Locator;
    const start = Date.now();

    await rstestExpect(
      expect(locator).toHaveCSS('display', 'block', { timeout: 20 }),
    ).rejects.toThrow('Playwright assertion timed out after');

    expect(Date.now() - start).toBeLessThan(1000);
  });

  it('preserves the last assertion error when the final polling attempt times out', async () => {
    let attempts = 0;
    const locator = {
      ...createLocator({ texts: ['Hello'] }),
      isVisible: async () => {
        attempts += 1;
        if (attempts === 1) {
          return false;
        }
        return new Promise<boolean>(() => {});
      },
    } as unknown as Locator;

    await rstestExpect(
      expect(locator).toBeVisible({ timeout: 100 }),
    ).rejects.toThrow('Expected locator to be visible.');
  });

  test('uses real timers for Playwright assertion retries', async () => {
    try {
      rstest.useFakeTimers({ now: 0 });
      const realStart = realPerformanceNow();

      await rstestExpect(
        expect(createPage('Example Domain')).toHaveTitle('Other', {
          timeout: 20,
        }),
      ).rejects.toThrow('Expected page to have title');

      expect(Date.now()).toBe(0);
      expect(realPerformanceNow() - realStart).toBeLessThan(1000);
    } finally {
      rstest.useRealTimers();
    }
  });

  test('does not start a zero-length retry at the assertion deadline', async () => {
    const realTimers = rstest.getRealTimers();
    let currentTime = 0;
    let pollTimerResolved = false;
    const getRealSystemTime = rstest
      .spyOn(rstest, 'getRealSystemTime')
      .mockImplementation(() => currentTime);
    const getRealTimers = rstest
      .spyOn(rstest, 'getRealTimers')
      .mockReturnValue({
        ...realTimers,
        setTimeout: ((callback: () => void, timeout: number) => {
          if (timeout === 50 && !pollTimerResolved) {
            pollTimerResolved = true;
            currentTime = 100;
            callback();
          } else if (timeout === 0) {
            callback();
          }
          return realTimers.setTimeout(() => {}, 0);
        }) as typeof realTimers.setTimeout,
      });
    let attempts = 0;
    const locator = {
      ...createLocator({ texts: ['Hello'] }),
      isVisible: async () => {
        attempts += 1;
        if (attempts === 1) {
          return false;
        }
        return new Promise<boolean>(() => {});
      },
    } as unknown as Locator;

    try {
      await rstestExpect(
        expect(locator).toBeVisible({ timeout: 100 }),
      ).rejects.toThrow('Expected locator to be visible.');
    } finally {
      getRealSystemTime.mockRestore();
      getRealTimers.mockRestore();
    }
  });

  test('treats a non-finite assertion timeout as expired', async () => {
    const locator = {
      ...createLocator({ texts: ['Hello'] }),
      isVisible: async () => false,
    } as unknown as Locator;

    await rstestExpect(
      expect(locator).toBeVisible({ timeout: Number.NaN }),
    ).rejects.toThrow('Expected locator to be visible.');
  });

  test('clears timeout timers after successful Playwright assertions', async () => {
    const realTimers = rstest.getRealTimers();
    const clearTimeout = rs.fn(realTimers.clearTimeout);
    const setTimeout = rs.fn(realTimers.setTimeout);
    const getRealTimers = rs.spyOn(rstest, 'getRealTimers').mockReturnValue({
      ...realTimers,
      // `rs.fn` cannot reproduce `setTimeout.__promisify__`, which nothing here
      // calls.
      setTimeout,
      clearTimeout,
    } as unknown as ReturnType<typeof rstest.getRealTimers>);

    try {
      await expect(createPage('Example Domain')).toHaveTitle('Example Domain');

      expect(setTimeout).toHaveBeenCalled();
      expect(clearTimeout).toHaveBeenCalledTimes(setTimeout.mock.calls.length);
    } finally {
      getRealTimers.mockRestore();
    }
  });
});

test.concurrent(
  'keeps Playwright assertion counts isolated in concurrent test A',
  async ({ expect: localExpect }) => {
    localExpect.assertions(1);

    await expect(createPage('Concurrent A')).toHaveTitle('Concurrent A');
  },
);

test.concurrent(
  'keeps Playwright assertion counts isolated in concurrent test B',
  async ({ expect: localExpect }) => {
    localExpect.assertions(1);

    await expect(createPage('Concurrent B')).toHaveTitle('Concurrent B');
  },
);
