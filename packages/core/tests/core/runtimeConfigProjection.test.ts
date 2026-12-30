import { projectRuntimeConfig } from '../../src/core/execution/runtimeConfigProjection';
import type { InternalProjectContext, RetryConfig } from '../../src/types';
import { serializableConfig } from '../../src/utils/helper';
import {
  deserializeRuntimeConfig,
  unwrapRegex,
} from '../../src/utils/regexpWireFormat';

const baseNormalizedConfig = {
  testNamePattern: undefined as RegExp | string | undefined,
  testTimeout: 5000,
  passWithNoTests: false,
  allowOnly: true,
  retry: 0 as RetryConfig,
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
  sequence: {
    hooks: 'list',
    setupFiles: 'parallel',
    sequencer: (paths: string[]) => paths,
  },
  isolate: true,
  coverage: { enabled: false, reporters: [] as unknown[] },
  snapshotFormat: {},
  expect: { poll: { interval: 50, timeout: 1000 } },
  env: {} as Record<string, string | undefined>,
  logHeapUsage: false,
  detectAsyncLeaks: false,
  bail: 0,
  chaiConfig: {},
  includeTaskLocation: false,
  silent: false,
  federation: false,
};

const makeProject = (
  overrides: Partial<typeof baseNormalizedConfig> = {},
): InternalProjectContext =>
  ({
    normalizedConfig: { ...baseNormalizedConfig, ...overrides },
  }) as unknown as InternalProjectContext;

describe('projectRuntimeConfig', () => {
  it('only projects runtime sequence options to node and browser workers', () => {
    const project = makeProject();
    expect(
      projectRuntimeConfig(project, { envMode: 'inherit' }).sequence,
    ).toEqual({ hooks: 'list', setupFiles: 'parallel' });
    expect(
      projectRuntimeConfig(project, { envMode: 'static' }).sequence,
    ).toEqual({ hooks: 'list', setupFiles: 'parallel' });
  });

  it('preserves repeats for node and browser workers', () => {
    const project = makeProject({ repeats: 3 });
    expect(projectRuntimeConfig(project, { envMode: 'inherit' }).repeats).toBe(
      3,
    );
    expect(projectRuntimeConfig(project, { envMode: 'static' }).repeats).toBe(
      3,
    );
  });

  it('preserves federation mode for node and browser workers', () => {
    const project = makeProject({ federation: true });

    expect(
      projectRuntimeConfig(project, { envMode: 'inherit' }).federation,
    ).toBe(true);
    expect(
      projectRuntimeConfig(project, { envMode: 'static' }).federation,
    ).toBe(true);
  });

  it('preserves allowOnly for node and browser workers', () => {
    const project = makeProject({ allowOnly: false });

    expect(
      projectRuntimeConfig(project, { envMode: 'inherit' }).allowOnly,
    ).toBe(false);
    expect(projectRuntimeConfig(project, { envMode: 'static' }).allowOnly).toBe(
      false,
    );
  });

  it('static (browser) wire omits node-only fields', () => {
    const config = projectRuntimeConfig(makeProject(), { envMode: 'static' });
    expect('testEnvironment' in config).toBe(false);
    expect('coverage' in config).toBe(false);
    expect('logHeapUsage' in config).toBe(false);
    expect('detectAsyncLeaks' in config).toBe(false);
  });

  it('static env emits only NODE_ENV + RSTEST plus config env by default', () => {
    const config = projectRuntimeConfig(makeProject({ env: { FOO: 'bar' } }), {
      envMode: 'static',
    });
    // `toEqual` proves no arbitrary host env leaks onto the browser wire.
    expect(config.env).toEqual({
      NODE_ENV: process.env.NODE_ENV,
      RSTEST: 'true',
      FOO: 'bar',
    });
  });

  it('static overlays the globalSetup change-set between base and config env', () => {
    const config = projectRuntimeConfig(
      makeProject({ env: { FROM_CONFIG: 'config' } }),
      {
        envMode: 'static',
        envOverlay: { FROM_SETUP: 'setup', FROM_CONFIG: 'setup-loses' },
      },
    );
    expect(config.env).toEqual({
      NODE_ENV: process.env.NODE_ENV,
      RSTEST: 'true',
      FROM_SETUP: 'setup',
      FROM_CONFIG: 'config',
    });
  });

  it('static keeps the NODE_ENV base unless the overlay sets it', () => {
    const withoutNodeEnv = projectRuntimeConfig(makeProject(), {
      envMode: 'static',
      envOverlay: { FROM_SETUP: 'setup' },
    });
    expect(withoutNodeEnv.env?.NODE_ENV).toBe(process.env.NODE_ENV);

    const withNodeEnv = projectRuntimeConfig(makeProject(), {
      envMode: 'static',
      envOverlay: { NODE_ENV: 'production' },
    });
    expect(withNodeEnv.env?.NODE_ENV).toBe('production');
  });

  it('inherit (node) keeps node-only fields and strips coverage.reporters', () => {
    const config = projectRuntimeConfig(
      makeProject({
        coverage: { enabled: true, reporters: [() => {}] },
      }),
      { envMode: 'inherit' },
    );
    // reporters may be functions — stripped so the value stays serializable.
    expect(config.coverage.reporters).toEqual([]);
    expect('logHeapUsage' in config).toBe(true);
    expect('testEnvironment' in config).toBe(true);
  });

  it('inherit spreads the provided env base', () => {
    const config = projectRuntimeConfig(makeProject({ env: { FOO: 'bar' } }), {
      envMode: 'inherit',
      env: { HOST: 'yes' },
    });
    expect(config.env).toEqual({ HOST: 'yes', FOO: 'bar' });
  });

  it('testNamePattern round-trips through serializableConfig/unwrapRegex', () => {
    const config = projectRuntimeConfig(
      makeProject({ testNamePattern: /foo.*bar/i }),
      { envMode: 'static' },
    );
    const wired = serializableConfig(config);
    // Serialized form is a string on the wire.
    expect(typeof wired.testNamePattern).toBe('string');
    const restored = unwrapRegex(wired.testNamePattern as string);
    expect(restored).toBeInstanceOf(RegExp);
    expect((restored as RegExp).source).toBe('foo.*bar');
    expect((restored as RegExp).flags).toBe('i');
  });

  it('retry.condition RegExp round-trips through serializableConfig, JSON, and deserializeRuntimeConfig idempotently', () => {
    const config = projectRuntimeConfig(
      makeProject({
        retry: { count: 3, delay: 250, condition: /ECONNRESET|timeout/is },
      }),
      { envMode: 'static' },
    );
    const wired = serializableConfig(config);
    // Calling serializableConfig again (as browser watch live sync does) must stay idempotent.
    const wiredAgain = serializableConfig(wired);
    const parsed = JSON.parse(JSON.stringify(wiredAgain)) as typeof wiredAgain;

    expect(parsed.retry).toEqual({
      count: 3,
      delay: 250,
      condition: 'RSTEST_REGEXP:/ECONNRESET|timeout/is',
    });

    const restored = deserializeRuntimeConfig(parsed);
    expect(restored.retry).toEqual({
      count: 3,
      delay: 250,
      condition: /ECONNRESET|timeout/is,
    });
  });
});
