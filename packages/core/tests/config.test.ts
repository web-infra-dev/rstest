import { resolve } from 'pathe';
import {
  getDefaultReporters,
  isGithubActions,
  mergeRstestConfig,
  resolveExtends,
  withDefaultConfig,
} from '../src/config';
import { resolveRunnerInputs } from '../src/core/config/resolveConfig';
import { Rstest } from '../src/core/rstest';
import type { RstestConfig } from '../src/types';
import {
  logger,
  normalizeBuildCache,
  resolveProjectBuildCache,
} from '../src/utils';

const mockStdEnv = rs.hoisted(() => ({
  isCI: false,
  detectAgent: rs.fn((): { name?: string } => ({})),
}));

// Mock std-env to ensure consistent snapshot across environments
rs.mock('std-env', () => ({
  get isCI() {
    return mockStdEnv.isCI;
  },
  detectAgent: () => mockStdEnv.detectAgent(),
}));

const withPlatform = (platform: NodeJS.Platform, fn: () => void) => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...original, value: platform });
  try {
    fn();
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
};

beforeEach(() => {
  mockStdEnv.isCI = false;
  mockStdEnv.detectAgent.mockReturnValue({});
  rs.stubEnv('DISPLAY', ':99');
  rs.stubEnv('WAYLAND_DISPLAY', undefined);
  rs.stubEnv('RSTEST_NO_AGENT', undefined);
  rs.stubEnv('ANTIGRAVITY_AGENT', undefined);
});

afterEach(() => {
  rs.unstubAllEnvs();
});

