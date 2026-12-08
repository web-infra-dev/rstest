import {
  defineConfig,
  defineInlineProject,
  defineProject,
  type RstestConfig,
  type RstestConfigAsyncFn,
  type RstestConfigExport,
  type RstestConfigSyncFn,
} from '@rstest/core';

export const inlineNodeProject = defineInlineProject({
  name: 'runtime-utils-node',
  root: __dirname,
  testEnvironment: 'node',
  exclude: [
    'tests/universal/cache-client.test.ts',
    'tests/browser/**/*.{test,spec}.{js,cjs,mjs,ts,tsx}',
  ],
  globals: true,
});

export const inlineClientProject = defineInlineProject({
  name: 'runtime-utils-client',
  root: __dirname,
  testEnvironment: 'jsdom',
  include: [
    'tests/universal/cache-client.test.ts',
    'tests/browser/**/*.{test,spec}.{js,cjs,mjs,ts,tsx}',
  ],
  globals: true,
});

export const inlineBrowserProject = defineInlineProject({
  name: 'runtime-utils-browser',
  root: __dirname,
  include: ['tests/browser/**/*.test.ts'],
  browser: {
    enabled: true,
    provider: 'playwright',
  },
});

export const exportedProject = defineProject({
  root: __dirname,
  testEnvironment: 'node',
  include: ['tests/node/**/*.test.ts'],
});

export const exportedProjectFactory = defineProject(() => ({
  root: __dirname,
  testEnvironment: 'jsdom',
  include: ['tests/dom/**/*.test.ts'],
}));

export const exportedAsyncProjectFactory = defineProject(async () => ({
  root: __dirname,
  testEnvironment: 'node',
  include: ['tests/node/**/*.test.ts'],
}));

export const exportedNestedProjects = defineProject({
  projects: [
    defineInlineProject({
      name: 'nested-node',
      root: __dirname,
      include: ['tests/nested/node/**/*.test.ts'],
      testEnvironment: 'node',
    }),
    defineInlineProject({
      name: 'nested-client',
      root: __dirname,
      include: ['tests/nested/client/**/*.test.ts'],
      testEnvironment: 'jsdom',
    }),
  ],
});

export const exportedNestedProjectsFactory = defineProject(async () => ({
  projects: [
    defineInlineProject({
      name: 'async-nested-node',
      root: __dirname,
      include: ['tests/async/node/**/*.test.ts'],
      testEnvironment: 'node',
    }),
    defineInlineProject({
      name: 'async-nested-client',
      root: __dirname,
      include: ['tests/async/client/**/*.test.ts'],
      testEnvironment: 'jsdom',
    }),
  ],
}));

export const exportedConfigFactory = defineConfig(() => ({
  testEnvironment: 'node',
}));

export const exportedSyncConfig: RstestConfigSyncFn = defineConfig(() => ({
  testEnvironment: 'node',
}));

export const exportedAsyncConfigFactory = defineConfig(async () => ({
  testEnvironment: 'jsdom',
}));

export const exportedAsyncConfig: RstestConfigAsyncFn = defineConfig(
  async () => ({
    testEnvironment: 'jsdom',
  }),
);

export const exportedObjectConfig: RstestConfig = defineConfig({
  testEnvironment: 'jsdom',
});

export const exportedExplicitConfig: RstestConfigSyncFn =
  defineConfig<RstestConfig>(() => ({
    testEnvironment: 'node',
  }));

export const exportedAnyConfig: RstestConfigSyncFn = defineConfig(() =>
  JSON.parse('{}'),
);

declare const dynamicConfig: RstestConfigExport;
defineConfig(dynamicConfig);

// @ts-expect-error unknown config property
defineConfig({ testEnvironment: 'node', testEnvironmnt: 'node' });

// @ts-expect-error invalid test environment
defineConfig(async () => ({ testEnvironment: 'invalid' }));

// @ts-expect-error invalid project test environment
defineProject(async () => ({ testEnvironment: 'invalid' }));

defineProject({
  // @ts-expect-error onlyFailures is a global-only option
  onlyFailures: true,
});

defineProject({
  // @ts-expect-error update is a global-only option
  update: true,
});

defineInlineProject({
  name: 'no-global-options',
  // @ts-expect-error passWithNoTests is a global-only option
  passWithNoTests: true,
});

defineConfig({
  testEnvironment: {
    name: 'jsdom',
    // @ts-expect-error invalid test environment prebundle mode
    prebundle: 'always',
  },
});

export default defineConfig({
  projects: [
    inlineNodeProject,
    inlineClientProject,
    inlineBrowserProject,
    defineInlineProject({
      name: 'runtime-utils-happy-dom',
      root: __dirname,
      include: ['tests/happy-dom/**/*.test.ts'],
      testEnvironment: 'happy-dom',
    }),
  ],
});
