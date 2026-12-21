import {
  browserIgnoredRuntimeConfigKeys,
  browserStrippedRuntimeConfigKeys,
  type CapabilityStatus,
  executorCapabilities,
} from '../../src/core/execution/executorCapabilities';
import { projectRuntimeConfig } from '../../src/core/execution/runtimeConfigProjection';
import type { InternalProjectContext, RuntimeConfig } from '../../src/types';

const makeProject = (): InternalProjectContext =>
  ({
    normalizedConfig: {
      testNamePattern: undefined,
      testTimeout: 5000,
      passWithNoTests: false,
      allowOnly: true,
      retry: 0,
      repeats: 0,
      globals: false,
      clearMocks: false,
      resetMocks: false,
      restoreMocks: false,
      unstubEnvs: false,
      unstubGlobals: false,
      maxConcurrency: 5,
      printConsoleTrace: false,
      disableConsoleIntercept: false,
      testEnvironment: { name: 'node' },
      hookTimeout: 10000,
      sequence: { hooks: 'stack' },
      isolate: true,
      coverage: { enabled: false, reporters: [] },
      snapshotFormat: {},
      expect: { poll: { interval: 50, timeout: 1000 } },
      env: {},
      logHeapUsage: false,
      detectAsyncLeaks: false,
      bail: 0,
      chaiConfig: {},
      includeTaskLocation: false,
      silent: false,
    },
  }) as unknown as InternalProjectContext;

describe('executorCapabilities', () => {
  it('assigns a valid status to every RuntimeConfig field for both executors', () => {
    const valid: CapabilityStatus[] = [
      'supported',
      'ignored-warn',
      'error',
      'stripped',
    ];
    for (const { node, browser } of Object.values(executorCapabilities)) {
      expect(valid).toContain(node);
      expect(valid).toContain(browser);
    }
  });

  it('the browser static projection omits EXACTLY the stripped fields', () => {
    const wire = projectRuntimeConfig(makeProject(), { envMode: 'static' });
    const wireKeys = new Set(Object.keys(wire));
    for (const key of Object.keys(
      executorCapabilities,
    ) as (keyof RuntimeConfig)[]) {
      const stripped = browserStrippedRuntimeConfigKeys.includes(key);
      // Stripped fields must be absent; every other field must be present.
      expect(wireKeys.has(key)).toBe(!stripped);
    }
  });

  it('unsupported stripped fields are warn-worthy', () => {
    for (const key of browserStrippedRuntimeConfigKeys) {
      expect(browserIgnoredRuntimeConfigKeys).toContain(key);
    }
  });

  it('supports federation in browser mode', () => {
    expect(executorCapabilities.federation.browser).toBe('supported');
    expect(browserStrippedRuntimeConfigKeys).not.toContain('federation');
    expect(browserIgnoredRuntimeConfigKeys).not.toContain('federation');
  });

  it('supports allowOnly in both node and browser modes', () => {
    expect(executorCapabilities.allowOnly).toEqual({
      node: 'supported',
      browser: 'supported',
    });
    expect(browserStrippedRuntimeConfigKeys).not.toContain('allowOnly');
    expect(browserIgnoredRuntimeConfigKeys).not.toContain('allowOnly');
  });
});
