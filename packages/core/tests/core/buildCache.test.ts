import type { Rspack } from '@rsbuild/core';
import { describe, expect, it } from '@rstest/core';
import { stabilizePersistentBuildCacheNames } from '../../src/core/build/buildCache';
import type { InternalProjectContext } from '../../src/types';

type BuildCacheContext = Parameters<
  typeof stabilizePersistentBuildCacheNames
>[0]['context'];

const createProject = (
  environmentName: string,
  overrides: Partial<InternalProjectContext['normalizedConfig']> = {},
): InternalProjectContext =>
  ({
    name: environmentName,
    environmentName,
    rootPath: `/repo/${environmentName}`,
    outputModule: true,
    _globalSetups: false,
    normalizedConfig: {
      name: environmentName,
      root: `/repo/${environmentName}`,
      browser: { enabled: false },
      coverage: { enabled: false },
      performance: {},
      ...overrides,
    },
  }) as unknown as InternalProjectContext;

const createContext = (projects: InternalProjectContext[]): BuildCacheContext =>
  ({
    rootPath: '/repo',
    command: 'run',
    normalizedConfig: { output: { distPath: { root: 'dist/.rstest-temp' } } },
    projects,
  }) as unknown as BuildCacheContext;

const createPersistentConfig = (
  name: string,
  options: {
    context?: string;
    directory?: string;
    mode?: Rspack.Configuration['mode'];
    cacheName?: string;
    location?: string;
  } = {},
): Rspack.Configuration => {
  const {
    context,
    directory = `/repo/${name}/node_modules/.cache/rstest-${name}`,
    cacheName,
    location,
  } = options;
  const mode = 'mode' in options ? options.mode : 'development';
  return {
    name,
    ...(context !== undefined ? { context } : {}),
    ...(mode !== undefined ? { mode } : {}),
    cache: {
      type: 'persistent',
      ...(cacheName !== undefined ? { name: cacheName } : {}),
      storage: {
        type: 'filesystem',
        ...(directory !== undefined ? { directory } : {}),
        ...(location !== undefined ? { location } : {}),
      },
    },
  };
};

const getCacheName = (config: Rspack.Configuration): string | undefined =>
  typeof config.cache === 'object' &&
  config.cache !== null &&
  config.cache.type === 'persistent'
    ? config.cache.name
    : undefined;