describe('mergeRstestConfig', () => {
  it('should merge config correctly with default config', () => {
    const merged = withDefaultConfig({
      include: ['tests/**/*.test.ts'],
      root: __dirname,
      exclude: ['**/aa/**'],
      setupFiles: ['./setup.ts'],
      globalSetup: ['./global-setup.ts'],
      reporters: ['verbose'],
    });

    expect(merged).toMatchSnapshot();
  });

  it.each(['stack', 'list', 'parallel'] as const)(
    'preserves %s hook order through config merging',
    (hooks) => {
      expect(withDefaultConfig({}).sequence).toEqual({
        hooks: 'stack',
        setupFiles: 'list',
      });
      expect(withDefaultConfig({ sequence: {} }).sequence).toEqual({
        hooks: 'stack',
        setupFiles: 'list',
      });
      expect(
        withDefaultConfig(
          mergeRstestConfig(
            { sequence: { hooks: 'stack' } },
            { sequence: { hooks } },
          ),
        ).sequence,
      ).toEqual({ hooks, setupFiles: 'list' });
    },
  );

  it.each(['list', 'parallel'] as const)(
    'preserves %s setup order alongside hook order',
    (setupFiles) => {
      expect(
        withDefaultConfig(
          mergeRstestConfig(
            { sequence: { hooks: 'list' } },
            { sequence: { setupFiles } },
          ),
        ).sequence,
      ).toEqual({ hooks: 'list', setupFiles });
    },
  );

  it('rejects a non-callable sequencer in JavaScript config', () => {
    expect(
      () =>
        new Rstest(
          { cwd: process.cwd(), command: 'run', projects: [] },
          // @ts-expect-error JavaScript configs can supply an invalid module export.
          { sequence: { sequencer: {} } },
        ),
    ).toThrow('`sequence.sequencer` must be a function');
  });

  it('replaces a sequencer while preserving the other sequence options', () => {
    const first = (paths: string[]) => paths;
    const second = (paths: string[]) => paths.reverse();
    const config = mergeRstestConfig(
      { sequence: { hooks: 'list', sequencer: first } },
      { sequence: { sequencer: second } },
      {
        sequence: {
          hooks: undefined,
          setupFiles: 'parallel',
          sequencer: undefined,
        },
      },
    );

    expect(config.sequence).toEqual({
      hooks: 'list',
      setupFiles: 'parallel',
      sequencer: second,
    });
  });

  it('overrides only the pool type when a later config uses shorthand', () => {
    const { pool } = mergeRstestConfig(
      {
        pool: {
          type: 'forks',
          maxWorkers: 2,
          execArgv: ['--trace-warnings'],
        },
      },
      { pool: 'vmForks' },
    );

    expect(pool).toEqual({
      type: 'vmForks',
      maxWorkers: 2,
      execArgv: ['--trace-warnings'],
    });
  });

  it('keeps a shorthand pool type when a later config sets worker options', () => {
    const { pool } = mergeRstestConfig(
      { pool: 'vmForks' },
      { pool: { maxWorkers: 2 } },
    );

    expect(pool).toEqual({ type: 'vmForks', maxWorkers: 2 });
  });

  it('should handle globalSetup array conversion', () => {
    const merged = withDefaultConfig({
      globalSetup: './single-global-setup.ts',
    });

    expect(merged.globalSetup).toEqual(['./single-global-setup.ts']);
  });

  it.each(['setupFiles', 'globalSetup'] as const)(
    'appends consecutive %s strings in layer order',
    (key) => {
      const merged = mergeRstestConfig(
        { [key]: './base.ts' },
        { [key]: './preset.ts' },
        { [key]: ['./first.ts', './second.ts'] },
        { [key]: './local.ts' },
      );

      expect(merged[key]).toEqual([
        './base.ts',
        './preset.ts',
        './first.ts',
        './second.ts',
        './local.ts',
      ]);
    },
  );

  it('accepts a single-element reporter tuple', () => {
    // `[name]` is a valid runtime form (options default to `{}`); pin it at the
    // type level so the union cannot silently drop it again.
    const reporters: NonNullable<RstestConfig['reporters']> = [['default']];

    expect(withDefaultConfig({ reporters }).reporters).toEqual([['default']]);
  });

  it('runs console filters in order until a filter returns false', async () => {
    const calls: string[] = [];
    const config = await resolveExtends({
      extends: [
        {
          onConsoleLog(content, type) {
            calls.push(`first:${type}:${content}`);
            return content !== 'skip';
          },
        },
        {
          onConsoleLog(content, type) {
            calls.push(`second:${type}:${content}`);
            return type === 'stderr' ? false : undefined;
          },
        },
      ],
      onConsoleLog(content, type) {
        calls.push(`local:${type}:${content}`);
        return content !== 'hide';
      },
    });

    const { onConsoleLog } = withDefaultConfig(config);
    expect(onConsoleLog?.('skip', 'stdout')).toBe(false);
    expect(onConsoleLog?.('warn', 'stderr')).toBe(false);
    expect(onConsoleLog?.('hide', 'stdout')).toBe(false);
    expect(onConsoleLog?.('pass', 'stdout')).toBe(true);
    expect(calls).toEqual([
      'first:stdout:skip',
      'first:stderr:warn',
      'second:stderr:warn',
      'first:stdout:hide',
      'second:stdout:hide',
      'local:stdout:hide',
      'first:stdout:pass',
      'second:stdout:pass',
      'local:stdout:pass',
    ]);
  });

  it('should merge expect.poll with its defaults', () => {
    expect(
      withDefaultConfig({
        expect: {
          poll: {
            timeout: 200,
          },
        },
      }).expect,
    ).toEqual({
      poll: {
        interval: 50,
        timeout: 200,
      },
    });
  });

  it('keeps same-environment options through shorthand and partial overrides', () => {
    const merged = mergeRstestConfig(
      {
        testEnvironment: {
          name: 'jsdom',
          options: { url: 'https://example.com/' },
          prebundle: false,
        },
      },
      { testEnvironment: 'jsdom' },
      {
        testEnvironment: {
          name: 'jsdom',
          options: { pretendToBeVisual: true },
        },
      },
    );

    expect(merged.testEnvironment).toEqual({
      name: 'jsdom',
      options: { url: 'https://example.com/', pretendToBeVisual: true },
      prebundle: false,
    });
  });

  it('preserves array merging for two configs of the same environment', () => {
    const merged = mergeRstestConfig(
      { testEnvironment: { name: 'jsdom', options: { tags: ['a'] } } },
      { testEnvironment: { name: 'jsdom', options: { tags: ['b'] } } },
    );

    expect(merged.testEnvironment).toEqual({
      name: 'jsdom',
      options: { tags: ['a', 'b'] },
    });
  });

  it('drops environment-specific settings when switching environments', () => {
    const preset = {
      testEnvironment: {
        name: 'jsdom',
        options: { pretendToBeVisual: true },
        prebundle: false,
      },
    } satisfies RstestConfig;

    for (const testEnvironment of [
      'happy-dom',
      { name: 'happy-dom' },
    ] as const) {
      const merged = mergeRstestConfig(preset, { testEnvironment });
      expect(withDefaultConfig(merged).testEnvironment).toEqual({
        name: 'happy-dom',
      });
    }
  });

  it('should preserve test environment prebundle configuration', () => {
    expect(
      withDefaultConfig({
        testEnvironment: {
          name: 'jsdom',
          options: { value: true },
          prebundle: true,
        },
      }).testEnvironment,
    ).toEqual({
      name: 'jsdom',
      options: { value: true },
      prebundle: true,
    });

    expect(
      withDefaultConfig({
        testEnvironment: 'jsdom',
      }).testEnvironment,
    ).toEqual({
      name: 'jsdom',
    });
  });

  it('uses the last configured snapshot path resolver across presets', () => {
    const resolveSnapshotPath = (path: string) => `${path}.custom`;
    const merged = mergeRstestConfig(
      { resolveSnapshotPath: () => 'preset.snap' },
      { resolveSnapshotPath },
      { globals: true },
    );

    expect(merged.resolveSnapshotPath).toBe(resolveSnapshotPath);
  });

  it('should override forceRerunTriggers', () => {
    expect(
      withDefaultConfig({
        forceRerunTriggers: ['custom/**'],
      }).forceRerunTriggers,
    ).toEqual(['custom/**']);

    expect(
      withDefaultConfig({
        forceRerunTriggers: [],
      }).forceRerunTriggers,
    ).toEqual([]);
  });

  it('should append adapter forceRerunTriggers unless user config overrides them', async () => {
    await expect(
      resolveExtends({
        extends: {
          forceRerunTriggers: ['/repo/rsbuild.config.ts'],
        },
      }),
    ).resolves.toMatchObject({
      forceRerunTriggers: [
        '**/package.json/**',
        '**/rstest.config.*',
        '/repo/rsbuild.config.ts',
      ],
    });

    await expect(
      resolveExtends({
        extends: {
          forceRerunTriggers: ['/repo/rsbuild.config.ts'],
        },
        forceRerunTriggers: ['custom/**'],
      }),
    ).resolves.toMatchObject({
      forceRerunTriggers: ['custom/**'],
    });
  });

  it('should respect output.distPath.root when appending rstest temp exclude', () => {
    const merged = withDefaultConfig({
      root: __dirname,
      output: {
        distPath: {
          root: 'custom/.rstest-temp',
        },
      },
    });

    expect(merged.output?.distPath?.root).toBe('custom/.rstest-temp');
    expect(merged.exclude.patterns).toContain('**/custom/.rstest-temp');
  });

  it('should normalize string output.distPath to object in normalized config', () => {
    const merged = withDefaultConfig({
      root: __dirname,
      output: {
        distPath: 'custom/.rstest-temp',
      },
    });

    expect(merged.output?.distPath).toEqual({
      root: 'custom/.rstest-temp',
    });
  });

  it('should normalize performance.buildCache defaults for rstest', () => {
    const merged = withDefaultConfig({
      root: __dirname,
      source: {
        tsconfigPath: './tsconfig.custom.json',
      },
      performance: {
        buildCache: true,
      },
    });

    expect(merged.performance?.buildCache).toEqual({
      cacheDirectory: resolve(__dirname, 'node_modules/.cache/rstest'),
      cacheDigest: [
        'rstest',
        undefined,
        undefined,
        'node',
        'no-coverage',
        'dist/.rstest-temp',
      ],
      buildDependencies: [resolve(__dirname, 'tsconfig.custom.json')],
    });
  });

  it('should preserve custom buildCache fields while appending rstest defaults', () => {
    const merged = withDefaultConfig({
      root: __dirname,
      output: {
        distPath: 'custom/.rstest-temp',
      },
      performance: {
        buildCache: {
          cacheDirectory: './custom-cache',
          cacheDigest: ['user-digest'],
          buildDependencies: ['./a.config.ts'],
        },
      },
    });

    expect(merged.performance?.buildCache).toEqual({
      cacheDirectory: resolve(__dirname, 'custom-cache'),
      cacheDigest: [
        'rstest',
        undefined,
        undefined,
        'node',
        'no-coverage',
        'custom/.rstest-temp',
        'user-digest',
      ],
      buildDependencies: [resolve(__dirname, 'a.config.ts')],
    });
  });

  it('should include coverage state and provider in buildCache digest', () => {
    const withoutCoverage = withDefaultConfig({
      root: __dirname,
      performance: {
        buildCache: true,
      },
    });
    const withCoverage = withDefaultConfig({
      root: __dirname,
      coverage: {
        enabled: true,
      },
      performance: {
        buildCache: true,
      },
    });

    expect(withoutCoverage.performance?.buildCache).toMatchObject({
      cacheDigest: [
        'rstest',
        undefined,
        undefined,
        'node',
        'no-coverage',
        'dist/.rstest-temp',
      ],
    });
    expect(withCoverage.performance?.buildCache).toMatchObject({
      cacheDigest: [
        'rstest',
        undefined,
        undefined,
        'node',
        'coverage:istanbul',
        'dist/.rstest-temp',
      ],
    });

    const withCustomProvider = normalizeBuildCache({
      buildCache: true,
      root: __dirname,
      browserEnabled: false,
      coverageEnabled: true,
      coverageProvider: 'custom',
      outputDistPathRoot: 'dist/.rstest-temp',
    });

    expect(withCustomProvider).toMatchObject({
      cacheDigest: [
        'rstest',
        undefined,
        undefined,
        'node',
        'coverage:custom',
        'dist/.rstest-temp',
      ],
    });
  });

  it('should resolve buildCache buildDependencies relative to config file directory', () => {
    const rstest = new Rstest(
      {
        cwd: '/repo',
        command: 'run',
        configFilePath: '/repo/configs/rstest.config.mts',
        projects: [],
      },
      {
        performance: {
          buildCache: {
            buildDependencies: ['./cache-flags.ts'],
          },
        },
      },
    );

    expect(rstest.normalizedConfig.performance?.buildCache).toEqual({
      cacheDirectory: '/repo/node_modules/.cache/rstest',
      cacheDigest: [
        'rstest',
        undefined,
        undefined,
        'node',
        'no-coverage',
        'dist/.rstest-temp',
      ],
      buildDependencies: ['/repo/configs/cache-flags.ts'],
    });
  });

  it('should resolve inline project buildCache buildDependencies relative to root config file directory', () => {
    const rstest = new Rstest(
      {
        cwd: '/repo',
        command: 'run',
        configFilePath: '/repo/configs/rstest.config.mts',
        projects: [
          {
            config: {
              name: 'node',
              root: './projects/node',
              performance: {
                buildCache: {
                  buildDependencies: ['./cache-flags.ts'],
                },
              },
            },
          },
        ],
      },
      {},
    );

    expect(
      rstest.projects[0]?.normalizedConfig.performance?.buildCache,
    ).toMatchObject({
      buildDependencies: ['/repo/configs/cache-flags.ts'],
    });
  });

  it('should preserve explicit default buildCache directory for projects', () => {
    const rstest = new Rstest(
      {
        cwd: '/repo',
        command: 'run',
        configFilePath: '/repo/rstest.config.mts',
        projects: [
          {
            config: {
              name: 'node',
              root: './projects/node',
              performance: {
                buildCache: {
                  cacheDirectory: 'node_modules/.cache/rstest',
                },
              },
            },
          },
        ],
      },
      {},
    );

    expect(
      rstest.projects[0]?.normalizedConfig.performance?.buildCache,
    ).toMatchObject({
      cacheDirectory: '/repo/projects/node/node_modules/.cache/rstest',
    });
    expect(
      resolveProjectBuildCache({
        context: rstest,
        project: rstest.projects[0]!,
      }),
    ).toMatchObject({
      cacheDirectory: '/repo/projects/node/node_modules/.cache/rstest',
    });
  });

  it('should append project name to default buildCache directory for per-project caches', () => {
    const rstest = new Rstest(
      {
        cwd: '/repo',
        command: 'run',
        configFilePath: '/repo/rstest.config.mts',
        projects: [
          {
            configFilePath: '/repo/projects/browser/rstest.config.mts',
            config: {
              name: 'browser',
              root: './projects/browser',
              performance: {
                buildCache: true,
              },
            },
          },
          {
            configFilePath: '/repo/projects/node/rstest.config.mts',
            config: {
              name: 'node',
              root: './projects/node',
              performance: {
                buildCache: true,
              },
            },
          },
        ],
      },
      {},
    );

    expect(
      rstest.projects[0]?.normalizedConfig.performance?.buildCache,
    ).toEqual({
      cacheDirectory:
        '/repo/projects/browser/node_modules/.cache/rstest-browser',
      cacheDigest: [
        'rstest',
        undefined,
        'browser',
        'node',
        'no-coverage',
        'dist/.rstest-temp',
      ],
      buildDependencies: [],
    });
    expect(
      rstest.projects[1]?.normalizedConfig.performance?.buildCache,
    ).toEqual({
      cacheDirectory: '/repo/projects/node/node_modules/.cache/rstest-node',
      cacheDigest: [
        'rstest',
        undefined,
        'node',
        'node',
        'no-coverage',
        'dist/.rstest-temp',
      ],
      buildDependencies: [],
    });
    expect(
      resolveProjectBuildCache({
        context: rstest,
        project: rstest.projects[1]!,
      }),
    ).toMatchObject({
      cacheDirectory: '/repo/projects/node/node_modules/.cache/rstest-node',
    });
  });

  it('keeps defaults excluded from the merge after an override', async () => {
    const config = await resolveExtends({
      extends: [
        { exclude: ['**/old/**'] },
        { exclude: { patterns: ['**/custom/**'], override: true } },
        { exclude: ['**/more/**'] },
      ],
      exclude: { patterns: ['**/local/**'], override: false },
    });

    const { exclude } = withDefaultConfig(config);
    expect(exclude.patterns).toEqual([
      '**/custom/**',
      '**/more/**',
      '**/local/**',
      '**/dist/.rstest-temp',
    ]);
  });

  it('should merge exclude correctly', () => {
    expect(
      mergeRstestConfig(
        {
          exclude: ['**/node_modules/**'],
        },
        {
          exclude: {
            patterns: ['**/dist/**'],
            override: true,
          },
        },
      ),
    ).toEqual({
      exclude: {
        patterns: ['**/dist/**'],
        override: true,
      },
    });

    expect(
      mergeRstestConfig(
        {
          exclude: ['**/node_modules/**'],
        },
        {
          exclude: {
            patterns: ['**/dist/**'],
            override: false,
          },
        },
      ),
    ).toEqual({
      exclude: {
        patterns: ['**/node_modules/**', '**/dist/**'],
        override: false,
      },
    });

    expect(
      mergeRstestConfig(
        {
          exclude: {
            patterns: ['**/dist/**'],
            override: false,
          },
        },
        {
          exclude: ['**/node_modules/**'],
        },
        {
          exclude: {
            patterns: ['**/aa/**'],
            override: true,
          },
        },
      ),
    ).toEqual({
      exclude: {
        patterns: ['**/aa/**'],
        override: true,
      },
    });
  });

  it('should deep-merge browser.providerOptions across config layers', () => {
    expect(
      mergeRstestConfig(
        {
          browser: {
            enabled: true,
            provider: 'playwright',
            providerOptions: {
              launch: { channel: 'chromium', timeout: 30_000 },
            },
          },
        },
        {
          browser: {
            provider: 'playwright',
            providerOptions: {
              launch: { channel: 'chrome' },
              context: { locale: 'en-US' },
            },
          },
        },
      ).browser,
    ).toEqual({
      enabled: true,
      provider: 'playwright',
      providerOptions: {
        // `channel` overridden, sibling `timeout` and unrelated `context` kept.
        launch: { channel: 'chrome', timeout: 30_000 },
        context: { locale: 'en-US' },
      },
    });
  });

  it('should replace (not chain/concat) non-plain providerOptions values', () => {
    const baseLog = () => {};
    const overrideLog = () => {};
    const merged = mergeRstestConfig(
      {
        browser: {
          enabled: true,
          provider: 'playwright',
          providerOptions: {
            launch: {
              args: ['--no-sandbox'],
              logger: { log: baseLog },
            },
          },
        },
      },
      {
        browser: {
          provider: 'playwright',
          providerOptions: {
            launch: {
              args: ['--headless=new'],
              logger: { log: overrideLog },
            },
          },
        },
      },
    );
    const launch = (merged.browser!.providerOptions as any).launch;
    // Opaque provider payload: arrays replace (not concat), functions stay
    // callable and are replaced (not chained into `[baseLog, overrideLog]`).
    expect(launch.args).toEqual(['--headless=new']);
    expect(launch.logger.log).toBe(overrideLog);
    expect(typeof launch.logger.log).toBe('function');
  });

  it('should keep a class-instance providerOptions value intact when a sibling leaf is overridden', () => {
    class Logger {
      log() {
        return 'logged';
      }
    }
    const logger = new Logger();
    const merged = mergeRstestConfig(
      {
        browser: {
          enabled: true,
          provider: 'playwright',
          providerOptions: { launch: { logger } },
        },
      },
      {
        browser: {
          provider: 'playwright',
          providerOptions: { launch: { channel: 'chrome' } },
        },
      },
    );
    const launch = (merged.browser!.providerOptions as any).launch;
    // A class instance is a leaf: it must keep its prototype (deepmerge would
    // otherwise clone it into a prototype-less plain object).
    expect(launch.channel).toBe('chrome');
    expect(launch.logger).toBeInstanceOf(Logger);
    expect(launch.logger.log()).toBe('logged');
  });

  it('should merge browser.commands across layers preserving siblings and replacing matching functions', () => {
    const baseKeep = () => 'keep';
    const baseOverride = () => 'base';
    const nextOverride = () => 'next';
    const added = () => 'added';

    const merged = mergeRstestConfig(
      {
        browser: {
          enabled: true,
          provider: 'playwright',
          commands: {
            keep: baseKeep,
            overrideMe: baseOverride,
          },
        },
      },
      {
        browser: {
          provider: 'playwright',
          commands: {
            overrideMe: nextOverride,
            added,
          },
        },
      },
    );

    expect(merged.browser!.commands).toEqual({
      keep: baseKeep,
      overrideMe: nextOverride,
      added,
    });
    expect(merged.browser!.commands!.overrideMe).toBe(nextOverride);
  });

  it('should preserve reserved Object.prototype command keys and merge null-prototype command maps', () => {
    const ctorFn = () => 'ctor';
    const toStringFn = () => 'str';
    const protoFn = () => 'proto';
    const baseFn = () => 'base';
    const nullProtoCommands = Object.assign(Object.create(null), {
      fromNullProto: () => 'null-proto',
    });

    const withReserved = withDefaultConfig({
      browser: {
        enabled: true,
        provider: 'playwright',
        commands: Object.defineProperty(
          {
            constructor: ctorFn,
            toString: toStringFn,
          },
          '__proto__',
          {
            value: protoFn,
            enumerable: true,
            configurable: true,
            writable: true,
          },
        ),
      },
    });
    expect(Object.hasOwn(withReserved.browser.commands!, 'constructor')).toBe(
      true,
    );
    expect(Object.hasOwn(withReserved.browser.commands!, 'toString')).toBe(
      true,
    );
    expect(Object.hasOwn(withReserved.browser.commands!, '__proto__')).toBe(
      true,
    );
    expect(Object.getPrototypeOf(withReserved.browser.commands)).toBe(
      Object.prototype,
    );

    const mergedNullProto = mergeRstestConfig(
      {
        browser: {
          enabled: true,
          provider: 'playwright',
          commands: { base: baseFn },
        },
      },
      {
        browser: {
          provider: 'playwright',
          commands: nullProtoCommands,
        },
      },
    );
    expect(mergedNullProto.browser!.commands).toEqual({
      base: baseFn,
      fromNullProto: nullProtoCommands.fromNullProto,
    });
  });
});

