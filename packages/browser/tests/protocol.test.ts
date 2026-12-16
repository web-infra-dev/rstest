import { describe, expect, it } from '@rstest/core';
import type {
  BrowserClientMessage,
  BrowserDispatchRequest,
  BrowserDispatchResponse,
  BrowserHostConfig,
  BrowserProjectRuntime,
} from '../src/protocol';
import {
  DISPATCH_METHOD_RPC,
  DISPATCH_NAMESPACE_BROWSER,
  DISPATCH_NAMESPACE_COMMANDS,
  DISPATCH_NAMESPACE_RUNNER,
  DISPATCH_NAMESPACE_SNAPSHOT,
  toWireRow,
  validateBrowserRpcRequest,
} from '../src/protocol';

describe('dispatch namespace wire values', () => {
  // The host registrations (dispatchCapabilities, hostController), the router
  // Map keys, and the client producers all reference these constants. Pin the
  // wire values so a rename of any identifier cannot silently change the bytes.
  it('pins the namespace and method wire strings', () => {
    expect(DISPATCH_NAMESPACE_RUNNER).toBe('runner');
    expect(DISPATCH_NAMESPACE_BROWSER).toBe('browser');
    expect(DISPATCH_NAMESPACE_COMMANDS).toBe('commands');
    expect(DISPATCH_NAMESPACE_SNAPSHOT).toBe('snapshot');
    expect(DISPATCH_METHOD_RPC).toBe('rpc');
  });
});