describe('stabilizePersistentBuildCacheNames', () => {
  it('preserves default single-project rstest-development cache naming', () => {
    const project = createProject('rstest', {
      performance: { buildCache: true },
    });
    const config = createPersistentConfig('rstest', {
      directory: '/repo/.cache/build-cache-fixture',
    });

    expect(
      stabilizePersistentBuildCacheNames({
        bundlerConfigs: [config],
        context: createContext([project]),
      }),
    ).toBe(1);
    expect(getCacheName(config)).toBe('rstest-development');
  });

  it('keeps cache names identical across [A, B], [B, A], and filtered [B] runs', () => {
    const projectA = createProject('apps_a', {
      performance: { buildCache: true },
    });
    const projectB = createProject('apps_b', {
      performance: { buildCache: true },
    });
    const fullContext = createContext([projectA, projectB]);
    const filteredContext = createContext([projectB]);

    const configsAB = [
      createPersistentConfig('apps_a'),
      createPersistentConfig('apps_b'),
    ];
    const configsBA = [
      createPersistentConfig('apps_b'),
      createPersistentConfig('apps_a'),
    ];
    const configsFilteredB = [createPersistentConfig('apps_b')];

    expect(
      stabilizePersistentBuildCacheNames({
        bundlerConfigs: configsAB,
        context: fullContext,
      }),
    ).toBe(2);
    expect(
      stabilizePersistentBuildCacheNames({
        bundlerConfigs: configsBA,
        context: fullContext,
      }),
    ).toBe(2);
    expect(
      stabilizePersistentBuildCacheNames({
        bundlerConfigs: configsFilteredB,
        context: filteredContext,
      }),
    ).toBe(1);

    expect(getCacheName(configsAB[0]!)).toBe('apps_a-development');
    expect(getCacheName(configsAB[1]!)).toBe('apps_b-development');
    expect(getCacheName(configsBA[0]!)).toBe('apps_b-development');
    expect(getCacheName(configsBA[1]!)).toBe('apps_a-development');
    expect(getCacheName(configsFilteredB[0]!)).toBe('apps_b-development');
  });

  it('uses already-normalized environment names directly so a$b and a_b stay distinct', () => {
    const sharedDir = '/repo/shared-cache';
    const projectDollar = createProject('a$b', {
      performance: { buildCache: { cacheDirectory: sharedDir } },
    });
    const projectUnderscore = createProject('a_b', {
      performance: { buildCache: { cacheDirectory: sharedDir } },
    });

    const combined = [
      createPersistentConfig('a$b', { directory: sharedDir }),
      createPersistentConfig('a_b', { directory: sharedDir }),
    ];
    const filteredDollar = [
      createPersistentConfig('a$b', { directory: sharedDir }),
    ];
    const filteredUnderscore = [
      createPersistentConfig('a_b', { directory: sharedDir }),
    ];

    expect(
      stabilizePersistentBuildCacheNames({
        bundlerConfigs: combined,
        context: createContext([projectDollar, projectUnderscore]),
      }),
    ).toBe(2);
    expect(
      stabilizePersistentBuildCacheNames({
        bundlerConfigs: filteredDollar,
        context: createContext([projectDollar]),
      }),
    ).toBe(1);
    expect(
      stabilizePersistentBuildCacheNames({
        bundlerConfigs: filteredUnderscore,
        context: createContext([projectUnderscore]),
      }),
    ).toBe(1);

    expect(getCacheName(combined[0]!)).toBe('a$b-development');
    expect(getCacheName(combined[1]!)).toBe('a_b-development');
    expect(getCacheName(filteredDollar[0]!)).toBe('a$b-development');
    expect(getCacheName(filteredUnderscore[0]!)).toBe('a_b-development');
  });

  it('leaves explicit cache.name, explicit storage.location, memory caches, and non-buildCache configs untouched', () => {
    const explicitNameProject = createProject('explicit_name', {
      performance: { buildCache: true },
    });
    const explicitLocationProject = createProject('explicit_location', {
      performance: { buildCache: true },
    });
    const memoryProject = createProject('memory_only', {
      performance: { buildCache: true },
    });
    const optedOutProject = createProject('opted_out', {
      performance: { buildCache: false },
    });

    const explicitNameConfig = createPersistentConfig('explicit_name', {
      cacheName: 'user-custom-cache',
    });
    const explicitLocationConfig = createPersistentConfig('explicit_location', {
      location: '/repo/custom-location',
    });
    const memoryConfig: Rspack.Configuration = {
      name: 'memory_only',
      mode: 'development',
      cache: { type: 'memory' },
    };
    const optedOutConfig = createPersistentConfig('opted_out');

    expect(
      stabilizePersistentBuildCacheNames({
        bundlerConfigs: [
          explicitNameConfig,
          explicitLocationConfig,
          memoryConfig,
          optedOutConfig,
        ],
        context: createContext([
          explicitNameProject,
          explicitLocationProject,
          memoryProject,
          optedOutProject,
        ]),
      }),
    ).toBe(0);

    expect(getCacheName(explicitNameConfig)).toBe('user-custom-cache');
    expect(getCacheName(explicitLocationConfig)).toBeUndefined();
    expect(memoryConfig.cache).toEqual({ type: 'memory' });
    expect(getCacheName(optedOutConfig)).toBeUndefined();
  });

  it('falls back safely on case-insensitive storage collisions while stabilizing non-colliding siblings', () => {
    const sharedDir = '/repo/shared-cache';
    const upper = createProject('App', {
      performance: { buildCache: { cacheDirectory: sharedDir } },
    });
    const lower = createProject('app', {
      performance: { buildCache: { cacheDirectory: sharedDir } },
    });
    const sibling = createProject('other', {
      performance: { buildCache: { cacheDirectory: sharedDir } },
    });

    const configs = [
      createPersistentConfig('App', { directory: sharedDir }),
      createPersistentConfig('app', { directory: sharedDir }),
      createPersistentConfig('other', { directory: sharedDir }),
    ];

    expect(
      stabilizePersistentBuildCacheNames({
        bundlerConfigs: configs,
        context: createContext([upper, lower, sibling]),
      }),
    ).toBe(1);

    expect(getCacheName(configs[0]!)).toBeUndefined();
    expect(getCacheName(configs[1]!)).toBeUndefined();
    expect(getCacheName(configs[2]!)).toBe('other-development');
  });

  it('falls back when a proposed cache path collides with an explicit location, explicit name, or skipped compiler default', () => {
    const sharedDir = '/repo/shared-cache';
    const explicitLocProject = createProject('custom_loc', {
      performance: { buildCache: { cacheDirectory: sharedDir } },
    });
    const targetFromLoc = createProject('Alpha', {
      performance: { buildCache: { cacheDirectory: sharedDir } },
    });
    const explicitNameProject = createProject('custom_name', {
      performance: { buildCache: { cacheDirectory: sharedDir } },
    });
    const targetFromName = createProject('Beta', {
      performance: { buildCache: { cacheDirectory: sharedDir } },
    });
    const optedOutProject = createProject('gamma', {
      performance: { buildCache: false },
    });
    const targetFromDefault = createProject('Gamma', {
      performance: { buildCache: { cacheDirectory: sharedDir } },
    });

    // Place optedOutProject at index 0 so Rspack defaults it to `gamma-development`.
    const configs = [
      createPersistentConfig('gamma', { directory: sharedDir }),
      createPersistentConfig('Gamma', { directory: sharedDir }),
      createPersistentConfig('custom_loc', {
        directory: sharedDir,
        location: `${sharedDir}/alpha-development`,
      }),
      createPersistentConfig('Alpha', { directory: sharedDir }),
      createPersistentConfig('custom_name', {
        directory: sharedDir,
        cacheName: 'beta-development',
      }),
      createPersistentConfig('Beta', { directory: sharedDir }),
    ];

    expect(
      stabilizePersistentBuildCacheNames({
        bundlerConfigs: configs,
        context: createContext([
          optedOutProject,
          targetFromDefault,
          explicitLocProject,
          targetFromLoc,
          explicitNameProject,
          targetFromName,
        ]),
      }),
    ).toBe(0);

    expect(getCacheName(configs[1]!)).toBeUndefined();
    expect(getCacheName(configs[3]!)).toBeUndefined();
    expect(getCacheName(configs[5]!)).toBeUndefined();
    expect(getCacheName(configs[4]!)).toBe('beta-development');
  });

  it('resolves relative storage locations and directories against each compiler context', () => {
    const projectContext = '/repo/pkg-a';
    const projectA = createProject('alpha', {
      performance: { buildCache: true },
    });
    const projectB = createProject('beta', {
      performance: { buildCache: true },
    });
    const projectNoMode = createProject('gamma', {
      performance: { buildCache: false },
    });
    const projectProd = createProject('Gamma', {
      performance: { buildCache: true },
    });

    // Relative `storage.location` resolves against `config.context` (`/repo/pkg-a`),
    // colliding with `beta`'s resolved `/repo/pkg-a/.cache/beta-development`.
    const relativeLocationConfigs = [
      createPersistentConfig('alpha', {
        context: projectContext,
        directory: '.cache',
        location: '.cache/beta-development',
      }),
      createPersistentConfig('beta', {
        context: projectContext,
        directory: `${projectContext}/.cache`,
      }),
    ];

    expect(
      stabilizePersistentBuildCacheNames({
        bundlerConfigs: relativeLocationConfigs,
        context: createContext([projectA, projectB]),
      }),
    ).toBe(0);
    expect(getCacheName(relativeLocationConfigs[1]!)).toBeUndefined();

    // Missing `mode` defaults to `'production'` in Rspack; a skipped compiler at
    // index 0 with omitted mode collides with a production candidate of the same name.
    const defaultModeConfigs = [
      createPersistentConfig('gamma', {
        context: projectContext,
        directory: '.cache',
        mode: undefined,
      }),
      createPersistentConfig('Gamma', {
        context: projectContext,
        directory: `${projectContext}/.cache`,
        mode: 'production',
      }),
    ];

    expect(
      stabilizePersistentBuildCacheNames({
        bundlerConfigs: defaultModeConfigs,
        context: createContext([projectNoMode, projectProd]),
      }),
    ).toBe(0);
    expect(getCacheName(defaultModeConfigs[1]!)).toBeUndefined();
  });

  it('skips browser globalSetup compilers so they keep Rspack default naming separate from web builds', () => {
    const sharedDir = '/repo/shared-browser-cache';
    const browserAlpha = createProject('browser_alpha', {
      browser: {
        enabled: true,
      } as InternalProjectContext['normalizedConfig']['browser'],
      performance: { buildCache: { cacheDirectory: sharedDir } },
    });
    const browserBeta = createProject('browser_beta', {
      browser: {
        enabled: true,
      } as InternalProjectContext['normalizedConfig']['browser'],
      performance: { buildCache: { cacheDirectory: sharedDir } },
    });
    const nodeSibling = createProject('Browser_Alpha', {
      performance: { buildCache: { cacheDirectory: sharedDir } },
    });
    const safeNodeSibling = createProject('node_ok', {
      performance: { buildCache: { cacheDirectory: sharedDir } },
    });

    const configs = [
      createPersistentConfig('browser_alpha', { directory: sharedDir }),
      createPersistentConfig('browser_beta', { directory: sharedDir }),
      createPersistentConfig('Browser_Alpha', { directory: sharedDir }),
      createPersistentConfig('node_ok', { directory: sharedDir }),
    ];

    expect(
      stabilizePersistentBuildCacheNames({
        bundlerConfigs: configs,
        context: createContext([
          browserAlpha,
          browserBeta,
          nodeSibling,
          safeNodeSibling,
        ]),
      }),
    ).toBe(1);

    // Both browser globalSetup compilers keep Rspack's default naming
    // (`browser_beta` keeps its `-1` index suffix separate from its web build),
    // `Browser_Alpha` falls back due to colliding with `browser_alpha-development`,
    // and the non-colliding Node sibling still gets stabilized.
    expect(getCacheName(configs[0]!)).toBeUndefined();
    expect(getCacheName(configs[1]!)).toBeUndefined();
    expect(getCacheName(configs[2]!)).toBeUndefined();
    expect(getCacheName(configs[3]!)).toBe('node_ok-development');
  });
});
