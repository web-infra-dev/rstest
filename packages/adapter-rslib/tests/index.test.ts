import { existsSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from '@rstest/core';
import { withRslibConfig } from '../src';

describe('withRslibConfig', () => {
  const testConfigPath = join(__dirname, 'test-temp-rslib.config.ts');
  const testConfigContent = `
import { defineConfig } from '@rslib/core';

export default defineConfig({
  lib: [{ format: 'esm', id: 'test-lib' }],
  performance: {
    buildCache: {
      cacheDirectory: '.cache/from-file',
      cacheDigest: ['file-digest'],
      buildDependencies: ['./cache-extra.ts']
    }
  },
  source: {
    assetsInclude: /\\.json5$/,
    define: {
      'process.env.NODE_ENV': '"test"'
    },
    transformImport: [
      {
        libraryName: 'lodash',
        libraryDirectory: '.',
        camelToDashComponentName: false
      }
    ]
  },
  resolve: {
    alias: {
      '@': './src'
    }
  }
});
  `;

  beforeEach(() => {
    // Create a temporary rslib config file for testing
    writeFileSync(testConfigPath, testConfigContent);
  });

  afterEach(() => {
    // Clean up test config file
    if (existsSync(testConfigPath)) {
      unlinkSync(testConfigPath);
    }
  });

  it('should load and convert rslib config to rstest config', async () => {
    const config = await withRslibConfig({
      configPath: testConfigPath,
    })({});

    expect(config).toBeDefined();
    expect(config.source?.assetsInclude).toEqual(/\.json5$/);
    expect(config.source?.define).toEqual({
      'process.env.NODE_ENV': '"test"',
    });
    expect(config.source?.transformImport).toEqual([
      {
        libraryName: 'lodash',
        libraryDirectory: '.',
        camelToDashComponentName: false,
      },
    ]);
    expect(config.resolve?.alias).toEqual({
      '@': './src',
    });
    expect((config as any).performance?.buildCache).toEqual({
      cacheDirectory: '.cache/from-file',
      cacheDigest: ['file-digest'],
      buildDependencies: [join(__dirname, 'cache-extra.ts'), testConfigPath],
    });
    expect(config.forceRerunTriggers).toEqual([testConfigPath]);
    expect(config.testEnvironment).toBe('node');
  });

  it('should add rslib config file as dependency for boolean build cache', async () => {
    writeFileSync(
      testConfigPath,
      `
import { defineConfig } from '@rslib/core';

export default defineConfig({
  performance: {
    buildCache: true
  }
});
  `,
    );

    const config = await withRslibConfig({
      configPath: testConfigPath,
    })({});

    expect((config as any).performance?.buildCache).toEqual({
      buildDependencies: [testConfigPath],
    });
  });

  it('should allow modification of rslib config', async () => {
    const config = await withRslibConfig({
      configPath: testConfigPath,
      modifyLibConfig: (libConfig) => ({
        ...libConfig,
        source: {
          ...libConfig.source,
          define: {
            ...libConfig.source?.define,
            'process.env.CUSTOM': '"custom-value"',
          },
        },
      }),
    })({});

    expect(config.source?.define).toEqual({
      'process.env.NODE_ENV': '"test"',
      'process.env.CUSTOM': '"custom-value"',
    });
    expect((config as any).performance?.buildCache).toEqual({
      cacheDirectory: '.cache/from-file',
      cacheDigest: ['file-digest'],
      buildDependencies: [join(__dirname, 'cache-extra.ts'), testConfigPath],
    });
  });

  it('should allow in-place modification returning void without mutating inline config', async () => {
    const keepPlugin = {
      name: 'custom-plugin',
      setup: () => {},
    };
    const inlineConfig = {
      plugins: [keepPlugin],
      source: {
        define: {
          'process.env.NODE_ENV': '"test"',
          REMOVE_ME: '"yes"',
        },
      },
      output: {
        target: 'node' as const,
      },
    };

    const config = await withRslibConfig({
      config: inlineConfig,
      modifyLibConfig: (libConfig) => {
        delete libConfig.source?.define?.REMOVE_ME;
        if (libConfig.output) {
          libConfig.output.target = 'web';
        }
      },
    })({});

    expect(config.source?.define).toEqual({
      'process.env.NODE_ENV': '"test"',
    });
    expect(config.testEnvironment).toBe('happy-dom');
    expect(config.plugins?.[0]).toBe(keepPlugin);
    expect(inlineConfig.source.define).toEqual({
      'process.env.NODE_ENV': '"test"',
      REMOVE_ME: '"yes"',
    });
    expect(inlineConfig.output.target).toBe('node');
  });

  it('should remove build-only plugins in the test environment', async () => {
    const keepPlugin = {
      name: 'custom-plugin',
      setup: () => {},
    };

    const config = await withRslibConfig({
      config: {
        plugins: [
          { name: 'rsbuild:dts', setup: () => {} },
          { name: 'rsbuild:type-check', setup: () => {} },
          { name: 'rsbuild:less', setup: () => {} },
          keepPlugin,
        ],
      },
    })({});

    expect(config.plugins).toHaveLength(5);
    expect(config.plugins?.[0]).toMatchObject({ name: 'rsbuild:dts' });
    expect(config.plugins?.[2]).toMatchObject({ name: 'rsbuild:less' });
    expect(config.plugins?.[3]).toBe(keepPlugin);
    expect(config.plugins?.[4]).toMatchObject({
      name: 'rslib-adapter:remove-useless-plugins',
      remove: ['rsbuild:dts', 'rsbuild:type-check'],
    });
  });

  it('should use inline rslib config before configPath', async () => {
    const inlineConfigPath = join(__dirname, 'missing-inline-rslib.config.ts');
    const config = await withRslibConfig({
      configPath: inlineConfigPath,
      config: {
        lib: [{ format: 'esm' }],
        performance: {
          buildCache: true,
        },
        source: {
          define: {
            INLINE_CONFIG: '"inline"',
          },
        },
      },
    })({});

    expect(config.source?.define).toEqual({
      INLINE_CONFIG: '"inline"',
    });
    expect(config.forceRerunTriggers).toEqual([inlineConfigPath]);
    expect((config as any).performance?.buildCache).toEqual({
      buildDependencies: [inlineConfigPath],
    });
  });

  it('runs modifyLibConfig synchronously for inline config before sibling extends factories', async () => {
    let sharedState = 'before';
    let observedState: string | undefined;

    await Promise.all([
      withRslibConfig({
        config: {
          source: {
            decorators: {
              version: '2022-03',
            },
          },
        },
        modifyLibConfig: (libConfig) => {
          observedState = sharedState;
          return libConfig;
        },
      })({}),
      (async () => {
        sharedState = 'after';
        return {};
      })(),
    ]);

    expect(observedState).toBe('before');
  });

  it('should throw error when config file not found', async () => {
    await expect(() =>
      withRslibConfig({
        configPath: './non-existent.config.ts',
      })({}),
    ).rejects.toThrowError(/Cannot find config file:.*non-existent.config.ts/);
  });
});
