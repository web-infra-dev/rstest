import { expect, test } from '@rstest/core';
import {
  setImmediate,
  setTimeout,
  setInterval,
  clearImmediate,
  clearTimeout,
  clearInterval,
} from 'node:timers';
import { promisify } from 'node:util';
import {
  installGlobal,
  installObjectURLTracker,
  installTimerTracking,
  type NodeTimerPrimitives,
} from '../../../../src/runtime/worker/env/utils';

test('preserves custom promisify on tracked timers', async () => {
  const nodeTimers = {
    setImmediate,
    setTimeout,
    setInterval,
    clearImmediate,
    clearTimeout,
    clearInterval,
  };
  const testGlobal = {} as typeof globalThis;
  const cleanup = installTimerTracking(testGlobal, nodeTimers, {
    scope: 'file',
  });
  try {
    await expect(promisify(testGlobal.setImmediate)('immediate')).resolves.toBe(
      'immediate',
    );
    await expect(promisify(testGlobal.setTimeout)(0, 'timeout')).resolves.toBe(
      'timeout',
    );
  } finally {
    cleanup();
  }
});

test('cancels pending promisified timeout and immediate during file cleanup', async () => {
  const testGlobal = { Promise, Error } as typeof globalThis;
  const cleanup = installTimerTracking(
    testGlobal,
    {
      setImmediate,
      setTimeout,
      setInterval,
      clearImmediate,
      clearTimeout,
      clearInterval,
    },
    { scope: 'file' },
  );
  const results = Promise.allSettled([
    promisify(testGlobal.setTimeout)(30, 'timeout'),
    promisify(testGlobal.setImmediate)('immediate'),
  ]);

  cleanup();

  expect(await results).toEqual([
    {
      status: 'rejected',
      reason: expect.objectContaining({
        name: 'AbortError',
        code: 'ABORT_ERR',
      }),
    },
    {
      status: 'rejected',
      reason: expect.objectContaining({
        name: 'AbortError',
        code: 'ABORT_ERR',
      }),
    },
  ]);
});

test('preserves AbortSignal and ref options on promisified timers', async () => {
  const testGlobal = { Promise, Error } as typeof globalThis;
  const cleanup = installTimerTracking(
    testGlobal,
    {
      setImmediate,
      setTimeout,
      setInterval,
      clearImmediate,
      clearTimeout,
      clearInterval,
    },
    { scope: 'file' },
  );
  const controller = new AbortController();
  try {
    const timeout = promisify(testGlobal.setTimeout)(60_000, 'value', {
      signal: controller.signal,
      ref: false,
    });
    controller.abort();
    await expect(timeout).rejects.toMatchObject({
      name: 'AbortError',
      code: 'ABORT_ERR',
    });
    await expect(
      promisify(testGlobal.setImmediate)('value', {
        signal: controller.signal,
        ref: false,
      }),
    ).rejects.toMatchObject({ name: 'AbortError', code: 'ABORT_ERR' });
    await expect(
      promisify(testGlobal.setTimeout)(0, 'value', {
        ref: true,
      }),
    ).resolves.toBe('value');
  } finally {
    cleanup();
  }
});

test('should not record timers for a worker-scoped environment', () => {
  const cleared: unknown[] = [];
  const nodeTimers = {
    setImmediate: () => ({}) as NodeJS.Timeout,
    setTimeout: () => ({}) as NodeJS.Timeout,
    setInterval: () => ({}) as NodeJS.Timeout,
    clearImmediate: (timer: unknown) => cleared.push(timer),
    clearTimeout: (timer: unknown) => cleared.push(timer),
    clearInterval: (timer: unknown) => cleared.push(timer),
  } as unknown as NodeTimerPrimitives;
  const testGlobal = {} as typeof globalThis;

  const cleanup = installTimerTracking(testGlobal, nodeTimers, {
    scope: 'worker',
  });
  testGlobal.setTimeout(() => {}, 1000);
  testGlobal.setInterval(() => {}, 1000);
  testGlobal.setImmediate(() => {});
  cleanup();

  // Nothing to clear proves nothing was recorded — the worker-scoped
  // environment must not retain timers it will never tear down (#1644).
  expect(cleared).toEqual([]);
});

test('should clear pending immediate callbacks for a file-scoped environment', () => {
  const cleared: unknown[] = [];
  const nodeTimers = {
    setImmediate: () => ({ kind: 'immediate' }) as unknown as NodeJS.Timeout,
    setTimeout: () => ({ kind: 'timeout' }) as unknown as NodeJS.Timeout,
    setInterval: () => ({ kind: 'interval' }) as unknown as NodeJS.Timeout,
    clearImmediate: (timer: unknown) => cleared.push(timer),
    clearTimeout: (timer: unknown) => cleared.push(timer),
    clearInterval: (timer: unknown) => cleared.push(timer),
  } as unknown as NodeTimerPrimitives;
  const testGlobal = {} as typeof globalThis;

  const cleanup = installTimerTracking(testGlobal, nodeTimers, {
    scope: 'file',
  });
  const immediate = testGlobal.setImmediate(() => {});
  cleanup();

  expect(cleared).toEqual([immediate]);
});

const createTestURL = () => {
  const revoked: string[] = [];
  let nextId = 0;
  class TestURL extends URL {
    static override createObjectURL(_object: Blob | MediaSource): string {
      return `blob:test:${nextId++}`;
    }

    static override revokeObjectURL(url: string): void {
      revoked.push(url);
    }
  }
  return { TestURL, revoked };
};

