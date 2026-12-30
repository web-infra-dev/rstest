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
