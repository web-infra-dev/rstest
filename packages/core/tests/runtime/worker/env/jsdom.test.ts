import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { runInContext } from 'node:vm';
import { promisify } from 'node:util';
import { expect, rs, test } from '@rstest/core';
import type { DOMWindow } from 'jsdom';
import { withTempDir } from '../../../helpers/tempDir';
import { loadTestEnvironmentModule } from '../../../../src/runtime/worker/env/testEnvironmentModule';
import {
  forwardVirtualConsole,
  setupEnvironment,
  setupVM,
} from '../../../../src/runtime/worker/env/jsdom';

const createTestGlobal = (): typeof globalThis =>
  ({
    clearInterval: globalThis.clearInterval,
    clearTimeout: globalThis.clearTimeout,
    console: globalThis.console,
    AbortController: globalThis.AbortController,
    AbortSignal: globalThis.AbortSignal,
    fetch: globalThis.fetch,
    setInterval: globalThis.setInterval,
    setTimeout: globalThis.setTimeout,
    URL: globalThis.URL,
    URLSearchParams: globalThis.URLSearchParams,
  }) as typeof globalThis;

const resolvedPath = createRequire(import.meta.url).resolve('jsdom');

const createBrokenBundle = (root: string) => {
  const bundlePath = join(root, 'bundle.mjs');
  writeFileSync(
    bundlePath,
    `
      export class VirtualConsole {}
      export class CookieJar {}
      export class JSDOM {
        constructor() { throw new Error('broken bundle'); }
      }
    `,
  );
  return {
    name: 'jsdom',
    packageName: 'jsdom',
    bundlePath,
    resolvedPath,
  } as const;
};

test('retries early construction once with the resolved jsdom and reuses it in later VM files', async () => {
  await withTempDir('rstest-jsdom-constructor-', async (root) => {
    const reference = createBrokenBundle(root);
    const { bundlePath } = reference;
    const onFallback = rs.fn();
    const beforeParse = rs.fn();
    for (let i = 0; i < 2; i++) {
      const loaded = await loadTestEnvironmentModule(reference, onFallback);
      if (loaded?.name !== 'jsdom') {
        throw new Error('Expected the jsdom dependency.');
      }
      const { context, teardown } = await setupVM(
        { beforeParse, html: '<p>ok</p>' },
        { scope: 'file' },
        loaded,
      );
      try {
        expect(runInContext('document.body.textContent', context)).toBe('ok');
        expect(beforeParse).toHaveBeenCalledTimes(i + 1);
      } finally {
        teardown();
      }
    }
    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(onFallback).toHaveBeenCalledWith({
      packageName: 'jsdom',
      bundlePath,
      resolvedPath,
      reason: 'Error: broken bundle',
    });
  });
});

test('does not replace the cached bundle if native construction also fails', async () => {
  await withTempDir('rstest-jsdom-invalid-options-', async (root) => {
    const reference = createBrokenBundle(root);
    const loaded = await loadTestEnvironmentModule(reference);
    if (loaded?.name !== 'jsdom') {
      throw new Error('Expected the jsdom dependency.');
    }
    const beforeParse = rs.fn();
    await expect(
      setupVM({ beforeParse, url: 'invalid url' }, { scope: 'file' }, loaded),
    ).rejects.toThrow(/invalid url/i);
    expect(beforeParse).not.toHaveBeenCalled();
    expect(await loadTestEnvironmentModule(reference)).toBe(loaded);
  });
});

test.for(['during', 'after'])(
  'does not retry an error %s beforeParse',
  async (stage) => {
    const jsdom = await import('jsdom');
    const failure = new Error('user initialization failed');
    const beforeParse = rs.fn((window: DOMWindow) => {
      if (stage === 'during') {
        window.close();
        throw failure;
      }
    });
    class FailingJSDOM extends jsdom.JSDOM {
      constructor(...args: ConstructorParameters<typeof jsdom.JSDOM>) {
        super(...args);
        this.window.close();
        throw failure;
      }
    }
    const retryWithNative = rs.fn(async () => {
      throw new Error('Unexpected retry');
    });
    await expect(
      setupEnvironment(
        createTestGlobal(),
        { beforeParse },
        { scope: 'file' },
        {
          module: { ...jsdom, JSDOM: FailingJSDOM },
          resolvedPath,
          retryWithNative,
        },
      ),
    ).rejects.toBe(failure);
    expect(beforeParse).toHaveBeenCalledTimes(1);
    expect(retryWithNative).not.toHaveBeenCalled();
  },
);

