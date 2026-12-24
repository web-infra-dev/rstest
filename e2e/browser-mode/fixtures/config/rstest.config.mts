import type { RsbuildPlugin } from '@rsbuild/core';
import { defineConfig } from '@rstest/core';
import type { RstestExposeAPI } from '@rstest/core';
import { BROWSER_PORTS, BROWSER_TEST_TIMEOUT } from '../ports';

const e2eServerHost = process.env.RSTEST_E2E_SERVER_HOST;

const createServerHostPlugin = ({
  host,
  enforcePost,
}: {
  host: string;
  enforcePost: boolean;
}): RsbuildPlugin => ({
  name: enforcePost ? 'post-server-host' : 'e2e-server-host',
  ...(enforcePost ? { enforce: 'post' } : {}),
  setup(api) {
    if (api.context.callerName !== 'rstest') {
      return;
    }

    api.modifyRsbuildConfig({
      order: enforcePost ? 'post' : 'default',
      handler(config) {
        config.server ??= {};
        config.server.host = host;
      },
    });
  },
});

const modifyBrowserRstestConfigPlugin = (): RsbuildPlugin => ({
  name: 'modify-browser-rstest-config',
  setup(api) {
    if (api.context.callerName !== 'rstest') {
      return;
    }

    const rstestApi = api.useExposed<RstestExposeAPI>('rstest');
    const rstestConfig = rstestApi?.getRstestConfig();
    const pool = rstestConfig?.pool;
    const poolType = typeof pool === 'string' ? pool : pool?.type;
    rstestApi?.modifyRstestConfig((config) => {
      if (process.env.RSTEST_E2E_MUTATE_BROWSER_HEADLESS) {
        config.browser ??= { provider: 'playwright' };
        config.browser.headless = false;
      }
      if (process.env.RSTEST_E2E_MUTATE_BUNDLE_DEPENDENCIES) {
        config.output ??= {};
        config.output.bundleDependencies = false;
      }
      config.include = [
        './*.test.ts',
        './git/*.test.ts',
        './modified/*.test.ts',
        './empty-before-hook/*.test.ts',
      ];
      config.source ??= {};
      config.source.define = {
        ...config.source.define,
        __EXPECTED_SERVER_HOST__: JSON.stringify(
          process.env.RSTEST_E2E_EXPECTED_SERVER_HOST ??
            (process.env.RSTEST_E2E_SERVER_HOST || null),
        ),
        __GET_RSTEST_CONFIG_BROWSER_ENABLED__: JSON.stringify(
          rstestConfig?.browser?.enabled,
        ),
        __GET_RSTEST_CONFIG_BROWSER_HEADLESS__: JSON.stringify(
          rstestConfig?.browser?.headless,
        ),
        __GET_RSTEST_CONFIG_BROWSER_SCREENSHOT_FAILURES__: JSON.stringify(
          rstestConfig?.browser?.screenshotFailures,
        ),
        __EXPECTED_BROWSER_HEADLESS__: JSON.stringify(
          process.env.RSTEST_E2E_EXPECT_HEADLESS === undefined
            ? null
            : process.env.RSTEST_E2E_EXPECT_HEADLESS === 'true',
        ),
        __GET_RSTEST_CONFIG_INCLUDE__: JSON.stringify(rstestConfig?.include),
        __GET_RSTEST_CONFIG_POOL__: JSON.stringify(poolType),
        __MODIFY_RSTEST_CONFIG_DEFINE__: JSON.stringify('modified-value'),
      };
    });
  },
});

export default defineConfig({
  browser: {
    enabled: true,
    provider: 'playwright',
    ...(process.env.RSTEST_E2E_OMIT_BROWSER_HEADLESS ? {} : { headless: true }),
    port: process.env.RSTEST_E2E_SERVER_PORT
      ? Number(process.env.RSTEST_E2E_SERVER_PORT)
      : BROWSER_PORTS.config,
  },
  include: ['./*.test.ts', './git/*.test.ts'],
  testTimeout: BROWSER_TEST_TIMEOUT,
  expect: {
    poll: {
      interval: 10,
      timeout: 200,
    },
  },
  globals: true,
  plugins: [
    modifyBrowserRstestConfigPlugin(),
    ...(e2eServerHost !== undefined
      ? [
          createServerHostPlugin({
            host: e2eServerHost,
            enforcePost: Boolean(
              process.env.RSTEST_E2E_SERVER_HOST_ENFORCE_POST,
            ),
          }),
        ]
      : []),
  ],
  source: {
    define: {
      __TEST_DEFINE__: JSON.stringify('define-value'),
    },
  },
  resolve: {
    alias: {
      '@test-alias': './aliasedModule.ts',
    },
  },
});
