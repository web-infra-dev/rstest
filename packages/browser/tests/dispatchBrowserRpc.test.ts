import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { describe, expect, it, onTestFinished, rstest } from '@rstest/core';
import { join } from 'pathe';
import { PNG } from 'pngjs';
import type { BrowserRpcRequest } from '../src/protocol';
import { dispatchPlaywrightBrowserRpc } from '../src/providers/playwright/dispatchBrowserRpc';

class FakeLocator {
  actionCalls: Array<{ method: string; args: unknown[] }> = [];
  expectCalls: Array<{ method: string; options: Record<string, unknown> }> = [];
  screenshotCalls: Array<Record<string, unknown>> = [];
  screenshotImplementation = async (): Promise<Buffer> => {
    const png = new PNG({ width: 1, height: 1 });
    png.data.set([20, 80, 180, 255]);
    return PNG.sync.write(png);
  };

  locator(): FakeLocator {
    return this;
  }

  filter(): FakeLocator {
    return this;
  }

  and(): FakeLocator {
    return this;
  }

  or(): FakeLocator {
    return this;
  }

  nth(): FakeLocator {
    return this;
  }

  first(): FakeLocator {
    return this;
  }

  last(): FakeLocator {
    return this;
  }

  async click(...args: unknown[]): Promise<string> {
    this.actionCalls.push({ method: 'click', args });
    return 'clicked';
  }

  async dragTo(...args: unknown[]): Promise<string> {
    this.actionCalls.push({ method: 'dragTo', args });
    return 'dragged';
  }

  async setInputFiles(...args: unknown[]): Promise<void> {
    this.actionCalls.push({ method: 'setInputFiles', args });
  }

  async _expect(
    method: string,
    options: Record<string, unknown>,
  ): Promise<{ matches: boolean }> {
    this.expectCalls.push({ method, options });
    return { matches: !options.isNot };
  }

  async screenshot(options: Record<string, unknown>): Promise<Buffer> {
    this.screenshotCalls.push(options);
    return this.screenshotImplementation();
  }
}

class FakePage {
  viewport = { width: 390, height: 844 };
  viewportCalls: { width: number; height: number }[] = [];
  viewportSize() {
    return this.viewport;
  }
  async setViewportSize(size: { width: number; height: number }) {
    this.viewportCalls.push(size);
    this.viewport = size;
  }
  keyboardCalls: unknown[][] = [];
  keyboard = {
    press: async (...args: unknown[]) => {
      this.keyboardCalls.push(args);
    },
  };
  constructor(private readonly locatorImpl: FakeLocator) {}

  locator(): FakeLocator {
    return this.locatorImpl;
  }
}

class FakeContainerPage {
  selector = '';
  readonly frame = new FakeLocator();
  keyboardCalls: unknown[][] = [];
  focusChecks = 0;
  readonly keyboardEvents: string[] = [];
  onFocus?: (selector: string) => Promise<void>;
  onPress?: (key: string) => Promise<void>;
  keyboard = {
    press: async (...args: unknown[]) => {
      this.keyboardCalls.push(args);
      const key = String(args[0]);
      this.keyboardEvents.push(`press:start:${key}`);
      await this.onPress?.(key);
      this.keyboardEvents.push(`press:end:${key}`);
    },
  };

  locator(selector: string) {
    this.selector = selector;
    return {
      count: async () => 1,
      evaluate: async () => {
        this.focusChecks++;
        this.keyboardEvents.push(`focus:${selector}`);
        await this.onFocus?.(selector);
      },
    };
  }

  frameLocator(selector: string) {
    this.selector = selector;
    return this.frame;
  }
}

const createRequest = (
  overrides: Partial<BrowserRpcRequest>,
): BrowserRpcRequest => {
  return {
    id: 'rpc-1',
    testPath: '/tests/example.test.ts',
    projectName: 'default',
    kind: 'locator',
    locator: { steps: [{ type: 'locator', selector: '#root' }] },
    method: 'click',
    args: [],
    ...overrides,
  };
};