test('bridges Node AbortSignal to jsdom event listeners', async () => {
  const testGlobal = createTestGlobal();
  let JSDOMAbortController!: typeof AbortController;
  let eventTargetPrototype!: EventTarget;
  let originalAddEventListener!: EventTarget['addEventListener'];
  const { teardown } = await setupEnvironment(
    testGlobal,
    {
      beforeParse(window: DOMWindow) {
        JSDOMAbortController = window.AbortController;
        eventTargetPrototype = window.EventTarget.prototype;
        originalAddEventListener = eventTargetPrototype.addEventListener;
      },
    },
    { scope: 'file' },
  );

  try {
    expect(testGlobal.AbortController).toBe(globalThis.AbortController);
    expect(eventTargetPrototype.addEventListener).not.toBe(
      originalAddEventListener,
    );

    for (const controller of [
      new testGlobal.AbortController(),
      new JSDOMAbortController(),
    ]) {
      let calls = 0;
      const type = 'rstest-abort-signal';
      testGlobal.document.addEventListener(type, () => calls++, {
        signal: controller.signal,
      });
      testGlobal.document.dispatchEvent(new testGlobal.Event(type));
      expect(calls).toBe(1);

      controller.abort();
      testGlobal.document.dispatchEvent(new testGlobal.Event(type));
      expect(calls).toBe(1);
    }

    const abortedController = new testGlobal.AbortController();
    abortedController.abort();
    let calls = 0;
    const type = 'rstest-aborted-signal';
    testGlobal.document.addEventListener(type, () => calls++, {
      signal: abortedController.signal,
    });
    testGlobal.document.dispatchEvent(new testGlobal.Event(type));
    expect(calls).toBe(0);

    const syntheticController = new testGlobal.AbortController();
    syntheticController.signal.addEventListener('abort', (event) =>
      event.stopImmediatePropagation(),
    );
    let syntheticCalls = 0;
    const syntheticType = 'rstest-synthetic-abort-event';
    testGlobal.document.addEventListener(
      syntheticType,
      () => syntheticCalls++,
      { signal: syntheticController.signal },
    );
    syntheticController.signal.dispatchEvent(new Event('abort'));
    testGlobal.document.dispatchEvent(new testGlobal.Event(syntheticType));
    expect(syntheticCalls).toBe(1);

    syntheticController.abort();
    testGlobal.document.dispatchEvent(new testGlobal.Event(syntheticType));
    expect(syntheticCalls).toBe(1);
  } finally {
    await teardown(testGlobal);
  }

  expect(eventTargetPrototype.addEventListener).toBe(originalAddEventListener);
});

test('forwards the console with the pre-v27 jsdom API', () => {
  const forwarded: Console[] = [];

  forwardVirtualConsole(
    {
      sendTo(console) {
        forwarded.push(console);
      },
    },
    console,
  );

  expect(forwarded).toEqual([console]);
});

test('forwards the console with the jsdom v27+ API', () => {
  const forwarded: Console[] = [];

  forwardVirtualConsole(
    {
      forwardTo(console) {
        forwarded.push(console);
      },
    },
    console,
  );

  expect(forwarded).toEqual([console]);
});

test('does not drop VM console events during JSDOM initialization', async () => {
  const calls: unknown[][] = [];
  const { teardown } = await setupVM(
    {
      html: '<script>console.warn("during initialization")</script>',
      beforeParse(window: DOMWindow) {
        window.console.warn = (...args: unknown[]) => calls.push(args);
      },
    },
    { scope: 'file' },
  );

  try {
    expect(calls).toEqual([['during initialization']]);
  } finally {
    teardown();
  }
});

