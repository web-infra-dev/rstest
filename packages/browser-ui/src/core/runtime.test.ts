import { RSTEST_TOKEN_HEADER } from '@rstest/browser/protocol';
import { afterEach, describe, expect, it, rstest } from '@rstest/core';
import type { BrowserHostConfig } from '../types';
import { openInEditor } from '../utils';
import {
  createWebSocketUrl,
  getAllowedRunnerOrigins,
  resolveRunnerOrigin,
  toRunnerHostConfig,
} from './runtime';

const stubWindow = (url: string, options?: Partial<BrowserHostConfig>) => {
  const parsed = new URL(url);
  const postMessage = rstest.fn();
  const originalWindow = globalThis.window;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      location: {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        origin: parsed.origin,
      },
      parent: {
        postMessage,
      },
      __RSTEST_BROWSER_OPTIONS__: options,
    },
  });
  return {
    postMessage,
    restore: () => {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: originalWindow,
      });
    },
  };
};

describe('browser-ui runtime security helpers', () => {
  afterEach(() => {
    rstest.restoreAllMocks();
  });

  it('includes containerId and session token in WebSocket URLs', () => {
    const env = stubWindow('http://localhost:4000/');
    try {
      expect(createWebSocketUrl(51234)).toBe('ws://localhost:51234');
      expect(createWebSocketUrl(51234, 'default')).toBe(
        'ws://localhost:51234/?containerId=default',
      );
      expect(createWebSocketUrl(51234, 'default', 'secret-token')).toBe(
        'ws://localhost:51234/?containerId=default&token=secret-token',
      );
    } finally {
      env.restore();
    }
  });

  it('strips wsPort and wsToken before forwarding host config to runner iframes', () => {
    const containerConfig: BrowserHostConfig = {
      rootPath: '/repo',
      projects: [],
      snapshot: { updateSnapshot: 'none' },
      runnerUrl: 'http://localhost:4000',
      projectRunnerUrls: { app: 'http://localhost:4001' },
      wsPort: 51234,
      wsToken: 'secret-session-token',
      containerId: 'default',
    };

    const runnerConfig = toRunnerHostConfig(containerConfig);
    expect(runnerConfig.wsPort).toBeUndefined();
    expect(runnerConfig.wsToken).toBeUndefined();
    expect('wsPort' in runnerConfig).toBe(false);
    expect('wsToken' in runnerConfig).toBe(false);
    expect(runnerConfig.rootPath).toBe('/repo');
    expect(runnerConfig.runnerUrl).toBe('http://localhost:4000');
  });

  it('derives strict allowed runner origins from container and project runner URLs', () => {
    const env = stubWindow('http://127.0.0.1:4000/');
    try {
      const options = {
        runnerUrl: 'http://localhost:4000',
        projectRunnerUrls: {
          a: 'http://localhost:4001/runner.html',
          b: 'http://localhost:4002',
        },
      };
      const allowed = getAllowedRunnerOrigins(options);
      expect(allowed.has('http://127.0.0.1:4000')).toBe(true);
      expect(allowed.has('http://localhost:4000')).toBe(true);
      expect(allowed.has('http://localhost:4001')).toBe(true);
      expect(allowed.has('http://localhost:4002')).toBe(true);
      expect(allowed.has('https://evil.example')).toBe(false);

      expect(resolveRunnerOrigin(options, 'a')).toBe('http://localhost:4001');
      expect(resolveRunnerOrigin(options, undefined)).toBe(
        'http://localhost:4000',
      );
    } finally {
      env.restore();
    }
  });

  it('sends POST JSON body with container session token when invoking openInEditor', () => {
    const env = stubWindow('http://localhost:4000/', {
      wsToken: 'container-secret',
    });
    const fetchSpy = rstest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 204 }));
    try {
      openInEditor('/repo/tests/a.test.ts');
      expect(fetchSpy).toHaveBeenCalledWith('/__open-in-editor', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [RSTEST_TOKEN_HEADER]: 'container-secret',
        },
        body: JSON.stringify({ file: '/repo/tests/a.test.ts' }),
      });
      expect(env.postMessage).toHaveBeenCalledWith(
        { type: 'open-in-editor', payload: { file: '/repo/tests/a.test.ts' } },
        '*',
      );
    } finally {
      env.restore();
    }
  });
});
