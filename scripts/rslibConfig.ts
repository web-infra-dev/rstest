import { builtinModules } from 'node:module';
import type { Rspack } from '@rstest/core';

// Normalize bare Node builtin imports (e.g. from bundled dependencies) to the
// `node:` protocol so Rspack deduplicates them with `node:*` imports.
export const nodeBuiltinExternals: Record<string, string> = Object.fromEntries(
  builtinModules
    .filter((m) => !m.startsWith('node:') && !m.startsWith('_'))
    .map((m) => [m, `node:${m}`]),
);

export const rslibRspackConfig = {
  module: {
    parser: {
      javascript: {
        // Avoid embedding build-time dependency file URLs in published output.
        // https://github.com/web-infra-dev/rslib/pull/1814
        createRequire: false,
      },
    },
  },
} satisfies Rspack.Configuration;