test('forwards deferred VM console events to the configured target', async () => {
  const calls: unknown[][] = [];
  const { setVirtualConsoleTarget, teardown } = await setupVM(
    {
      console: true,
      html: '<script>console.warn("during initialization")</script>',
    },
    { scope: 'file' },
  );

  try {
    setVirtualConsoleTarget({
      warn: (...args: unknown[]) => calls.push(args),
    } as unknown as Console);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(calls).toEqual([['during initialization']]);
  } finally {
    teardown();
  }
});

test('bridges Node AbortSignal to VM JSDOM event listeners', async () => {
  let JSDOMAbortController!: typeof AbortController;
  const { context, teardown } = await setupVM(
    {
      beforeParse(window: DOMWindow) {
        JSDOMAbortController = window.AbortController;
      },
    },
    { scope: 'file' },
  );
  const vmGlobal = runInContext('globalThis', context) as typeof globalThis;

  try {
    for (const controller of [
      new vmGlobal.AbortController(),
      new JSDOMAbortController(),
    ]) {
      let calls = 0;
      vmGlobal.document.addEventListener(
        'rstest-vm-abort-signal',
        () => calls++,
        { signal: controller.signal },
      );
      vmGlobal.document.dispatchEvent(
        new vmGlobal.Event('rstest-vm-abort-signal'),
      );
      expect(calls).toBe(1);

      controller.abort();
      vmGlobal.document.dispatchEvent(
        new vmGlobal.Event('rstest-vm-abort-signal'),
      );
      expect(calls).toBe(1);
    }
  } finally {
    teardown();
  }
});

test('accepts VM global abort signals in Node Request and fetch', async () => {
  const { context, teardown } = await setupVM({}, { scope: 'file' });
  const vmGlobal: typeof globalThis = runInContext('globalThis', context);

  try {
    expect(vmGlobal.AbortController).toBe(AbortController);
    expect(vmGlobal.AbortSignal).toBe(AbortSignal);

    const controller = new vmGlobal.AbortController();
    const request = new Request('http://127.0.0.1:1/', {
      signal: controller.signal,
    });
    const reason = new Error('VM request cancelled');
    controller.abort(reason);

    expect(request.signal.aborted).toBe(true);
    expect(request.signal.reason).toBe(reason);
    await expect(fetch(request)).rejects.toHaveProperty(
      'message',
      reason.message,
    );
  } finally {
    teardown();
  }
});

test('clears pending Node timers during jsdom teardown', async () => {
  const testGlobal = createTestGlobal();
  const nativeTimers = {
    clearInterval: testGlobal.clearInterval,
    clearTimeout: testGlobal.clearTimeout,
    setInterval: testGlobal.setInterval,
    setTimeout: testGlobal.setTimeout,
  };
  const clearedTimeouts: unknown[] = [];
  const clearedIntervals: unknown[] = [];
  testGlobal.clearTimeout = ((timer: NodeJS.Timeout) => {
    clearedTimeouts.push(timer);
    nativeTimers.clearTimeout(timer);
  }) as typeof clearTimeout;
  testGlobal.clearInterval = ((timer: NodeJS.Timeout) => {
    clearedIntervals.push(timer);
    nativeTimers.clearInterval(timer);
  }) as typeof clearInterval;
  const { teardown } = await setupEnvironment(
    testGlobal,
    {},
    { scope: 'file' },
  );
  const timeout = testGlobal.setTimeout(() => {}, 60_000);
  const interval = testGlobal.setInterval(() => {}, 60_000);
  let tornDown = false;

  try {
    expect(timeout).toBeInstanceOf(Object);
    expect(timeout.refresh).toBeTypeOf('function');
    expect(interval).toBeInstanceOf(Object);
    await expect(promisify(testGlobal.setTimeout)(0, 'value')).resolves.toBe(
      'value',
    );
    const cancelled = expect(
      promisify(testGlobal.setTimeout)(60_000),
    ).rejects.toMatchObject({
      name: 'AbortError',
      code: 'ABORT_ERR',
    });

    await teardown(testGlobal);
    tornDown = true;
    await cancelled;

    expect(clearedTimeouts).toEqual([timeout]);
    expect(clearedIntervals).toEqual([interval]);
    expect(testGlobal.setTimeout).toBe(nativeTimers.setTimeout);
    expect(testGlobal.setInterval).toBe(nativeTimers.setInterval);
  } finally {
    nativeTimers.clearTimeout(timeout);
    nativeTimers.clearInterval(interval);
    if (!tornDown) {
      await teardown(testGlobal);
    }
  }
});

