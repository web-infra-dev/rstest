import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Rspack } from '@rsbuild/core';
import { defineConfig } from '@rstest/core';

const esmHref = pathToFileURL(
  join(import.meta.dirname, 'test-shared-esm', 'esm.mjs'),
).href;
const cjsHref = pathToFileURL(
  join(import.meta.dirname, 'test-shared-esm', 'cjs.cjs'),
).href;

export default defineConfig({
  root: import.meta.dirname,
  include: ['./sharedEsm.test.ts'],
  tools: {
    rspack(config: Rspack.Configuration) {
      config.externals = {
        'shared-esm-consumer': `module ${esmHref}`,
        'shared-cjs-consumer': `module ${cjsHref}`,
      };
    },
  },
});
