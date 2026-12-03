import { afterEach, describe, expect, it, rstest } from '@rstest/core';
import { openInEditor } from '../utils';
import { createWebSocketUrl } from './runtime';

const originalWindow = globalThis.window;
const originalFetch = globalThis.fetch;

afterEach(() => {
  if (originalWindow === undefined) {
    Reflect.deleteProperty(globalThis, 'window');
  } else {
    globalThis.window = originalWindow;
  }
  globalThis.fetch = originalFetch;
});

describe('browser-ui runtime security helpers', () => {
  it('includes containerId and token on the WebSocket URL', () => {
    globalThis.window = {
      location: { protocol: 'http:', hostname: 'localhost' },
    } as unknown as Window & typeof globalThis;

    expect(createWebSocketUrl(4321, 'proj-1', 'secret-token')).toBe(
      'ws://localhost:4321/?containerId=proj-1&token=secret-token',
    );
  });

  it('posts /__open-in-editor with X-Rstest-Token and keeps token out of postMessage', async () => {
    const fetchMock = rstest.fn(
      async () => new Response(null, { status: 204 }),
    );
    const postMessageMock = rstest.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    globalThis.window = {
      __RSTEST_BROWSER_OPTIONS__: { wsToken: 'header-secret' },
      parent: { postMessage: postMessageMock },
    } as unknown as Window & typeof globalThis;

    await openInEditor('tests/sample.test.ts:12:4');

    expect(fetchMock).toHaveBeenCalledWith('/__open-in-editor', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Rstest-Token': 'header-secret',
      },
      body: JSON.stringify({ file: 'tests/sample.test.ts:12:4' }),
    });
    expect(postMessageMock).toHaveBeenCalledWith(
      {
        type: 'open-in-editor',
        payload: { file: 'tests/sample.test.ts:12:4' },
      },
      '*',
    );
  });
});