test('should preserve URL customizations from beforeParse', async () => {
  const testGlobal = { console, URL, URLSearchParams } as typeof globalThis;
  const originalURL = testGlobal.URL;
  const { teardown } = await setupEnvironment(
    testGlobal,
    {
      beforeParse(window: DOMWindow) {
        const OriginalURL = window.URL as typeof URL;
        class CustomURL extends OriginalURL {}
        Object.defineProperty(CustomURL, 'beforeParseMarker', { value: true });
        window.URL = CustomURL;
      },
    },
    { scope: 'file' },
  );

  try {
    expect(
      (testGlobal.URL as typeof URL & { beforeParseMarker: boolean })
        .beforeParseMarker,
    ).toBe(true);
    expect(
      new testGlobal.URL('https://example.test/?key=value').searchParams,
    ).toBeInstanceOf(testGlobal.URLSearchParams);

    const objectURL = testGlobal.URL.createObjectURL(
      new testGlobal.Blob(['blob']),
    );
    expect(objectURL).toMatch(/^blob:/);
    testGlobal.URL.revokeObjectURL(objectURL);
  } finally {
    await teardown(testGlobal);
  }

  expect(testGlobal.URL).toBe(originalURL);
});

test('teardown calls the original jsdom close even when window.close is overwritten', async () => {
  const testGlobal = { console, URL, URLSearchParams } as typeof globalThis & {
    close?: () => void;
  };
  let originalCloseCalled = false;
  let innerWindow: DOMWindow | undefined;
  const { teardown } = await setupEnvironment(
    testGlobal,
    {
      beforeParse(window: DOMWindow) {
        innerWindow = window;
        const originalClose = window.close.bind(window);
        window.close = () => {
          originalCloseCalled = true;
          originalClose();
        };
      },
    },
    { scope: 'file' },
  );

  const mockClose = rs.fn(() => {
    throw new Error('mock close should not run during teardown');
  });
  testGlobal.close = mockClose;

  await teardown(testGlobal);

  expect(originalCloseCalled).toBe(true);
  expect(mockClose).not.toHaveBeenCalled();
  expect(innerWindow?.close).toBe(mockClose);
});

test('VM teardown calls the original jsdom close even when window.close is overwritten', async () => {
  let originalCloseCalled = false;
  let innerWindow: DOMWindow | undefined;
  const { context, teardown } = await setupVM(
    {
      beforeParse(window: DOMWindow) {
        innerWindow = window;
        const originalClose = window.close.bind(window);
        window.close = () => {
          originalCloseCalled = true;
          originalClose();
        };
      },
    },
    { scope: 'file' },
  );

  const mockClose = rs.fn(() => {
    throw new Error('mock close should not run during teardown');
  });
  const vmGlobal = runInContext('globalThis', context) as typeof globalThis & {
    close?: () => void;
  };
  vmGlobal.close = mockClose;

  teardown();

  expect(originalCloseCalled).toBe(true);
  expect(mockClose).not.toHaveBeenCalled();
  expect(innerWindow?.close).toBe(mockClose);
});

test('keeps jsdom location mocks and window.length overrides out of underlying window navigation and teardown', async () => {
  const consoleError = rs.fn();
  const testGlobal = {
    console: { ...console, error: consoleError },
    URL,
    URLSearchParams,
  } as unknown as typeof globalThis & { length?: number };
  const { teardown } = await setupEnvironment(
    testGlobal,
    { console: true, url: 'https://example.org/app/' },
    { scope: 'file' },
  );

  try {
    const saved = testGlobal.location;
    const mockLocation = { assign: () => {} } as unknown as Location;
    testGlobal.location = mockLocation;
    expect(testGlobal.location).toBe(mockLocation);

    testGlobal.location = saved;
    expect(testGlobal.location).toBe(saved);
    expect(testGlobal.location.href).toBe('https://example.org/app/');
    expect(consoleError).not.toHaveBeenCalled();

    testGlobal.length = 2;
    expect(testGlobal.length).toBe(2);
  } finally {
    await teardown(testGlobal);
  }
});