describe('browser protocol types', () => {
  describe('BrowserProjectRuntime', () => {
    it('should accept valid project runtime with minimal config', () => {
      const runtime: BrowserProjectRuntime = {
        name: 'default',
        browserName: 'chromium',
        instanceName: 'chromium',
        reportedName: 'default',
        headless: true,
        environmentName: 'browser',
        projectRoot: '/root',
        hasSetupFiles: false,
        screenshotFailures: true,
        providerOptions: {},
        launchKey: '[playwright,chromium]',
        runtimeConfig: {} as BrowserProjectRuntime['runtimeConfig'],
      };

      expect(runtime.name).toBe('default');
      expect(runtime.environmentName).toBe('browser');
    });

    it('strips host-only commands when projecting to wire row', () => {
      const runtime: BrowserProjectRuntime = {
        name: 'default',
        browserName: 'chromium',
        instanceName: 'chromium',
        reportedName: 'default',
        headless: true,
        environmentName: 'browser',
        projectRoot: '/root',
        hasSetupFiles: false,
        screenshotFailures: true,
        providerOptions: {},
        commands: {
          ping: () => 'pong',
        },
        launchKey: '[playwright,chromium]',
        runtimeConfig: {} as BrowserProjectRuntime['runtimeConfig'],
      };

      const wire = toWireRow(runtime);
      expect('commands' in wire).toBe(false);
      expect('providerOptions' in wire).toBe(false);
    });
  });

  describe('BrowserHostConfig', () => {
    it('should accept valid host config', () => {
      const config: BrowserHostConfig = {
        rootPath: '/root',
        projects: [],
        snapshot: {
          updateSnapshot: 'none',
        },
      };

      expect(config.rootPath).toBe('/root');
      expect(config.snapshot.updateSnapshot).toBe('none');
    });

    it('should accept optional fields', () => {
      const config: BrowserHostConfig = {
        rootPath: '/root',
        projects: [],
        snapshot: {
          updateSnapshot: 'all',
        },
        testFile: '/root/test.ts',
        runnerUrl: 'http://localhost:3000',
        wsPort: 3001,
        mode: 'run',
        debug: true,
      };

      expect(config.testFile).toBe('/root/test.ts');
      expect(config.runnerUrl).toBe('http://localhost:3000');
      expect(config.wsPort).toBe(3001);
      expect(config.mode).toBe('run');
      expect(config.debug).toBe(true);
    });
  });

  describe('BrowserClientMessage', () => {
    it('should accept ready message', () => {
      const msg: BrowserClientMessage = { type: 'ready' };
      expect(msg.type).toBe('ready');
    });

    it('should accept file-start message', () => {
      const msg: BrowserClientMessage = {
        type: 'file-start',
        payload: { testPath: '/test.ts', projectName: 'default' },
      };
      expect(msg.type).toBe('file-start');
      if (msg.type === 'file-start') {
        expect(msg.payload.testPath).toBe('/test.ts');
      }
    });

    it('should accept log message', () => {
      const msg: BrowserClientMessage = {
        type: 'log',
        payload: {
          level: 'log',
          content: 'test log',
          testPath: '/test.ts',
          projectName: 'default',
          type: 'stdout',
        },
      };
      expect(msg.type).toBe('log');
      if (msg.type === 'log') {
        expect(msg.payload.level).toBe('log');
        expect(msg.payload.content).toBe('test log');
      }
    });

    it('should accept fatal message', () => {
      const msg: BrowserClientMessage = {
        type: 'fatal',
        payload: { message: 'error', stack: 'stack trace' },
      };
      expect(msg.type).toBe('fatal');
      if (msg.type === 'fatal') {
        expect(msg.payload.message).toBe('error');
      }
    });

    it('should accept complete message', () => {
      const msg: BrowserClientMessage = { type: 'complete' };
      expect(msg.type).toBe('complete');
    });

    it('should accept collect-result message', () => {
      const msg: BrowserClientMessage = {
        type: 'collect-result',
        payload: { testPath: '/test.ts', project: 'default', tests: [] },
      };
      expect(msg.type).toBe('collect-result');
    });

    it('should accept collect-complete message', () => {
      const msg: BrowserClientMessage = { type: 'collect-complete' };
      expect(msg.type).toBe('collect-complete');
    });
  });

  describe('BrowserDispatch envelope', () => {
    it('should accept dispatch request', () => {
      const request: BrowserDispatchRequest = {
        requestId: 'req-1',
        namespace: 'runner',
        method: 'file-start',
        args: { testPath: '/test.ts', projectName: 'default' },
        runToken: 1,
        target: { testFile: '/test.ts', sessionId: 'session-1' },
      };

      expect(request.namespace).toBe('runner');
      expect(request.method).toBe('file-start');
    });

    it('should accept dispatch response', () => {
      const response: BrowserDispatchResponse = {
        requestId: 'req-1',
        runToken: 1,
        result: { ok: true },
      };

      expect(response.requestId).toBe('req-1');
      expect(response.result).toEqual({ ok: true });
    });
  });

  describe('validateBrowserRpcRequest', () => {
    it('accepts a valid browser RPC request payload', () => {
      const request = validateBrowserRpcRequest({
        id: 'rpc-1',
        testPath: '/tests/example.test.ts',
        projectName: 'default',
        runId: 'run-1',
        kind: 'locator',
        locator: { steps: [] },
        method: 'click',
        args: [],
      });

      expect(request.kind).toBe('locator');
      expect(request.method).toBe('click');
    });

    it('accepts optional instanceName and rejects non-string values', () => {
      const request = validateBrowserRpcRequest({
        id: 'rpc-instance',
        testPath: '/tests/example.test.ts',
        projectName: 'default',
        instanceName: 'mobile',
        kind: 'screenshot',
        locator: { steps: [] },
        method: 'capture',
        args: [],
      });
      expect(request.instanceName).toBe('mobile');

      expect(() =>
        validateBrowserRpcRequest({
          id: 'rpc-instance-bad',
          testPath: '/tests/example.test.ts',
          projectName: 'default',
          instanceName: 123,
          kind: 'screenshot',
          locator: { steps: [] },
          method: 'capture',
          args: [],
        }),
      ).toThrow('Invalid browser RPC request: instanceName must be a string');
    });

    it('accepts keyboard RPC requests', () => {
      const request = validateBrowserRpcRequest({
        id: 'rpc-keyboard',
        testPath: '/tests/example.test.ts',
        projectName: 'default',
        runId: 'run-1',
        kind: 'keyboard',
        locator: { steps: [] },
        method: 'press',
        args: ['Tab'],
      });
      expect(request.kind).toBe('keyboard');
      expect(request.args).toEqual(['Tab']);
    });

    it('throws when payload shape is invalid', () => {
      expect(() => validateBrowserRpcRequest(null)).toThrow(
        'Invalid browser RPC request: payload must be an object',
      );
    });

    it('throws on unsupported kind', () => {
      expect(() =>
        validateBrowserRpcRequest({
          id: 'rpc-1',
          testPath: '/tests/example.test.ts',
          projectName: 'default',
          runId: 'run-1',
          kind: 'snapshot',
          locator: { steps: [] },
          method: 'click',
          args: [],
        }),
      ).toThrow('Invalid browser RPC request: unsupported kind "snapshot"');
    });

    it('throws when locator.steps is not an array', () => {
      expect(() =>
        validateBrowserRpcRequest({
          id: 'rpc-1',
          testPath: '/tests/example.test.ts',
          projectName: 'default',
          runId: 'run-1',
          kind: 'expect',
          locator: { steps: 'invalid' },
          method: 'toBeVisible',
          args: [],
        }),
      ).toThrow('Invalid browser RPC request: locator.steps must be an array');
    });
  });
});
