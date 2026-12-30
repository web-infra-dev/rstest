import { describe, expect, it } from '@rstest/core';
import { join } from 'pathe';
import { createCli } from '../../src/cli/commands';
import {
  type CommonOptions,
  mergeWithCLIOptions,
  resolveProjects,
} from '../../src/cli/init';
import type { InlineProjectConfig, RstestConfig } from '../../src/types';

const rootPath = join(__dirname, '../..');

describe('mergeWithCLIOptions', () => {
  it('keeps environment options only when the CLI selects the same environment', () => {
    const testEnvironment = {
      name: 'jsdom',
      options: { url: 'https://example.com/' },
      prebundle: false,
    } satisfies RstestConfig['testEnvironment'];

    expect(
      mergeWithCLIOptions({ testEnvironment }, { testEnvironment: 'jsdom' })
        .testEnvironment,
    ).toEqual(testEnvironment);
    expect(
      mergeWithCLIOptions({ testEnvironment }, { testEnvironment: 'node' })
        .testEnvironment,
    ).toBe('node');
  });

  it('merges browser screenshot failure overrides', () => {
    const config = mergeWithCLIOptions(
      { browser: { provider: 'playwright', screenshotFailures: true } },
      { browser: { screenshotFailures: false } },
    );

    expect(config.browser?.screenshotFailures).toBe(false);
  });

  it('enables screenshot history from run options', () => {
    const config = mergeWithCLIOptions(
      { browser: { provider: 'playwright', screenshotFailures: false } },
      { browser: { screenshotFailures: { clean: false } } },
    );
    expect(config.browser?.screenshotFailures).toEqual({ clean: false });
  });

  it('only overrides the screenshot cleanup policy when clean is specified', () => {
    for (const override of [{}, { clean: undefined }, { clean: true }]) {
      const config = mergeWithCLIOptions(
        {
          browser: {
            provider: 'playwright',
            screenshotFailures: { clean: false },
          },
        },
        { browser: { screenshotFailures: override } },
      );
      expect(config.browser?.screenshotFailures).toEqual({
        clean: override.clean ?? false,
      });
    }
  });

  it('overrides project repeats from CLI, including zero', async () => {
    const projects = await resolveProjects({
      config: {
        repeats: 2,
        projects: [{ name: 'inherited' }, { name: 'own', repeats: 3 }],
      },
      root: rootPath,
      options: { repeats: 0 },
    });
    expect(projects.map((project) => project.config.repeats)).toEqual([0, 0]);
    expect(mergeWithCLIOptions({ repeats: 2 }, {}).repeats).toBe(2);
  });

  it('merges and coerces allowOnly CLI overrides across projects', async () => {
    expect(mergeWithCLIOptions({}, { allowOnly: true }).allowOnly).toBe(true);
    expect(mergeWithCLIOptions({}, { allowOnly: false }).allowOnly).toBe(false);
    expect(mergeWithCLIOptions({}, { allowOnly: 'true' }).allowOnly).toBe(true);
    expect(mergeWithCLIOptions({}, { allowOnly: 'false' }).allowOnly).toBe(
      false,
    );
    expect(mergeWithCLIOptions({ allowOnly: false }, {}).allowOnly).toBe(false);

    const projects = await resolveProjects({
      config: {
        allowOnly: true,
        projects: [
          { name: 'strict', allowOnly: false },
          { name: 'relaxed', allowOnly: true },
        ],
      },
      root: rootPath,
      options: { allowOnly: false },
    });
    expect(projects.map((project) => project.config.allowOnly)).toEqual([
      false,
      false,
    ]);
  });

  it('creates simple nested build config objects from CLI', () => {
    const config = mergeWithCLIOptions(
      {},
      {
        source: {
          tsconfigPath: 'tsconfig.cli.json',
        },
        dev: {
          writeToDisk: true,
        },
        output: {
          emitAssets: false,
          cleanDistPath: true,
          module: false,
        },
      },
    );

    expect(config).toEqual({
      source: {
        tsconfigPath: 'tsconfig.cli.json',
      },
      dev: {
        writeToDisk: true,
      },
      output: {
        emitAssets: false,
        cleanDistPath: true,
        module: false,
      },
    });
  });

  it('preserves nested build config fields that are not supported by CLI', () => {
    const config = mergeWithCLIOptions(
      {
        source: {
          define: {
            BASE_URL: JSON.stringify('https://example.com'),
          },
        },
        output: {
          cssModules: {
            localIdentName: '[local]-[hash:base64:6]',
          },
          externals: ['react'],
        },
      },
      {
        source: {
          tsconfigPath: 'tsconfig.cli.json',
        },
        output: {
          emitAssets: false,
        },
      },
    );

    expect(config).toMatchObject({
      source: {
        define: {
          BASE_URL: JSON.stringify('https://example.com'),
        },
        tsconfigPath: 'tsconfig.cli.json',
      },
      output: {
        cssModules: {
          localIdentName: '[local]-[hash:base64:6]',
        },
        externals: ['react'],
        emitAssets: false,
      },
    });
  });

  it('merges simple nested build options from CLI', () => {
    const config = mergeWithCLIOptions(
      {
        includeTaskLocation: false,
        source: {
          tsconfigPath: 'base.tsconfig.json',
        },
        dev: {
          writeToDisk: false,
        },
        output: {
          emitAssets: true,
          cleanDistPath: true,
          module: true,
        },
      },
      {
        includeTaskLocation: true,
        source: {
          tsconfigPath: 'cli.tsconfig.json',
        },
        dev: {
          writeToDisk: true,
        },
        output: {
          emitAssets: false,
          cleanDistPath: false,
          module: false,
        },
      },
    );

    expect(config).toMatchObject({
      includeTaskLocation: true,
      source: {
        tsconfigPath: 'cli.tsconfig.json',
      },
      dev: {
        writeToDisk: true,
      },
      output: {
        emitAssets: false,
        cleanDistPath: false,
        module: false,
      },
    });
  });

  it('ignores a `shard` field carried by the config file', () => {
    const config = mergeWithCLIOptions({ shard: { count: 2, index: 1 } }, {});

    expect(config.shard).toBeUndefined();
  });

  it('populates `shard` only from the --shard CLI flag', () => {
    const config = mergeWithCLIOptions(
      { shard: { count: 2, index: 1 } },
      { shard: '1/3' },
    );

    expect(config.shard).toEqual({ index: 1, count: 3 });
  });

  it('merges pool.memoryLimit without replacing existing pool fields', () => {
    const config = mergeWithCLIOptions(
      { pool: { type: 'vmThreads', maxWorkers: 2 } },
      { pool: { memoryLimit: '256MB' } },
    );

    expect(config.pool).toEqual({
      type: 'vmThreads',
      maxWorkers: 2,
      memoryLimit: '256MB',
    });
  });
  it.each(['1.5/2', '1/2.5'])(
    'rejects a non-integer --shard value: %s',
    (shard) => {
      expect(() => mergeWithCLIOptions({}, { shard })).toThrow(
        `Invalid shard option: ${shard}`,
      );
    },
  );

  it.each([
    { changed: false, passWithNoTests: undefined },
    { changed: true, passWithNoTests: true },
    { changed: 'main', passWithNoTests: true },
  ])(
    'sets passWithNoTests to $passWithNoTests for changed: $changed',
    ({ changed, passWithNoTests }) => {
      const config = mergeWithCLIOptions({}, { changed });

      expect(config.passWithNoTests).toBe(passWithNoTests);
    },
  );
});