describe('dispatchPlaywrightBrowserRpc', () => {
  it('serializes viewport changes and restores the initial size once', async () => {
    const fakePage = new FakePage(new FakeLocator());
    const operations = [
      createRequest({ kind: 'viewport', method: 'set', args: [800, 600] }),
      createRequest({ kind: 'viewport', method: 'set', args: [900, 700] }),
      createRequest({ kind: 'viewport', method: 'reset', args: [] }),
      createRequest({ kind: 'viewport', method: 'reset', args: [] }),
    ];
    await Promise.all(
      operations.map((request) =>
        dispatchPlaywrightBrowserRpc({
          // Partial provider fake, exercising the existing Playwright dispatch boundary.
          runnerPage: fakePage as any,
          request,
          timeoutFallbackMs: 500,
        }),
      ),
    );
    expect(fakePage.viewportCalls).toEqual([
      { width: 800, height: 600 },
      { width: 900, height: 700 },
      { width: 390, height: 844 },
    ]);
  });

  it('rejects expired viewport requests before changing the page', async () => {
    const fakePage = new FakePage(new FakeLocator());
    await expect(
      dispatchPlaywrightBrowserRpc({
        // Partial provider fake.
        runnerPage: fakePage as any,
        request: createRequest({
          kind: 'viewport',
          method: 'set',
          args: [800, 600],
        }),
        isRequestCurrent: () => false,
        timeoutFallbackMs: 500,
      }),
    ).rejects.toThrow('inactive browser run');
    expect(fakePage.viewportCalls).toEqual([]);
  });

  it('validates viewport arguments at the transport boundary', async () => {
    const fakePage = new FakePage(new FakeLocator());
    for (const args of [
      [0, 400],
      [400, -1],
      [320.5, 400],
      ['800', 600],
    ]) {
      await expect(
        dispatchPlaywrightBrowserRpc({
          // Partial provider fake.
          runnerPage: fakePage as any,
          request: createRequest({ kind: 'viewport', method: 'set', args }),
          timeoutFallbackMs: 500,
        }),
      ).rejects.toThrow('positive integer');
    }
    expect(fakePage.viewportCalls).toEqual([]);
  });

  it('dispatches keyboard presses without resolving a locator', async () => {
    const fakePage = new FakePage(new FakeLocator());
    fakePage.locator = () => {
      throw new Error('Keyboard must not resolve a locator');
    };
    await dispatchPlaywrightBrowserRpc({
      runnerPage: fakePage as any,
      request: createRequest({
        kind: 'keyboard',
        method: 'press',
        args: ['ControlOrMeta+A', { delay: 10 }],
      }),
      timeoutFallbackMs: 500,
    });
    expect(fakePage.keyboardCalls).toEqual([
      ['ControlOrMeta+A', { delay: 10 }],
    ]);
  });

  it('routes headed keyboard presses through the requested runner frame', async () => {
    const fakePage = new FakeContainerPage();
    await dispatchPlaywrightBrowserRpc({
      containerPage: fakePage as any,
      request: createRequest({
        kind: 'keyboard',
        method: 'press',
        args: ['Tab'],
      }),
      timeoutFallbackMs: 500,
    });
    expect(fakePage.selector).toContain("data-test-project='default'");
    expect(fakePage.selector).toContain(
      "data-test-file='/tests/example.test.ts'",
    );
    expect(fakePage.focusChecks).toBe(1);
    expect(fakePage.keyboardCalls).toEqual([['Tab', undefined]]);
  });

  it('serializes headed focus and keyboard presses per page', async () => {
    const fakePage = new FakeContainerPage();
    let releaseFirstFocus = () => {};
    const firstFocus = new Promise<void>((resolve) => {
      releaseFirstFocus = resolve;
    });
    let firstFocusStarted = () => {};
    const firstFocusStartedPromise = new Promise<void>((resolve) => {
      firstFocusStarted = resolve;
    });
    let releaseFirstPress = () => {};
    const firstPress = new Promise<void>((resolve) => {
      releaseFirstPress = resolve;
    });
    let firstPressStarted = () => {};
    const firstPressStartedPromise = new Promise<void>((resolve) => {
      firstPressStarted = resolve;
    });
    let secondFocusStarted = () => {};
    const secondFocusStartedPromise = new Promise<void>((resolve) => {
      secondFocusStarted = resolve;
    });
    fakePage.onFocus = async (selector) => {
      if (selector.includes('first.test.ts')) {
        firstFocusStarted();
        await firstFocus;
      } else {
        secondFocusStarted();
      }
    };
    fakePage.onPress = async (key) => {
      if (key === 'a') {
        firstPressStarted();
        await firstPress;
      }
    };

    const dispatch = (testPath: string, key: string) =>
      dispatchPlaywrightBrowserRpc({
        containerPage: fakePage as any,
        request: createRequest({
          testPath,
          kind: 'keyboard',
          method: 'press',
          args: [key],
        }),
        timeoutFallbackMs: 500,
      });
    const first = dispatch('/tests/first.test.ts', 'a');
    await firstFocusStartedPromise;
    const second = dispatch('/tests/second.test.ts', 'b');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fakePage.keyboardEvents).toHaveLength(1);

    releaseFirstFocus();
    await firstPressStartedPromise;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fakePage.keyboardEvents).toEqual([
      expect.stringContaining(
        "focus:iframe[data-test-file='/tests/first.test.ts']",
      ),
      'press:start:a',
    ]);

    releaseFirstPress();
    await secondFocusStartedPromise;
    await Promise.all([first, second]);
    expect(fakePage.keyboardEvents).toEqual([
      expect.stringContaining(
        "focus:iframe[data-test-file='/tests/first.test.ts']",
      ),
      'press:start:a',
      'press:end:a',
      expect.stringContaining(
        "focus:iframe[data-test-file='/tests/second.test.ts']",
      ),
      'press:start:b',
      'press:end:b',
    ]);
  });

  it('does not send a key if the headed run expires while focusing its iframe', async () => {
    const fakePage = new FakeContainerPage();
    let runCurrent = true;
    fakePage.onFocus = async () => {
      runCurrent = false;
    };
    await dispatchPlaywrightBrowserRpc({
      containerPage: fakePage as any,
      request: createRequest({
        kind: 'keyboard',
        method: 'press',
        args: ['a'],
      }),
      isRequestCurrent: () => runCurrent,
      timeoutFallbackMs: 500,
    });
    expect(fakePage.focusChecks).toBe(1);
    expect(fakePage.keyboardCalls).toEqual([]);
  });

  it('drops a queued keyboard press after its headed run expires', async () => {
    const fakePage = new FakeContainerPage();
    let releaseFirstPress = () => {};
    const firstPress = new Promise<void>((resolve) => {
      releaseFirstPress = resolve;
    });
    let firstPressStarted = () => {};
    const firstPressStartedPromise = new Promise<void>((resolve) => {
      firstPressStarted = resolve;
    });
    fakePage.onPress = async (key) => {
      if (key === 'a') {
        firstPressStarted();
        await firstPress;
      }
    };
    let secondRunCurrent = true;

    const first = dispatchPlaywrightBrowserRpc({
      containerPage: fakePage as any,
      request: createRequest({
        kind: 'keyboard',
        method: 'press',
        args: ['a'],
      }),
      timeoutFallbackMs: 500,
    });
    await firstPressStartedPromise;
    const second = dispatchPlaywrightBrowserRpc({
      containerPage: fakePage as any,
      request: createRequest({
        testPath: '/tests/next.test.ts',
        kind: 'keyboard',
        method: 'press',
        args: ['b'],
      }),
      isRequestCurrent: () => secondRunCurrent,
      timeoutFallbackMs: 500,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    secondRunCurrent = false;

    releaseFirstPress();
    await Promise.all([first, second]);
    expect(fakePage.keyboardCalls).toEqual([['a', undefined]]);
    expect(fakePage.focusChecks).toBe(1);
  });

  it('rejects unsupported keyboard methods and invalid keys', async () => {
    const fakePage = new FakePage(new FakeLocator());
    for (const [method, args, message] of [
      ['down', ['Shift'], 'Keyboard method not supported: down'],
      ['press', [''], 'keyboard.press expects a key'],
      ['press', [42], 'keyboard.press expects a key'],
    ] as const) {
      await expect(
        dispatchPlaywrightBrowserRpc({
          runnerPage: fakePage as any,
          request: createRequest({ kind: 'keyboard', method, args: [...args] }),
          timeoutFallbackMs: 500,
        }),
      ).rejects.toThrow(message);
    }
    expect(fakePage.keyboardCalls).toEqual([]);
  });

  it('dispatches supported locator actions', async () => {
    const fakeLocator = new FakeLocator();
    const result = await dispatchPlaywrightBrowserRpc({
      runnerPage: new FakePage(fakeLocator) as any,
      request: createRequest({ kind: 'locator', method: 'click', args: [123] }),
      timeoutFallbackMs: 500,
    });

    expect(result).toBe('clicked');
    expect(fakeLocator.actionCalls).toHaveLength(1);
    expect(fakeLocator.actionCalls[0]).toEqual({
      method: 'click',
      args: [123],
    });
  });

  it('compiles the drag target and forwards drag options', async () => {
    const fakeLocator = new FakeLocator();
    const options = { sourcePosition: { x: 4, y: 5 }, trial: true };
    const result = await dispatchPlaywrightBrowserRpc({
      runnerPage: new FakePage(fakeLocator) as any,
      request: createRequest({
        kind: 'locator',
        method: 'dragTo',
        args: [{ steps: [{ type: 'locator', selector: '#target' }] }, options],
      }),
      timeoutFallbackMs: 500,
    });
    expect(result).toBe('dragged');
    expect(fakeLocator.actionCalls).toContainEqual({
      method: 'dragTo',
      args: [fakeLocator, options],
    });
  });

  it('rejects unsupported locator actions', async () => {
    await expect(
      dispatchPlaywrightBrowserRpc({
        runnerPage: new FakePage(new FakeLocator()) as any,
        request: createRequest({ kind: 'locator', method: 'tripleClick' }),
        timeoutFallbackMs: 500,
      }),
    ).rejects.toThrow('Locator method not supported: tripleClick');
  });

  it('dispatches supported expect matchers via _expect', async () => {
    const fakeLocator = new FakeLocator();
    await dispatchPlaywrightBrowserRpc({
      runnerPage: new FakePage(fakeLocator) as any,
      request: createRequest({ kind: 'expect', method: 'toBeVisible' }),
      timeoutFallbackMs: 900,
    });

    expect(fakeLocator.expectCalls).toHaveLength(1);
    expect(fakeLocator.expectCalls[0]?.method).toBe('to.be.visible');
    expect(fakeLocator.expectCalls[0]?.options).toEqual({
      isNot: false,
      timeout: 900,
      signal: expect.any(AbortSignal),
    });
  });

  it('forwards accessibility assertions to Playwright', async () => {
    const fakeLocator = new FakeLocator();
    for (const [matcher, expectMethod, expected] of [
      ['toHaveRole', 'to.have.role', { type: 'string', value: 'button' }],
      [
        'toHaveAccessibleName',
        'to.have.accessible.name',
        { type: 'regexp', source: '^Save', flags: 'i' },
      ],
      [
        'toHaveAccessibleDescription',
        'to.have.accessible.description',
        { type: 'string', value: 'Stores changes' },
      ],
    ] as const) {
      await dispatchPlaywrightBrowserRpc({
        runnerPage: new FakePage(fakeLocator) as any,
        request: createRequest({
          kind: 'expect',
          method: matcher,
          args: [expected],
        }),
        timeoutFallbackMs: 900,
      });
      expect(fakeLocator.expectCalls.at(-1)?.method).toBe(expectMethod);
      expect(fakeLocator.expectCalls.at(-1)?.options).toMatchObject({
        isNot: false,
        expectedText: expect.any(Array),
      });
    }
  });

  it('routes headed requests to the iframe for their project', async () => {
    const containerPage = new FakeContainerPage();
    await dispatchPlaywrightBrowserRpc({
      containerPage: containerPage as any,
      request: createRequest({
        kind: 'screenshot',
        method: 'toMatchScreenshot',
        projectName: 'project-a',
        args: ['button', { stabilityTimeout: 0 }],
      }),
      timeoutFallbackMs: 500,
    });

    expect(containerPage.selector).toContain("[data-test-project='project-a']");
  });

  it('escapes control characters in headed project selectors', async () => {
    const containerPage = new FakeContainerPage();
    await dispatchPlaywrightBrowserRpc({
      containerPage: containerPage as any,
      request: createRequest({
        projectName: "project\nname\r\f'\\",
      }),
      timeoutFallbackMs: 500,
    });

    expect(containerPage.selector).toContain(
      String.raw`[data-test-project='project\a name\d \c \'\\']`,
    );
  });

  it('bounds screenshot capture by the request timeout', async () => {
    const fakeLocator = new FakeLocator();
    await dispatchPlaywrightBrowserRpc({
      runnerPage: new FakePage(fakeLocator) as any,
      request: createRequest({
        kind: 'screenshot',
        method: 'toMatchScreenshot',
        timeout: 25,
        args: ['button', { stabilityTimeout: 0 }],
      }),
      timeoutFallbackMs: 500,
    });

    expect(fakeLocator.screenshotCalls).toHaveLength(1);
    expect(fakeLocator.screenshotCalls[0]?.timeout).toBeLessThanOrEqual(25);
  });

  it('bounds failure screenshot capture by the request timeout', async () => {
    const fakeLocator = new FakeLocator();
    await dispatchPlaywrightBrowserRpc({
      runnerPage: new FakePage(fakeLocator) as any,
      request: createRequest({
        kind: 'screenshot',
        method: 'captureFailure',
        timeout: 25,
      }),
      timeoutFallbackMs: 500,
    });

    expect(fakeLocator.screenshotCalls).toHaveLength(1);
    expect(fakeLocator.screenshotCalls[0]?.timeout).toBeLessThanOrEqual(25);
    expect(fakeLocator.screenshotCalls[0]?.timeout).toBeGreaterThan(0);
  });

  it('rejects unsupported screenshot options before Playwright capture', async () => {
    const fakeLocator = new FakeLocator();
    await expect(
      dispatchPlaywrightBrowserRpc({
        runnerPage: new FakePage(fakeLocator) as any,
        request: createRequest({
          kind: 'screenshot',
          method: 'toMatchScreenshot',
          args: ['button', { path: '/outside/reference.png' }],
        }),
        timeoutFallbackMs: 500,
      }),
    ).rejects.toThrow('Unsupported toMatchScreenshot option: path');
    expect(fakeLocator.screenshotCalls).toHaveLength(0);
  });

  it('rejects positive stability windows shorter than the capture minimum', async () => {
    const fakeLocator = new FakeLocator();
    await expect(
      dispatchPlaywrightBrowserRpc({
        runnerPage: new FakePage(fakeLocator) as any,
        request: createRequest({
          kind: 'screenshot',
          method: 'toMatchScreenshot',
          args: ['button', { stabilityTimeout: 50 }],
        }),
        timeoutFallbackMs: 500,
      }),
    ).rejects.toThrow('stabilityTimeout must be 0 or at least 100ms');
    expect(fakeLocator.screenshotCalls).toHaveLength(0);
  });

  it('does not add a deadline when screenshot timeouts are disabled', async () => {
    const fakeLocator = new FakeLocator();
    await dispatchPlaywrightBrowserRpc({
      runnerPage: new FakePage(fakeLocator) as any,
      request: createRequest({
        kind: 'screenshot',
        method: 'toMatchScreenshot',
        timeout: 0,
        args: ['button', { stabilityTimeout: 0 }],
      }),
      timeoutFallbackMs: 0,
    });

    expect(fakeLocator.screenshotCalls).toHaveLength(1);
    expect(fakeLocator.screenshotCalls[0]).not.toHaveProperty('timeout');
  });

  it('skips PNG decoding when consecutive screenshot bytes match', async ({
    onTestFinished,
  }) => {
    const locator = new FakeLocator();
    const decode = rstest.spyOn(PNG.sync, 'read');
    onTestFinished(() => decode.mockRestore());

    await dispatchPlaywrightBrowserRpc({
      runnerPage: new FakePage(locator) as any,
      request: createRequest({
        kind: 'screenshot',
        method: 'toMatchScreenshot',
        args: ['button'],
      }),
      timeoutFallbackMs: 2_000,
    });
    expect(locator.screenshotCalls).toHaveLength(2);
    expect(decode).not.toHaveBeenCalled();
  });

  it.each([{ maxDiffPixels: 1 }, { maxDiffPixelRatio: 0.25 }])(
    'uses the configured tolerance for same-size consecutive captures (%j)',
    async (tolerance) => {
      const first = new PNG({ width: 1, height: 4 });
      const next = new PNG({ width: 4, height: 1 });
      first.data.fill(255);
      next.data.fill(255);
      const frames = [PNG.sync.write(first), PNG.sync.write(next)];
      next.data.set([0, 0, 0, 255]);
      const last = PNG.sync.write(next);
      frames.push(last);
      const locator = new FakeLocator();
      locator.screenshotImplementation = async () => {
        const frame = frames.shift();
        if (!frame) throw new Error('Unexpected extra screenshot');
        return frame;
      };
      const result = await dispatchPlaywrightBrowserRpc({
        runnerPage: new FakePage(locator) as any,
        request: createRequest({
          kind: 'screenshot',
          method: 'toMatchScreenshot',
          args: ['button', tolerance],
        }),
        timeoutFallbackMs: 2_000,
      });
      expect(result).toBe(last.toString('base64'));
      expect(locator.screenshotCalls).toHaveLength(3);
      expect(locator.screenshotCalls[0]).not.toHaveProperty('maxDiffPixels');
      expect(locator.screenshotCalls[0]).not.toHaveProperty(
        'maxDiffPixelRatio',
      );
    },
  );

  it.each([true, false])(
    'only captures a follow-up when the first reference comparison misses (match: %s)',
    async (matches) => {
      const locator = new FakeLocator();
      const first = await locator.screenshotImplementation();
      let comparisons = 0;
      await dispatchPlaywrightBrowserRpc({
        runnerPage: new FakePage(locator) as any,
        request: createRequest({
          kind: 'screenshot',
          method: 'toMatchScreenshot',
          args: ['button'],
        }),
        matchesScreenshotReference: async (capture) => {
          comparisons++;
          expect(capture).toEqual(first);
          return matches;
        },
        timeoutFallbackMs: 2_000,
      });
      expect(comparisons).toBe(1);
      expect(locator.screenshotCalls).toHaveLength(matches ? 1 : 2);
    },
  );

  it('starts the stability window after the initial capture', async () => {
    const fakeLocator = new FakeLocator();
    let captures = 0;
    fakeLocator.screenshotImplementation = async () => {
      captures += 1;
      if (captures === 1) {
        await new Promise((resolve) => setTimeout(resolve, 550));
      }
      const png = new PNG({ width: 1, height: 1 });
      png.data.set([20, 80, 180, 255]);
      return PNG.sync.write(png);
    };

    const result = await dispatchPlaywrightBrowserRpc({
      runnerPage: new FakePage(fakeLocator) as any,
      request: createRequest({
        kind: 'screenshot',
        method: 'toMatchScreenshot',
        timeout: 2000,
        args: ['button', { stabilityTimeout: 500 }],
      }),
      timeoutFallbackMs: 2000,
    });

    expect(typeof result).toBe('string');
    expect(captures).toBe(2);
  });

  it.each([
    { testTimeout: 10_000, captureTimeout: 5_000 },
    { testTimeout: 3_000, captureTimeout: 3_000 },
  ])(
    'gives follow-up screenshots $captureTimeout ms with a $testTimeout ms test deadline',
    async ({ testTimeout, captureTimeout }) => {
      using _clock = rstest.useFakeTimers({ toFake: ['Date'] });
      const fakeLocator = new FakeLocator();
      await dispatchPlaywrightBrowserRpc({
        runnerPage: new FakePage(fakeLocator) as any,
        request: createRequest({
          kind: 'screenshot',
          method: 'toMatchScreenshot',
          timeout: testTimeout,
          args: ['button'],
        }),
        timeoutFallbackMs: testTimeout,
      });

      expect(fakeLocator.screenshotCalls).toHaveLength(2);
      expect(fakeLocator.screenshotCalls[1]?.timeout).toBe(captureTimeout);
    },
  );

  it('bounds follow-up captures by the remaining stability timeout', async () => {
    const fakeLocator = new FakeLocator();
    await dispatchPlaywrightBrowserRpc({
      runnerPage: new FakePage(fakeLocator) as any,
      request: createRequest({
        kind: 'screenshot',
        method: 'toMatchScreenshot',
        timeout: 2000,
        args: ['button', { stabilityTimeout: 1000 }],
      }),
      timeoutFallbackMs: 2000,
    });

    expect(fakeLocator.screenshotCalls).toHaveLength(2);
    expect(fakeLocator.screenshotCalls[1]?.timeout).toBeLessThanOrEqual(1000);
    expect(fakeLocator.screenshotCalls[1]?.timeout).toBeGreaterThan(0);
  });

  it('rejects a follow-up capture that returns after the stability timeout', async () => {
    const fakeLocator = new FakeLocator();
    const captureScreenshot = fakeLocator.screenshotImplementation;
    let captures = 0;
    fakeLocator.screenshotImplementation = async () => {
      captures += 1;
      if (captures === 2) {
        await new Promise((resolve) => setTimeout(resolve, 275));
      }
      return captureScreenshot();
    };

    await expect(
      dispatchPlaywrightBrowserRpc({
        runnerPage: new FakePage(fakeLocator) as any,
        request: createRequest({
          kind: 'screenshot',
          method: 'toMatchScreenshot',
          timeout: 2000,
          args: ['button', { stabilityTimeout: 250 }],
        }),
        timeoutFallbackMs: 2000,
      }),
    ).rejects.toThrow('did not become stable within 250ms');
  });

  it('normalizes zero expect timeouts for Playwright', async () => {
    const fakeLocator = new FakeLocator();
    await dispatchPlaywrightBrowserRpc({
      runnerPage: new FakePage(fakeLocator) as any,
      request: createRequest({
        kind: 'expect',
        method: 'toBeVisible',
        timeout: 0,
        timeoutIsExplicit: false,
      }),
      timeoutFallbackMs: 900,
    });

    expect(fakeLocator.expectCalls[0]?.options).toEqual({
      isNot: false,
      timeout: 1,
    });
  });

  it('preserves an explicit zero expect timeout', async () => {
    const fakeLocator = new FakeLocator();
    await dispatchPlaywrightBrowserRpc({
      runnerPage: new FakePage(fakeLocator) as any,
      request: createRequest({
        kind: 'expect',
        method: 'toBeVisible',
        timeout: 0,
        timeoutIsExplicit: true,
      }),
      timeoutFallbackMs: 900,
    });

    expect(fakeLocator.expectCalls[0]?.options).toEqual({
      isNot: false,
      timeout: 0,
      signal: expect.any(AbortSignal),
    });
  });

  describe('when the condition is met between Playwright retries', () => {
    // Models Playwright's backoff at its coarsest: one check when the call
    // starts and one more at its deadline, unless the call is aborted.
    class LateCheckingLocator extends FakeLocator {
      readonly signals: AbortSignal[] = [];

      constructor(private readonly isMet: () => boolean) {
        super();
      }

      override async _expect(
        method: string,
        options: Record<string, unknown>,
      ): Promise<{ matches: boolean; log?: string[] }> {
        this.expectCalls.push({ method, options });
        const isSatisfied = () => this.isMet() !== (options.isNot === true);
        const check = () => ({
          matches: this.isMet(),
          log: [`Expect "${method}" with timeout ${options.timeout}ms`],
        });
        if (isSatisfied()) {
          return check();
        }
        const signal = options.signal as AbortSignal | undefined;
        if (signal) {
          this.signals.push(signal);
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, options.timeout as number);
          signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            resolve();
          });
        });
        return check();
      }
    }

    const dispatchExpect = (
      locator: FakeLocator,
      overrides: Partial<BrowserRpcRequest>,
    ) =>
      dispatchPlaywrightBrowserRpc({
        runnerPage: new FakePage(locator) as any,
        request: createRequest({ kind: 'expect', ...overrides }),
        timeoutFallbackMs: 5000,
      });

    it('resolves soon after the condition is met and aborts the pending check', async () => {
      const metAt = Date.now() + 150;
      const locator = new LateCheckingLocator(() => Date.now() >= metAt);

      await dispatchExpect(locator, { method: 'toBeVisible', timeout: 5000 });

      expect(Date.now() - metAt).toBeLessThan(1000);
      expect(locator.signals.length).toBeGreaterThan(0);
      expect(locator.signals.every((signal) => signal.aborted)).toBe(true);
    });

    it('resolves soon after a negated condition is met', async () => {
      const metAt = Date.now() + 150;
      const locator = new LateCheckingLocator(() => Date.now() < metAt);

      await dispatchExpect(locator, {
        method: 'toBeVisible',
        isNot: true,
        timeout: 5000,
      });

      expect(Date.now() - metAt).toBeLessThan(1000);
    });

    it('keeps the full-timeout failure report when the condition is never met', async () => {
      const locator = new LateCheckingLocator(() => false);

      await expect(
        dispatchExpect(locator, { method: 'toBeVisible', timeout: 300 }),
      ).rejects.toThrow('Expect "to.be.visible" with timeout 300ms');
    });
  });

  it('rejects unsupported expect matchers', async () => {
    const fakeLocator = new FakeLocator();
    await expect(
      dispatchPlaywrightBrowserRpc({
        runnerPage: new FakePage(fakeLocator) as any,
        request: createRequest({ kind: 'expect', method: 'toHaveFormValues' }),
        timeoutFallbackMs: 500,
      }),
    ).rejects.toThrow('Expect matcher not supported: toHaveFormValues');
  });

  it('forwards multi-select values, regex flags, negation, and timeout', async () => {
    const locator = new FakeLocator();
    await dispatchPlaywrightBrowserRpc({
      runnerPage: new FakePage(locator) as any,
      request: createRequest({
        kind: 'expect',
        method: 'toHaveValues',
        args: [
          [
            { type: 'string', value: 'typescript' },
            { type: 'regexp', source: '^RUST$', flags: 'i' },
          ],
        ],
        isNot: true,
        timeout: 25,
      }),
      timeoutFallbackMs: 500,
    });
    expect(locator.expectCalls).toMatchObject([
      {
        method: 'to.have.values',
        options: {
          isNot: true,
          timeout: 25,
          expectedText: [
            { string: 'typescript' },
            {
              regexSource: '^RUST$',
              regexFlags: 'i',
            },
          ],
        },
      },
    ]);
  });

  it('rejects malformed multi-select value arguments at the RPC boundary', async () => {
    const locator = new FakeLocator();
    for (const values of ['typescript', [123]]) {
      await expect(
        dispatchPlaywrightBrowserRpc({
          runnerPage: new FakePage(locator) as any,
          request: createRequest({
            kind: 'expect',
            method: 'toHaveValues',
            args: [values],
          }),
          timeoutFallbackMs: 500,
        }),
      ).rejects.toThrow(/toHaveValues expects/);
    }
    expect(locator.expectCalls).toHaveLength(0);
  });

  it('validates matcher arguments for toHaveCount', async () => {
    const fakeLocator = new FakeLocator();
    await expect(
      dispatchPlaywrightBrowserRpc({
        runnerPage: new FakePage(fakeLocator) as any,
        request: createRequest({
          kind: 'expect',
          method: 'toHaveCount',
          args: ['1'],
        }),
        timeoutFallbackMs: 500,
      }),
    ).rejects.toThrow('toHaveCount expects a number, got string');
  });

  it('validates matcher arguments for toHaveCSS', async () => {
    const fakeLocator = new FakeLocator();
    await expect(
      dispatchPlaywrightBrowserRpc({
        runnerPage: new FakePage(fakeLocator) as any,
        request: createRequest({
          kind: 'expect',
          method: 'toHaveCSS',
          args: ['', { type: 'string', value: 'red' }],
        }),
        timeoutFallbackMs: 500,
      }),
    ).rejects.toThrow('toHaveCSS expects a CSS property name');
  });

  it('routes config requests and rejects unknown config methods', async () => {
    await expect(
      dispatchPlaywrightBrowserRpc({
        request: createRequest({
          kind: 'config',
          method: 'unknownConfigMethod',
          args: [],
        }),
        timeoutFallbackMs: 500,
      }),
    ).rejects.toThrow('Unknown config method: unknownConfigMethod');
  });

  it('rejects requests missing testPath for locator/expect kinds', async () => {
    const fakeLocator = new FakeLocator();
    await expect(
      dispatchPlaywrightBrowserRpc({
        runnerPage: new FakePage(fakeLocator) as any,
        request: createRequest({ testPath: '' }),
        timeoutFallbackMs: 500,
      }),
    ).rejects.toThrow('Browser RPC request is missing testPath');
  });

  it('rejects unknown browser rpc kind', async () => {
    const fakeLocator = new FakeLocator();
    await expect(
      dispatchPlaywrightBrowserRpc({
        runnerPage: new FakePage(fakeLocator) as any,
        request: createRequest({ kind: 'unknown' as any }),
        timeoutFallbackMs: 500,
      }),
    ).rejects.toThrow('Unknown browser rpc kind: unknown');
  });

  it('dispatches invertible state matcher options to the matching Playwright expectation', async () => {
    for (const [method, args, expectedMethod] of [
      ['toBeVisible', [{ visible: false }], 'to.be.hidden'],
      ['toBeVisible', [{ visible: true }], 'to.be.visible'],
      ['toBeAttached', [{ attached: false }], 'to.be.detached'],
      ['toBeEnabled', [{ enabled: false }], 'to.be.disabled'],
      ['toBeEditable', [{ editable: false }], 'to.be.readonly'],
    ] as const) {
      const locator = new FakeLocator();
      await dispatchPlaywrightBrowserRpc({
        runnerPage: new FakePage(locator) as any,
        request: createRequest({ kind: 'expect', method, args: [...args] }),
        timeoutFallbackMs: 500,
      });
      expect(locator.expectCalls[0]?.method).toBe(expectedMethod);
    }
  });

  it('forwards toBeChecked checked and indeterminate options', async () => {
    const locator = new FakeLocator();
    await dispatchPlaywrightBrowserRpc({
      runnerPage: new FakePage(locator) as any,
      request: createRequest({
        kind: 'expect',
        method: 'toBeChecked',
        args: [{ checked: false }],
      }),
      timeoutFallbackMs: 500,
    });
    await dispatchPlaywrightBrowserRpc({
      runnerPage: new FakePage(locator) as any,
      request: createRequest({
        kind: 'expect',
        method: 'toBeChecked',
        args: [{ indeterminate: true }],
      }),
      timeoutFallbackMs: 500,
    });

    expect(locator.expectCalls[0]?.options.expectedValue).toEqual({
      checked: false,
    });
    expect(locator.expectCalls[1]?.options.expectedValue).toEqual({
      indeterminate: true,
    });
  });

  it('dispatches array text/class matchers and ignoreCase/useInnerText options', async () => {
    const locator = new FakeLocator();
    await dispatchPlaywrightBrowserRpc({
      runnerPage: new FakePage(locator) as any,
      request: createRequest({
        kind: 'expect',
        method: 'toHaveText',
        args: [
          [
            { type: 'string', value: 'One' },
            { type: 'regexp', source: '^Two$', flags: '' },
          ],
          { ignoreCase: true, useInnerText: true },
        ],
      }),
      timeoutFallbackMs: 500,
    });
    await dispatchPlaywrightBrowserRpc({
      runnerPage: new FakePage(locator) as any,
      request: createRequest({
        kind: 'expect',
        method: 'toContainText',
        args: [
          [{ type: 'string', value: 'hello' }],
          { ignoreCase: true, useInnerText: false },
        ],
      }),
      timeoutFallbackMs: 500,
    });
    await dispatchPlaywrightBrowserRpc({
      runnerPage: new FakePage(locator) as any,
      request: createRequest({
        kind: 'expect',
        method: 'toHaveClass',
        args: [[{ type: 'string', value: 'btn primary' }]],
      }),
      timeoutFallbackMs: 500,
    });
    await dispatchPlaywrightBrowserRpc({
      runnerPage: new FakePage(locator) as any,
      request: createRequest({
        kind: 'expect',
        method: 'toHaveAttribute',
        args: [
          'data-mode',
          { type: 'string', value: 'DARK' },
          { ignoreCase: true },
        ],
      }),
      timeoutFallbackMs: 500,
    });
    await dispatchPlaywrightBrowserRpc({
      runnerPage: new FakePage(locator) as any,
      request: createRequest({
        kind: 'expect',
        method: 'toHaveAccessibleName',
        args: [{ type: 'string', value: 'save' }, { ignoreCase: true }],
      }),
      timeoutFallbackMs: 500,
    });

    expect(locator.expectCalls[0]).toMatchObject({
      method: 'to.have.text.array',
      options: {
        useInnerText: true,
        expectedText: [
          { string: 'One', normalizeWhiteSpace: true, ignoreCase: true },
          {
            regexSource: '^Two$',
            regexFlags: '',
            normalizeWhiteSpace: true,
            ignoreCase: true,
          },
        ],
      },
    });
    expect(locator.expectCalls[1]).toMatchObject({
      method: 'to.contain.text.array',
      options: {
        useInnerText: false,
        expectedText: [
          {
            string: 'hello',
            matchSubstring: true,
            normalizeWhiteSpace: true,
            ignoreCase: true,
          },
        ],
      },
    });
    expect(locator.expectCalls[2]).toMatchObject({
      method: 'to.have.class.array',
      options: {
        expectedText: [{ string: 'btn primary' }],
      },
    });
    expect(locator.expectCalls[3]).toMatchObject({
      method: 'to.have.attribute.value',
      options: {
        expressionArg: 'data-mode',
        expectedText: [{ string: 'DARK', ignoreCase: true }],
      },
    });
    expect(locator.expectCalls[4]).toMatchObject({
      method: 'to.have.accessible.name',
      options: {
        expectedText: [
          { string: 'save', normalizeWhiteSpace: true, ignoreCase: true },
        ],
      },
    });
  });

  it('dispatches toContainClass for single strings and string arrays and rejects invalid inputs', async () => {
    const locator = new FakeLocator();
    await dispatchPlaywrightBrowserRpc({
      runnerPage: new FakePage(locator) as any,
      request: createRequest({
        kind: 'expect',
        method: 'toContainClass',
        args: ['active'],
      }),
      timeoutFallbackMs: 500,
    });
    await dispatchPlaywrightBrowserRpc({
      runnerPage: new FakePage(locator) as any,
      request: createRequest({
        kind: 'expect',
        method: 'toContainClass',
        args: [['btn', 'primary']],
      }),
      timeoutFallbackMs: 500,
    });

    expect(locator.expectCalls[0]).toMatchObject({
      method: 'to.contain.class',
      options: { expectedText: [{ string: 'active' }] },
    });
    expect(locator.expectCalls[1]).toMatchObject({
      method: 'to.contain.class.array',
      options: { expectedText: [{ string: 'btn' }, { string: 'primary' }] },
    });

    await expect(
      dispatchPlaywrightBrowserRpc({
        runnerPage: new FakePage(locator) as any,
        request: createRequest({
          kind: 'expect',
          method: 'toContainClass',
          args: [[123]],
        }),
        timeoutFallbackMs: 500,
      }),
    ).rejects.toThrow('toContainClass expects a string or an array of strings');
  });

  it('enforces projectRoot containment on locator.setInputFiles', async () => {
    const workspaceDir = await fs.mkdtemp(join(tmpdir(), 'rstest-input-'));
    const projectRoot = join(workspaceDir, 'app');
    const outsideDir = join(workspaceDir, 'outside');
    await fs.mkdir(projectRoot, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    onTestFinished(() => fs.rm(workspaceDir, { recursive: true, force: true }));

    const allowedFile = join(projectRoot, 'sample.txt');
    const outsideFile = join(outsideDir, 'secret.txt');
    const linkedOutsideDir = join(projectRoot, 'linked-outside');
    await fs.writeFile(allowedFile, 'ok', 'utf-8');
    await fs.writeFile(outsideFile, 'secret', 'utf-8');
    await fs.symlink(outsideDir, linkedOutsideDir, 'junction');

    const locator = new FakeLocator();
    const fakePage = new FakePage(locator);

    await dispatchPlaywrightBrowserRpc({
      runnerPage: fakePage as any,
      projectRoot,
      request: createRequest({
        kind: 'locator',
        method: 'setInputFiles',
        args: ['sample.txt'],
      }),
      timeoutFallbackMs: 500,
    });
    await dispatchPlaywrightBrowserRpc({
      runnerPage: fakePage as any,
      projectRoot,
      request: createRequest({
        kind: 'locator',
        method: 'setInputFiles',
        args: [[allowedFile]],
      }),
      timeoutFallbackMs: 500,
    });
    await dispatchPlaywrightBrowserRpc({
      runnerPage: fakePage as any,
      projectRoot,
      request: createRequest({
        kind: 'locator',
        method: 'setInputFiles',
        args: [[]],
      }),
      timeoutFallbackMs: 500,
    });

    const canonicalAllowed = await fs.realpath(allowedFile);
    expect(locator.actionCalls).toEqual([
      { method: 'setInputFiles', args: [canonicalAllowed, undefined] },
      { method: 'setInputFiles', args: [[canonicalAllowed], undefined] },
      { method: 'setInputFiles', args: [[], undefined] },
    ]);

    await expect(
      dispatchPlaywrightBrowserRpc({
        runnerPage: fakePage as any,
        projectRoot,
        request: createRequest({
          kind: 'locator',
          method: 'setInputFiles',
          args: ['../outside/secret.txt'],
        }),
        timeoutFallbackMs: 500,
      }),
    ).rejects.toThrow(/outside the allowed project root/);

    await expect(
      dispatchPlaywrightBrowserRpc({
        runnerPage: fakePage as any,
        projectRoot,
        request: createRequest({
          kind: 'locator',
          method: 'setInputFiles',
          args: [[allowedFile, outsideFile]],
        }),
        timeoutFallbackMs: 500,
      }),
    ).rejects.toThrow(/outside the allowed project root/);

    await expect(
      dispatchPlaywrightBrowserRpc({
        runnerPage: fakePage as any,
        projectRoot,
        request: createRequest({
          kind: 'locator',
          method: 'setInputFiles',
          args: [join(linkedOutsideDir, 'secret.txt')],
        }),
        timeoutFallbackMs: 500,
      }),
    ).rejects.toThrow(/outside the allowed project root/);

    await expect(
      dispatchPlaywrightBrowserRpc({
        runnerPage: fakePage as any,
        projectRoot,
        request: createRequest({
          kind: 'locator',
          method: 'setInputFiles',
          args: [
            { name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('a') },
          ],
        }),
        timeoutFallbackMs: 500,
      }),
    ).rejects.toThrow(TypeError);

    await expect(
      dispatchPlaywrightBrowserRpc({
        runnerPage: fakePage as any,
        request: createRequest({
          kind: 'locator',
          method: 'setInputFiles',
          args: ['sample.txt'],
        }),
        timeoutFallbackMs: 500,
      }),
    ).rejects.toThrow(/without a resolved project root/);
  });
});
