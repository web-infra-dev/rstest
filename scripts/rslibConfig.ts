import { builtinModules } from 'node:module';
import type { RstackConfig } from 'rstack';
import { publishCheckPlugins } from './publishCheckPlugins.ts';
import { rsdoctorCIPlugin } from './rsdoctorPlugin.ts';

// Normalize bare Node builtin imports (e.g. from bundled dependencies) to the
// `node:` protocol so Rspack deduplicates them with `node:*` imports.
export const nodeBuiltinExternals: Record<string, string> = Object.fromEntries(
  builtinModules
    .filter((m) => !m.startsWith('node:') && !m.startsWith('_'))
    .map((m) => [m, `node:${m}`]),
);

// Kept free of `syntax` because Rslib concatenates merged `syntax` values,
// which would append `'es2023'` onto browser-only targets such as
// `@rstest/browser-react`.
export const baseLibConfig: RstackConfig = {
  lib: () => ({
    plugins: publishCheckPlugins(),
    output: {
      sourceMap: process.env.SOURCEMAP === 'true',
    },
    tools: {
      rspack: {
        module: {
          parser: {
            javascript: {
              // Avoid embedding build-time dependency file URLs in published output.
              // https://github.com/web-infra-dev/rslib/pull/1814
              createRequire: false,
            },
          },
        },
      },
    },
  }),
};

// Kept free of top-level `dts` and `rsdoctorCIPlugin` because multi-lib
// packages (`@rstest/core`, `@rstest/browser`) configure `dts` and distinct
// Rsdoctor `reportDir`s per `lib` entry.
export const nodeLibConfig: RstackConfig = {
  extends: [baseLibConfig],
  lib: {
    syntax: 'es2023',
  },
};

export const singleNodeLibConfig: RstackConfig = {
  extends: [nodeLibConfig],
  lib: () => ({
    dts: {
      isolated: true,
      bundle: true,
    },
    tools: {
      rspack: {
        plugins: [rsdoctorCIPlugin()].filter(Boolean),
      },
    },
  }),
};