describe('resolveProjects', () => {
  describe('inline project extends', () => {
    it('should handle inline project with extends as object', async () => {
      const config: RstestConfig = {
        projects: [
          {
            name: 'test-project',
            extends: {
              testEnvironment: 'jsdom',
              globals: true,
              include: ['**/*.test.ts'],
            },
            testTimeout: 10000,
          },
        ],
      };

      const projects = await resolveProjects({
        config,
        root: rootPath,
        options: {},
      });

      expect(projects).toHaveLength(1);
      expect(projects[0]!.config.name).toBe('test-project');
      expect(projects[0]!.config.testEnvironment).toBe('jsdom');
      expect(projects[0]!.config.globals).toBe(true);
      expect(projects[0]!.config.include).toEqual(['**/*.test.ts']);
      expect(projects[0]!.config.testTimeout).toBe(10000);
    });

    it('should handle inline project with extends as async function', async () => {
      const config: RstestConfig = {
        projects: [
          {
            name: 'test-project',
            extends: async (userConfig) => {
              // Verify userConfig is passed correctly
              expect(userConfig.testTimeout).toBe(10000);
              return {
                testEnvironment: 'jsdom',
                globals: true,
              };
            },
            testTimeout: 10000,
          },
        ],
      };

      const projects = await resolveProjects({
        config,
        root: rootPath,
        options: {},
      });

      expect(projects).toHaveLength(1);
      expect(projects[0]!.config.testEnvironment).toBe('jsdom');
      expect(projects[0]!.config.globals).toBe(true);
      expect(projects[0]!.config.testTimeout).toBe(10000);
    });

    it('should override extends config with local project config', async () => {
      const config: RstestConfig = {
        projects: [
          {
            name: 'test-project',
            extends: {
              testEnvironment: 'jsdom',
              testTimeout: 5000,
              globals: true,
            },
            testTimeout: 10000, // Should override extends
          },
        ],
      };

      const projects = await resolveProjects({
        config,
        root: rootPath,
        options: {},
      });

      expect(projects).toHaveLength(1);
      expect(projects[0]!.config.testEnvironment).toBe('jsdom');
      expect(projects[0]!.config.testTimeout).toBe(10000); // Overridden by local config
      expect(projects[0]!.config.globals).toBe(true);
    });

    it('should filter out projects field from extends', async () => {
      const config: RstestConfig = {
        projects: [
          {
            name: 'test-project',
            extends: {
              testEnvironment: 'jsdom',
              projects: ['some-nested-project'], // Should be filtered out
            } as RstestConfig,
          },
        ],
      };

      const projects = await resolveProjects({
        config,
        root: rootPath,
        options: {},
      });

      expect(projects).toHaveLength(1);
      expect(projects[0]!.config.testEnvironment).toBe('jsdom');
      expect(projects[0]!.config.projects).toBeUndefined();
    });

    it('should handle multiple inline projects with extends', async () => {
      const config: RstestConfig = {
        projects: [
          {
            name: 'project-a',
            extends: {
              testEnvironment: 'jsdom',
            },
            testTimeout: 5000,
          },
          {
            name: 'project-b',
            extends: {
              testEnvironment: 'node',
            },
            testTimeout: 10000,
          },
        ],
      };

      const projects = await resolveProjects({
        config,
        root: rootPath,
        options: {},
      });

      expect(projects).toHaveLength(2);

      const projectA = projects.find((p) => p.config.name === 'project-a');
      const projectB = projects.find((p) => p.config.name === 'project-b');

      expect(projectA!.config.testEnvironment).toBe('jsdom');
      expect(projectA!.config.testTimeout).toBe(5000);

      expect(projectB!.config.testEnvironment).toBe('node');
      expect(projectB!.config.testTimeout).toBe(10000);
    });

    it('should handle inline project with extends function receiving frozen config', async () => {
      const config: RstestConfig = {
        projects: [
          {
            name: 'test-project',
            testTimeout: 10000,
            extends: (userConfig) => {
              // Verify userConfig is frozen
              expect(Object.isFrozen(userConfig)).toBe(true);

              // Attempting to modify should throw in strict mode
              expect(() => {
                (userConfig as any).testTimeout = 20000;
              }).toThrow();

              return {
                testEnvironment: 'jsdom',
              };
            },
          },
        ],
      };

      const projects = await resolveProjects({
        config,
        root: rootPath,
        options: {},
      });

      expect(projects).toHaveLength(1);
      expect(projects[0]!.config.testEnvironment).toBe('jsdom');
      expect(projects[0]!.config.testTimeout).toBe(10000); // Original value unchanged
    });

    it('should handle inline project without extends', async () => {
      const config: RstestConfig = {
        projects: [
          {
            name: 'test-project',
            testTimeout: 10000,
            testEnvironment: 'node',
          },
        ],
      };

      const projects = await resolveProjects({
        config,
        root: rootPath,
        options: {},
      });

      expect(projects).toHaveLength(1);
      expect(projects[0]!.config.name).toBe('test-project');
      expect(projects[0]!.config.testTimeout).toBe(10000);
      expect(projects[0]!.config.testEnvironment).toBe('node');
    });

    it('should apply CLI options after extends merge', async () => {
      const config: RstestConfig = {
        projects: [
          {
            name: 'test-project',
            extends: {
              testTimeout: 5000,
            },
            testTimeout: 10000,
          },
        ],
      };

      const projects = await resolveProjects({
        config,
        root: rootPath,
        options: {
          testTimeout: 15000, // CLI option should take precedence
        },
      });

      expect(projects).toHaveLength(1);
      expect(projects[0]!.config.testTimeout).toBe(15000);
    });

    it('should handle inline project with extends as array', async () => {
      const config: RstestConfig = {
        projects: [
          {
            name: 'test-project',
            extends: [
              {
                testEnvironment: 'jsdom',
                setupFiles: ['./setup-a.ts'],
                source: {
                  define: {
                    BASE_URL: '"https://example.com"',
                  },
                },
              },
              {
                globals: true,
                setupFiles: ['./setup-b.ts'],
                source: {
                  define: {
                    API_URL: '"https://api.example.com"',
                  },
                },
              },
            ],
            testTimeout: 10000,
          },
        ],
      };

      const projects = await resolveProjects({
        config,
        root: rootPath,
        options: {},
      });

      expect(projects).toHaveLength(1);
      expect(projects[0]!.config.testEnvironment).toBe('jsdom');
      expect(projects[0]!.config.globals).toBe(true);
      expect(projects[0]!.config.testTimeout).toBe(10000);
      expect(projects[0]!.config.setupFiles).toEqual([
        './setup-a.ts',
        './setup-b.ts',
      ]);
      expect(projects[0]!.config.source).toEqual({
        define: {
          BASE_URL: '"https://example.com"',
          API_URL: '"https://api.example.com"',
        },
      });
    });

    it('should pass the original project config to every extends function in arrays', async () => {
      const config: RstestConfig = {
        projects: [
          {
            name: 'test-project',
            testTimeout: 10000,
            retry: 2,
            extends: [
              (userConfig) => {
                expect(Object.isFrozen(userConfig)).toBe(true);
                expect(userConfig.testTimeout).toBe(10000);
                expect(userConfig.retry).toBe(2);
                expect(userConfig.testEnvironment).toBeUndefined();

                return {
                  testEnvironment: 'jsdom',
                };
              },
              (userConfig) => {
                expect(Object.isFrozen(userConfig)).toBe(true);
                expect(userConfig.testTimeout).toBe(10000);
                expect(userConfig.retry).toBe(2);
                expect(userConfig.testEnvironment).toBeUndefined();

                return {
                  globals: true,
                };
              },
            ],
          },
        ],
      };

      const projects = await resolveProjects({
        config,
        root: rootPath,
        options: {},
      });

      expect(projects).toHaveLength(1);
      expect(projects[0]!.config.testEnvironment).toBe('jsdom');
      expect(projects[0]!.config.globals).toBe(true);
      expect(projects[0]!.config.testTimeout).toBe(10000);
      expect(projects[0]!.config.retry).toBe(2);
    });
  });

  describe('browser CLI options', () => {
    it('should apply --browser shorthand (boolean)', async () => {
      const config: RstestConfig = {
        projects: [{ name: 'test-project' }],
      };

      // --browser sets browser to true, --no-browser sets to false
      const enabledProjects = await resolveProjects({
        config,
        root: rootPath,
        options: { browser: true },
      });
      expect(enabledProjects[0]!.config.browser?.enabled).toBe(true);

      const disabledProjects = await resolveProjects({
        config: {
          projects: [
            {
              name: 'test-project',
              browser: { enabled: true, provider: 'playwright' },
            },
          ],
        },
        root: rootPath,
        options: { browser: false },
      });
      expect(disabledProjects[0]!.config.browser?.enabled).toBe(false);
    });

    it('should apply all browser.* options from CLI', async () => {
      const config: RstestConfig = {
        projects: [{ name: 'test-project' }],
      };

      const projects = await resolveProjects({
        config,
        root: rootPath,
        options: {
          browser: {
            enabled: true,
            instances: 'webkit',
            headless: false,
            port: 4000,
            strictPort: true,
          },
        },
      });

      expect(projects[0]!.config.browser).toEqual({
        enabled: true,
        provider: 'playwright',
        cliInstances: ['webkit'],
        headless: false,
        port: 4000,
        strictPort: true,
      });
    });

    it('should override config browser options with CLI options', async () => {
      const config: RstestConfig = {
        projects: [
          {
            name: 'test-project',
            browser: {
              enabled: true,
              provider: 'playwright',
              instances: [
                { browserName: 'chromium' },
                { browserName: 'firefox' },
              ],
              headless: true,
              port: 5000,
            },
          },
        ],
      };

      const projects = await resolveProjects({
        config,
        root: rootPath,
        options: {
          browser: { instances: 'firefox', port: 6000 },
        },
      });

      expect(projects[0]!.config.browser).toMatchObject({
        enabled: true, // preserved from config
        cliInstances: ['firefox'], // selected by CLI
        headless: true, // preserved from config
        port: 6000, // overridden by CLI
      });
    });

    it('should apply browser.viewport from run options and keep it when omitted', async () => {
      const createConfig = (): RstestConfig => ({
        projects: [
          {
            name: 'test-project',
            browser: {
              enabled: true,
              provider: 'playwright',
              viewport: { width: 800, height: 600 },
            },
          },
        ],
      });

      const overridden = await resolveProjects({
        config: createConfig(),
        root: rootPath,
        options: { browser: { viewport: { width: 1024, height: 768 } } },
      });
      expect(overridden[0]!.config.browser?.viewport).toEqual({
        width: 1024,
        height: 768,
      });

      const kept = await resolveProjects({
        config: createConfig(),
        root: rootPath,
        options: { browser: { headless: true } },
      });
      expect(kept[0]!.config.browser?.viewport).toEqual({
        width: 800,
        height: 600,
      });
    });

    it('should override browser provider options with CLI options', async () => {
      const config: RstestConfig = {
        projects: [
          {
            name: 'test-project',
            browser: {
              enabled: true,
              provider: 'playwright',
              providerOptions: {
                launch: {
                  channel: 'chromium',
                },
              },
            },
          },
        ],
      };

      const projects = await resolveProjects({
        config,
        root: rootPath,
        options: {
          browser: {
            providerOptions: {
              launch: {
                channel: 'chrome',
              },
            },
          },
        },
      });

      expect(projects[0]!.config.browser!.providerOptions).toEqual({
        launch: {
          channel: 'chrome',
        },
      });
    });

    it('should deep-merge browser provider options instead of replacing the config object', async () => {
      const config: RstestConfig = {
        projects: [
          {
            name: 'test-project',
            browser: {
              enabled: true,
              provider: 'playwright',
              providerOptions: {
                launch: {
                  channel: 'chromium',
                  args: ['--no-sandbox'],
                },
                context: {
                  locale: 'en-US',
                },
              },
            },
          },
        ],
      };

      const projects = await resolveProjects({
        config,
        root: rootPath,
        options: {
          browser: {
            providerOptions: {
              launch: {
                channel: 'chrome',
              },
            },
          },
        },
      });

      // CLI overrides only `launch.channel`; sibling leaves (`launch.args`) and
      // the unrelated `context` object from config are preserved.
      expect(projects[0]!.config.browser!.providerOptions).toEqual({
        launch: {
          channel: 'chrome',
          args: ['--no-sandbox'],
        },
        context: {
          locale: 'en-US',
        },
      });
    });

    it('should split comma-separated and repeated --browser.instances values without validating names', async () => {
      const projects = await resolveProjects({
        config: { projects: [{ name: 'test-project' }] },
        root: rootPath,
        // CLI level: cac hands a comma-joined value as one string, or an array
        // when the flag repeats. Names are validated by `@rstest/browser`.
        options: {
          browser: { instances: ['chromium, firefox', 'not-a-browser'] as any },
        },
      });

      expect(projects[0]!.config.browser).toMatchObject({
        cliInstances: ['chromium', 'firefox', 'not-a-browser'],
      });
    });
  });

  // `resolveProjects` spreads an inline project into a full config, so the CLI
  // coverage merge still reaches project-level `coverage` even though the public
  // project config type omits the key.
  const projectWithCoverage = (
    coverage: RstestConfig['coverage'],
  ): InlineProjectConfig =>
    ({ name: 'test-project', coverage }) as InlineProjectConfig;

  describe('coverage CLI options', () => {
    it('should apply coverage.changed from CLI', async () => {
      const projects = await resolveProjects({
        config: {
          projects: [
            projectWithCoverage({
              enabled: true,
            }),
          ],
        },
        root: rootPath,
        options: {
          coverage: {
            changed: 'HEAD',
          },
        },
      });

      expect(projects[0]!.config.coverage).toMatchObject({
        enabled: true,
        changed: 'HEAD',
      });
    });

    it('should normalize boolean-like coverage CLI values', async () => {
      const projects = await resolveProjects({
        config: {
          projects: [
            {
              name: 'test-project',
            },
          ],
        },
        root: rootPath,
        options: {
          coverage: {
            enabled: 'true',
            changed: 'false',
          },
        },
      });

      expect(projects[0]!.config.coverage).toMatchObject({
        enabled: true,
        changed: false,
      });
    });

    it('should enable coverage when coverage.changed is enabled from CLI', async () => {
      const projects = await resolveProjects({
        config: {
          projects: [
            {
              name: 'test-project',
            },
          ],
        },
        root: rootPath,
        options: {
          coverage: {
            changed: true,
          },
        },
      });

      expect(projects[0]!.config.coverage).toMatchObject({
        enabled: true,
        changed: true,
      });
    });

    it('should not enable coverage when coverage.changed is disabled from CLI', async () => {
      const projects = await resolveProjects({
        config: {
          projects: [
            {
              name: 'test-project',
            },
          ],
        },
        root: rootPath,
        options: {
          coverage: {
            changed: 'false',
          },
        },
      });

      expect(projects[0]!.config.coverage).toMatchObject({
        changed: false,
      });
      expect(projects[0]!.config.coverage!.enabled).toBeUndefined();
    });

    it('should enable coverage when coverage provider is set from CLI', async () => {
      const projects = await resolveProjects({
        config: {
          projects: [
            {
              name: 'test-project',
            },
          ],
        },
        root: rootPath,
        options: {
          coverage: {
            provider: 'v8',
          },
        },
      });

      expect(projects[0]!.config.coverage).toMatchObject({
        enabled: true,
        provider: 'v8',
      });
    });

    it('should apply a single coverage.reporters from CLI as an array', async () => {
      const projects = await resolveProjects({
        config: {
          projects: [
            {
              name: 'test-project',
            },
          ],
        },
        root: rootPath,
        options: {
          coverage: {
            reporters: 'html',
          },
        },
      });

      expect(projects[0]!.config.coverage).toMatchObject({
        enabled: true,
        reporters: ['html'],
      });
    });

    it('should apply repeated coverage.reporters from CLI as an array', async () => {
      const projects = await resolveProjects({
        config: {
          projects: [
            {
              name: 'test-project',
            },
          ],
        },
        root: rootPath,
        options: {
          coverage: {
            reporters: ['text', 'html'],
          },
        },
      });

      expect(projects[0]!.config.coverage).toMatchObject({
        enabled: true,
        reporters: ['text', 'html'],
      });
    });

    it('should let CLI coverage.reporters override config reporters', async () => {
      const projects = await resolveProjects({
        config: {
          projects: [
            projectWithCoverage({
              enabled: true,
              reporters: ['text', ['json', { file: 'coverage.json' }]],
            }),
          ],
        },
        root: rootPath,
        options: {
          coverage: {
            reporters: ['lcov'],
          },
        },
      });

      expect(projects[0]!.config.coverage).toMatchObject({
        enabled: true,
        reporters: ['lcov'],
      });
    });

    it('should override coverage options from CLI', async () => {
      const projects = await resolveProjects({
        config: {
          projects: [
            projectWithCoverage({
              include: ['old-include/**'],
              exclude: ['old-exclude/**'],
              reporters: ['html'],
              reportsDirectory: 'old-coverage',
              clean: true,
            }),
          ],
        },
        root: rootPath,
        options: {
          coverage: {
            include: ['src/**', 'test/**'],
            exclude: ['src/generated/**'],
            reporters: ['text', 'json'],
            reportsDirectory: 'custom-coverage',
            reportOnFailure: 'true',
            clean: 'false',
            allowExternal: true,
          },
        },
      });

      expect(projects[0]!.config.coverage).toMatchObject({
        enabled: true,
        include: ['src/**', 'test/**'],
        exclude: ['old-exclude/**', 'src/generated/**'],
        reporters: ['text', 'json'],
        reportsDirectory: 'custom-coverage',
        reportOnFailure: true,
        clean: false,
        allowExternal: true,
      });
    });
  });

  describe('pool CLI options', () => {
    it('should apply --pool shorthand (string) and preserve other pool fields', async () => {
      const projects = await resolveProjects({
        config: {
          projects: [{ name: 'test-project' }],
          pool: { type: 'forks', maxWorkers: '50%' },
        },
        root: rootPath,
        options: { pool: 'forks' },
      });

      expect(projects[0]!.config.pool).toEqual({
        type: 'forks',
      });
    });

    it('should convert string config.pool and apply --pool shorthand', async () => {
      const projects = await resolveProjects({
        config: {
          projects: [{ name: 'test-project' }],
          pool: 'forks',
        },
        root: rootPath,
        options: { pool: 'forks' },
      });

      expect(projects[0]!.config.pool).toEqual({ type: 'forks' });
    });

    it('should merge pool.* options into string config.pool', async () => {
      const projects = await resolveProjects({
        config: {
          projects: [{ name: 'test-project' }],
          pool: 'forks',
        },
        root: rootPath,
        options: {
          pool: {
            maxWorkers: 1,
          },
        },
      });

      expect(projects[0]!.config.pool).toEqual({
        maxWorkers: 1,
      });
    });

    it('should apply --pool.memoryLimit', async () => {
      const projects = await resolveProjects({
        config: {
          projects: [{ name: 'test-project' }],
        },
        root: rootPath,
        options: {
          pool: {
            memoryLimit: '256MB',
          },
        },
      });

      expect(projects[0]!.config.pool).toEqual({
        memoryLimit: '256MB',
      });
    });

    it('should cast pool.execArgv to array', async () => {
      const projects = await resolveProjects({
        config: {
          projects: [{ name: 'test-project' }],
        },
        root: rootPath,
        options: {
          pool: {
            execArgv: '--conditions=development',
          },
        },
      });

      expect(projects[0]!.config.pool).toEqual({
        execArgv: ['--conditions=development'],
      });
    });

    it('should keep pool.execArgv array when passed multiple times', async () => {
      const projects = await resolveProjects({
        config: {
          projects: [{ name: 'test-project' }],
        },
        root: rootPath,
        options: {
          pool: {
            execArgv: ['--conditions=development', '--no-warnings'],
          },
        },
      });

      expect(projects[0]!.config.pool).toEqual({
        execArgv: ['--conditions=development', '--no-warnings'],
      });
    });
  });

  describe('retry CLI options', () => {
    const parseRetryCli = (args: string[]): CommonOptions =>
      createCli().parse(['node', 'rstest', 'run', ...args], { run: false })
        .options as CommonOptions;

    it('merges scalar --retry and --retry.* dot-notation options from the real CLI parser', () => {
      expect(
        mergeWithCLIOptions({}, parseRetryCli(['--retry', '3'])).retry,
      ).toBe(3);

      // Scalar `--retry` replaces configured retry object as a whole.
      expect(
        mergeWithCLIOptions(
          { retry: { count: 2, delay: 500, condition: /foo/ } },
          parseRetryCli(['--retry', '0']),
        ).retry,
      ).toBe(0);
      expect(
        mergeWithCLIOptions(
          { retry: { count: 2, delay: 500, condition: /foo/ } },
          parseRetryCli(['--retry', '1']),
        ).retry,
      ).toBe(1);

      // Dot-notation `--retry.*` merges into configured retry object (Vitest parity).
      expect(
        mergeWithCLIOptions(
          { retry: { count: 2, delay: 500, condition: /foo/ } },
          parseRetryCli(['--retry.count', '1']),
        ).retry,
      ).toEqual({ count: 1, delay: 500, condition: /foo/ });

      expect(
        mergeWithCLIOptions(
          { retry: 2 },
          parseRetryCli(['--retry.delay', '200']),
        ).retry,
      ).toEqual({ count: 2, delay: 200 });

      expect(
        mergeWithCLIOptions(
          {},
          parseRetryCli([
            '--retry.count',
            '3',
            '--retry.delay',
            '500',
            '--retry.condition',
            'ECONNREFUSED|timeout',
          ]),
        ).retry,
      ).toEqual({
        count: 3,
        delay: 500,
        condition: /ECONNREFUSED|timeout/i,
      });

      // Preserves exact numeric-looking condition tokens before `--`.
      expect(
        mergeWithCLIOptions(
          {},
          parseRetryCli(['--retry.count', '2', '--retry.condition', '500']),
        ).retry,
      ).toEqual({ count: 2, condition: /500/i });

      for (const args of [
        ['--retry.condition', '0042'],
        ['--retry.condition=0042'],
        ['--retry.condition', '0042', '--', '--retry.condition', '9999'],
      ]) {
        const merged = mergeWithCLIOptions({}, parseRetryCli(args));
        expect(merged.retry).toEqual({ condition: /0042/i });
        const condition =
          typeof merged.retry === 'object' ? merged.retry.condition : undefined;
        expect(condition?.test('HTTP 0042')).toBe(true);
        expect(condition?.test('HTTP 429')).toBe(false);
      }

      // Programmatic RegExp preserves exact flags without forcing `i`.
      expect(
        mergeWithCLIOptions({}, { retry: { count: 2, condition: /Exact/ } })
          .retry,
      ).toEqual({ count: 2, condition: /Exact/ });
    });

    it('rejects empty, whitespace, invalid retry numbers, and invalid condition patterns', () => {
      for (const args of [
        ['--retry', 'abc'],
        ['--retry=-1'],
        ['--retry', ''],
        ['--retry', '   '],
        ['--retry='],
      ]) {
        expect(() => mergeWithCLIOptions({}, parseRetryCli(args))).toThrow(
          'Invalid --retry option',
        );
      }

      for (const args of [
        ['--retry.count=-1'],
        ['--retry.count', ''],
        ['--retry.count', '   '],
        ['--retry.count='],
      ]) {
        expect(() => mergeWithCLIOptions({}, parseRetryCli(args))).toThrow(
          'Invalid --retry.count option',
        );
      }

      for (const args of [
        ['--retry.delay', 'nope'],
        ['--retry.delay', ''],
        ['--retry.delay', '   '],
        ['--retry.delay='],
      ]) {
        expect(() => mergeWithCLIOptions({}, parseRetryCli(args))).toThrow(
          'Invalid --retry.delay option',
        );
      }

      for (const args of [
        ['--retry.condition', '[invalid'],
        ['--retry.condition', '+500'],
        ['--retry.condition=+500'],
      ]) {
        expect(() => mergeWithCLIOptions({}, parseRetryCli(args))).toThrow(
          'Invalid --retry.condition pattern',
        );
      }
    });
  });
});
