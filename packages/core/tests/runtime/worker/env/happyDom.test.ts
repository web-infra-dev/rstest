import { runInContext } from 'node:vm';
import { expect, test } from '@rstest/core';
import {
  setupEnvironment,
  setupVM,
} from '../../../../src/runtime/worker/env/happyDom';

test('keeps Happy DOM VM contexts on their own intrinsic constructors', async () => {
  const first = await setupVM({}, { scope: 'file' });
  const intrinsicKey = '__rstestHappyDOMIntrinsic__';

  try {
    const firstGlobal = runInContext(
      'globalThis',
      first.context,
    ) as typeof globalThis;
    const isVmUint8Array = runInContext(
      '(value) => value instanceof Uint8Array',
      first.context,
    ) as (value: unknown) => boolean;

    expect(firstGlobal.Uint8Array).not.toBe(Uint8Array);
    expect(isVmUint8Array(new firstGlobal.Uint8Array())).toBe(true);
    runInContext(`Uint8Array.prototype.${intrinsicKey} = true`, first.context);
  } finally {
    await first.teardown();
  }

  const second = await setupVM({}, { scope: 'file' });
  try {
    expect(
      runInContext(`Uint8Array.prototype.${intrinsicKey}`, second.context),
    ).toBeUndefined();
  } finally {
    await second.teardown();
  }
});

test('disconnects the Happy DOM document when a VM is torn down', async () => {
  const { context, teardown } = await setupVM({}, { scope: 'file' });
  const root: HTMLElement = runInContext('document.documentElement', context);
  expect(root.isConnected).toBe(true);
  await teardown();
  expect(root.isConnected).toBe(false);
});

test('passes Node Headers to Happy DOM without replacing the global', async () => {
  const testGlobal = { Headers } as typeof globalThis;
  const { teardown } = await setupEnvironment(
    testGlobal,
    {},
    { scope: 'file' },
  );

  try {
    expect(testGlobal.Headers).toBe(Headers);

    const headers = new Headers({ 'x-rstest': 'value' });
    const response = new testGlobal.Response(null, { headers });

    expect(response.headers.get('x-rstest')).toBe('value');
  } finally {
    await teardown(testGlobal);
  }
});

test('falls back to Happy DOM Headers when Node does not provide them', async () => {
  const testGlobal = {} as typeof globalThis;
  const { teardown } = await setupEnvironment(
    testGlobal,
    {},
    { scope: 'file' },
  );

  try {
    const headers = new testGlobal.Headers({ 'x-rstest': 'value' });
    const response = new testGlobal.Response(null, { headers });

    expect(response.headers.get('x-rstest')).toBe('value');
  } finally {
    await teardown(testGlobal);
  }
});

test('teardown disconnects the original Happy DOM document when lifecycle globals are overwritten', async () => {
  const testGlobal = {} as typeof globalThis & {
    closed?: boolean;
    happyDOM?: { close: () => void; waitUntilComplete: () => Promise<void> };
  };
  const { teardown } = await setupEnvironment(
    testGlobal,
    {},
    { scope: 'file' },
  );

  const originalDocument = testGlobal.document;
  const root = originalDocument.documentElement;
  const waitUntilComplete = testGlobal.happyDOM!.waitUntilComplete.bind(
    testGlobal.happyDOM,
  );
  expect(root.isConnected).toBe(true);

  const fakeDocument = { fake: true } as unknown as Document;
  testGlobal.happyDOM!.close = () => {
    throw new Error('overwritten happyDOM.close should not run');
  };
  testGlobal.happyDOM = undefined;
  testGlobal.document = fakeDocument;
  (testGlobal as unknown as { customElements?: unknown }).customElements =
    undefined;
  testGlobal.closed = true;
  expect(testGlobal.document).toBe(fakeDocument);
  expect(testGlobal.customElements).toBeUndefined();
  expect(testGlobal.closed).toBe(true);

  await waitUntilComplete();
  expect(originalDocument.readyState).toBe('complete');

  await teardown(testGlobal);
  expect(root.isConnected).toBe(false);
  expect('document' in testGlobal).toBe(false);
});

test('VM teardown disconnects the original Happy DOM document when lifecycle globals are overwritten', async () => {
  const { context, teardown } = await setupVM({}, { scope: 'file' });
  const originalDocument: Document = runInContext('document', context);
  const root = originalDocument.documentElement;
  const waitUntilComplete: () => Promise<void> = runInContext(
    'happyDOM.waitUntilComplete.bind(happyDOM)',
    context,
  );
  expect(root.isConnected).toBe(true);

  runInContext(
    `
      globalThis.happyDOM.close = () => {
        throw new Error('overwritten happyDOM.close should not run');
      };
      globalThis.happyDOM = undefined;
      globalThis.document = { fake: true };
      globalThis.customElements = undefined;
      globalThis.closed = true;
    `,
    context,
  );
  expect(runInContext('document.fake', context)).toBe(true);
  expect(runInContext('customElements', context)).toBeUndefined();
  expect(runInContext('closed', context)).toBe(true);

  await waitUntilComplete();
  expect(originalDocument.readyState).toBe('complete');

  await teardown();
  expect(root.isConnected).toBe(false);
});

test('preserves the original Happy DOM URL when mocking and restoring window.location', async () => {
  const testGlobal = {} as typeof globalThis;
  const { teardown } = await setupEnvironment(
    testGlobal,
    { url: 'https://example.org/app/' },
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

    testGlobal.location = 'https://example.org/next' as unknown as Location;
    expect(testGlobal.document.location.href).toBe('https://example.org/next');
  } finally {
    await teardown(testGlobal);
  }
});

test('preserves the original Happy DOM VM URL when mocking and restoring window.location', async () => {
  const { context, teardown } = await setupVM(
    { url: 'https://example.org/app/' },
    { scope: 'file' },
  );

  try {
    const result = runInContext(
      `
        const saved = window.location;
        const mockLocation = { assign() {} };
        window.location = mockLocation;
        const mockedMatches = window.location === mockLocation;
        window.location = saved;
        const restoredHref = window.location.href;
        window.location = 'https://example.org/next';
        ({ mockedMatches, restoredHref, navigatedHref: document.location.href });
      `,
      context,
    ) as {
      mockedMatches: boolean;
      restoredHref: string;
      navigatedHref: string;
    };

    expect(result).toEqual({
      mockedMatches: true,
      restoredHref: 'https://example.org/app/',
      navigatedHref: 'https://example.org/next',
    });
  } finally {
    await teardown();
  }
});