test('should revoke remaining object URLs and restore methods', () => {
  const { TestURL, revoked } = createTestURL();
  const originalCreateObjectURL = TestURL.createObjectURL;
  const originalRevokeObjectURL = TestURL.revokeObjectURL;
  const cleanup = installObjectURLTracker(TestURL, { scope: 'file' });
  const revokedByUser = TestURL.createObjectURL(new Blob());
  const revokedByCleanup = TestURL.createObjectURL(new Blob());

  TestURL.revokeObjectURL(revokedByUser);
  cleanup();

  expect(revoked).toEqual([revokedByUser, revokedByCleanup]);
  expect(TestURL.createObjectURL).toBe(originalCreateObjectURL);
  expect(TestURL.revokeObjectURL).toBe(originalRevokeObjectURL);
});

test('should not track object URLs for a worker-scoped environment', () => {
  const { TestURL, revoked } = createTestURL();
  const originalCreateObjectURL = TestURL.createObjectURL;

  const cleanup = installObjectURLTracker(TestURL, { scope: 'worker' });
  TestURL.createObjectURL(new Blob());
  cleanup();

  // The methods are left unwrapped, so there is nothing to revoke — the
  // worker-scoped environment must not retain what it never tears down
  // (#1644).
  expect(TestURL.createObjectURL).toBe(originalCreateObjectURL);
  expect(revoked).toEqual([]);
});

test('captures every original global before overriding any of them', () => {
  class NodeEvent {}
  class DomEvent {}
  class DomMessageEvent {}
  const target: Record<string, unknown> = { Event: NodeEvent };
  // Node's web globals are lazy data properties: reading their descriptor
  // materializes the class, which extends whatever `Event` is at that moment.
  const testGlobal = new Proxy(target, {
    getOwnPropertyDescriptor(object, key) {
      if (key === 'MessageEvent' && !Object.hasOwn(object, key)) {
        object[key] = class extends (object.Event as typeof NodeEvent) {};
      }
      return Reflect.getOwnPropertyDescriptor(object, key);
    },
    has(object, key) {
      return key === 'MessageEvent' || Reflect.has(object, key);
    },
  });
  const win = { Event: DomEvent, MessageEvent: DomMessageEvent };

  const cleanup = installGlobal(testGlobal, win);
  try {
    expect(testGlobal.Event).toBe(DomEvent);
    expect(testGlobal.MessageEvent).toBe(DomMessageEvent);
  } finally {
    cleanup();
  }

  expect(testGlobal.Event).toBe(NodeEvent);
  expect(Object.getPrototypeOf(testGlobal.MessageEvent)).toBe(NodeEvent);
});

test('forwards global property writes to the underlying environment window', () => {
  const win: Record<string, unknown> = {
    innerWidth: 1024,
    matchMedia: (query: string) => ({
      matches:
        query === '(max-width: 767px)' && (win.innerWidth as number) <= 767,
    }),
  };
  const testGlobal: Record<string, unknown> = {};

  const cleanup = installGlobal(testGlobal, win);
  try {
    testGlobal.innerWidth = 390;
    expect(testGlobal.innerWidth).toBe(390);
    expect(win.innerWidth).toBe(390);
    expect(
      (testGlobal.matchMedia as (q: string) => { matches: boolean })(
        '(max-width: 767px)',
      ).matches,
    ).toBe(true);
  } finally {
    cleanup();
  }
});

test('allows overriding getter-only environment window properties without throwing', () => {
  const originalNavigator = { userAgent: 'default' };
  const customNavigator = { userAgent: 'custom' };
  const win = {};
  Object.defineProperty(win, 'navigator', {
    get: () => originalNavigator,
    configurable: true,
  });
  const testGlobal: Record<string, unknown> = {};

  const cleanup = installGlobal(testGlobal, win);
  try {
    expect(() => {
      testGlobal.navigator = customNavigator;
    }).not.toThrow();
    expect(testGlobal.navigator).toBe(customNavigator);
    expect((win as { navigator: unknown }).navigator).toBe(originalNavigator);
  } finally {
    cleanup();
  }
});

test('keeps lifecycle properties and non-string location mocks in overrides without mutating win', () => {
  const locationSets: unknown[] = [];
  const originalDocument = { nodeType: 9 };
  const originalCustomElements = { define: () => {} };
  const originalHappyDOM = { close: () => {} };
  const originalLocation = { href: 'https://example.org/' };
  const win: Record<string, unknown> = {
    closed: false,
    customElements: originalCustomElements,
    document: originalDocument,
    happyDOM: originalHappyDOM,
    length: 0,
  };
  Object.defineProperty(win, 'location', {
    get: () => originalLocation,
    set: (value: unknown) => {
      locationSets.push(value);
    },
    configurable: true,
  });
  const testGlobal: Record<string, unknown> = {};

  const cleanup = installGlobal(testGlobal, win);
  try {
    const mockLocation = { assign: () => {} };
    testGlobal.closed = true;
    testGlobal.customElements = undefined;
    testGlobal.document = { fake: true };
    testGlobal.happyDOM = undefined;
    testGlobal.length = 3;
    testGlobal.location = mockLocation;
    testGlobal.location = originalLocation;

    expect(testGlobal.closed).toBe(true);
    expect(testGlobal.customElements).toBeUndefined();
    expect(testGlobal.document).toEqual({ fake: true });
    expect(testGlobal.happyDOM).toBeUndefined();
    expect(testGlobal.length).toBe(3);
    expect(testGlobal.location).toBe(originalLocation);

    expect(win.closed).toBe(false);
    expect(win.customElements).toBe(originalCustomElements);
    expect(win.document).toBe(originalDocument);
    expect(win.happyDOM).toBe(originalHappyDOM);
    expect(win.length).toBe(0);
    expect(locationSets).toEqual([]);

    testGlobal.location = 'https://example.org/next';
    expect(locationSets).toEqual(['https://example.org/next']);
  } finally {
    cleanup();
  }
});