describe('withDefaultConfig browser normalization', () => {
  it('should not throw when browser.enabled is true and provider is missing', () => {
    const config = {
      browser: { enabled: true },
    } as RstestConfig;

    expect(() => withDefaultConfig(config)).not.toThrow();
  });

  it('should preserve custom provider value for browser loader validation', () => {
    const config = {
      browser: { enabled: true, provider: 'invalid' },
    } as unknown as RstestConfig;

    const normalized = withDefaultConfig(config);
    expect(normalized.browser.provider).toBe('invalid');
  });

  it('should preserve browser.commands when configured and omit when unset', () => {
    const ping = () => 'pong';
    const withCommands = withDefaultConfig({
      browser: {
        enabled: true,
        provider: 'playwright',
        commands: { ping },
      },
    });
    expect(withCommands.browser.commands).toEqual({ ping });
    expect(withCommands.browser.commands?.ping).toBe(ping);

    const withoutCommands = withDefaultConfig({
      browser: { enabled: true, provider: 'playwright' },
    });
    expect('commands' in withoutCommands.browser).toBe(false);
  });

  it('should not throw when browser.enabled is true and provider is playwright', () => {
    const config: RstestConfig = {
      browser: { enabled: true, provider: 'playwright' },
    };

    expect(() => withDefaultConfig(config)).not.toThrow();
  });

  it('should preserve viewport value for browser loader validation', () => {
    const config = {
      browser: {
        enabled: true,
        provider: 'playwright',
        viewport: 'iPhone99',
      },
    } as unknown as RstestConfig;

    const normalized = withDefaultConfig(config);
    expect(normalized.browser.viewport).toBe('iPhone99');
  });

  it('should not throw when browser.viewport preset id is valid', () => {
    const config: RstestConfig = {
      browser: {
        enabled: true,
        provider: 'playwright',
        viewport: 'iPhone12Pro',
      },
    };

    expect(() => withDefaultConfig(config)).not.toThrow();
  });

  it('should not throw when browser.enabled is false without provider', () => {
    const config = {
      browser: { enabled: false },
    } as RstestConfig;

    expect(() => withDefaultConfig(config)).not.toThrow();
  });

  it('should not throw when browser is empty object', () => {
    const config = {
      browser: {},
    } as RstestConfig;

    expect(() => withDefaultConfig(config)).not.toThrow();
  });

  it('should not throw when browser is not specified', () => {
    const config: RstestConfig = {};

    expect(() => withDefaultConfig(config)).not.toThrow();
  });
});

describe('default reporter selection', () => {
  // `getDefaultReporters` takes the GitHub Actions flag as a parameter so both
  // branches can be asserted directly — the build-time `GITHUB_ACTIONS` define
  // (forced to 'false' for this package's own tests) makes the inline runtime
  // check otherwise impossible to exercise for the `true` branch here.
  it('adds the github-actions reporter under GitHub Actions', () => {
    expect(getDefaultReporters(true)).toEqual(['default', 'github-actions']);
  });

  it('uses only the default reporter outside GitHub Actions', () => {
    expect(getDefaultReporters(false)).toEqual(['default']);
  });

  it('defaults to the GITHUB_ACTIONS env signal', () => {
    // In this package's test build the define pins GITHUB_ACTIONS off, so the
    // env-driven default must match the non-CI branch and `isGithubActions()`.
    expect(isGithubActions()).toBe(false);
    expect(getDefaultReporters()).toEqual(['default']);
  });
});

describe('default browser.headless', () => {
  const resolveBrowser = (
    browser: RstestConfig['browser'] = {
      enabled: true,
      provider: 'playwright',
    },
  ) => withDefaultConfig({ browser }).browser;

  it.each(['darwin', 'win32'] as const)(
    'defaults to false on %s outside CI and AI agents',
    (platform) => {
      withPlatform(platform, () => {
        rs.stubEnv('DISPLAY', undefined);
        rs.stubEnv('WAYLAND_DISPLAY', undefined);

        expect(resolveBrowser()).toMatchObject({
          headless: false,
          screenshotFailures: false,
        });
      });
    },
  );

  it('defaults to true in CI', () => {
    mockStdEnv.isCI = true;

    withPlatform('darwin', () => {
      expect(resolveBrowser()).toMatchObject({
        headless: true,
        screenshotFailures: true,
      });
    });
  });

  it('defaults to true in AI agent environments', () => {
    withPlatform('darwin', () => {
      mockStdEnv.detectAgent.mockReturnValue({ name: 'claude' });
      expect(resolveBrowser()).toMatchObject({
        headless: true,
        screenshotFailures: true,
      });
    });
  });

  it('defaults to true under ANTIGRAVITY_AGENT fallback', () => {
    withPlatform('darwin', () => {
      rs.stubEnv('ANTIGRAVITY_AGENT', '1');
      expect(resolveBrowser()).toMatchObject({
        headless: true,
        screenshotFailures: true,
      });
    });
  });

  it('respects RSTEST_NO_AGENT=1 when opting out of AI agent headless default', () => {
    withPlatform('darwin', () => {
      mockStdEnv.detectAgent.mockReturnValue({ name: 'claude' });
      rs.stubEnv('RSTEST_NO_AGENT', '1');
      expect(resolveBrowser()).toMatchObject({
        headless: false,
        screenshotFailures: false,
      });
    });
  });

  it.each([
    [undefined, undefined],
    ['', ''],
    ['   ', '  '],
  ] as const)(
    'defaults to true on Linux without a display (DISPLAY=%j, WAYLAND_DISPLAY=%j), even with RSTEST_NO_AGENT=1',
    (display, wayland) => {
      withPlatform('linux', () => {
        rs.stubEnv('RSTEST_NO_AGENT', '1');
        rs.stubEnv('DISPLAY', display);
        rs.stubEnv('WAYLAND_DISPLAY', wayland);

        expect(resolveBrowser()).toMatchObject({
          headless: true,
          screenshotFailures: true,
        });
      });
    },
  );

  it.each([
    [':99', undefined],
    [undefined, 'wayland-0'],
  ] as const)(
    'defaults to false on Linux with a display (DISPLAY=%j, WAYLAND_DISPLAY=%j)',
    (display, wayland) => {
      withPlatform('linux', () => {
        rs.stubEnv('DISPLAY', display);
        rs.stubEnv('WAYLAND_DISPLAY', wayland);

        expect(resolveBrowser()).toMatchObject({
          headless: false,
          screenshotFailures: false,
        });
      });
    },
  );

  it('preserves explicit browser.headless and browser.screenshotFailures overrides', () => {
    mockStdEnv.isCI = true;
    mockStdEnv.detectAgent.mockReturnValue({ name: 'claude' });

    withPlatform('linux', () => {
      rs.stubEnv('DISPLAY', undefined);
      rs.stubEnv('WAYLAND_DISPLAY', undefined);

      expect(
        resolveBrowser({
          enabled: true,
          provider: 'playwright',
          headless: false,
        }),
      ).toMatchObject({
        headless: false,
        screenshotFailures: false,
      });

      expect(
        resolveBrowser({
          enabled: true,
          provider: 'playwright',
          screenshotFailures: false,
        }),
      ).toMatchObject({
        headless: true,
        screenshotFailures: false,
      });
    });
  });

  it('applies the default consistently across Rstest projects while respecting per-project overrides', () => {
    mockStdEnv.detectAgent.mockReturnValue({ name: 'claude' });

    withPlatform('darwin', () => {
      const context = new Rstest(
        {
          cwd: __dirname,
          command: 'watch',
          projects: [
            {
              config: {
                name: 'default-browser',
                browser: { enabled: true, provider: 'playwright' },
              },
            },
            {
              config: {
                name: 'explicit-headed',
                browser: {
                  enabled: true,
                  provider: 'playwright',
                  headless: false,
                },
              },
            },
          ],
        },
        {},
      );

      expect(context.projects[0]!.normalizedConfig.browser).toMatchObject({
        headless: true,
        screenshotFailures: true,
      });
      expect(context.projects[1]!.normalizedConfig.browser).toMatchObject({
        headless: false,
        screenshotFailures: false,
      });
    });
  });

  it('preserves retry object config and replaces retry as a whole value across merges', () => {
    const condition = /ECONNRESET/i;
    const merged = withDefaultConfig({
      retry: { count: 2, delay: 100, condition },
    });
    expect(merged.retry).toEqual({ count: 2, delay: 100, condition });
    expect(
      typeof merged.retry === 'object' && merged.retry.condition,
    ).toBeInstanceOf(RegExp);

    expect(
      mergeRstestConfig(
        { retry: { count: 2, delay: 100, condition } },
        { retry: { count: 5 } },
      ).retry,
    ).toEqual({ count: 5 });

    expect(
      mergeRstestConfig(
        { retry: { count: 2, delay: 100, condition } },
        { retry: 0 },
      ).retry,
    ).toBe(0);
  });

  it('warns once and drops non-serializable retry.condition functions in config', async () => {
    const warnSpy = rs.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const inputs = await resolveRunnerInputs({
        result: {
          content: {
            retry: {
              count: 2,
              delay: 50,
              condition: (() => true) as unknown as RegExp,
            },
          },
          filePath: null,
          dependencies: [],
        },
        options: {},
        cwd: __dirname,
      });

      expect(inputs.result.content.retry).toEqual({
        count: 2,
        delay: 50,
        condition: undefined,
      });
      // Subsequent withDefaultConfig calls must not warn a second time.
      const normalized = withDefaultConfig(inputs.result.content);
      expect(normalized.retry).toEqual({
        count: 2,
        delay: 50,
        condition: undefined,
      });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[0]).toContain('retry.condition');
    } finally {
      warnSpy.mockRestore();
    }
  });
});
