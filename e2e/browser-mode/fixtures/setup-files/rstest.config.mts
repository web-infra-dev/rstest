import { Buffer } from 'node:buffer';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@rstest/core';
import { BROWSER_PORTS, BROWSER_TEST_TIMEOUT } from '../ports';

const sharedStatePath = fileURLToPath(
  new URL('./sharedState.ts', import.meta.url),
);
const virtualSetupSource = [
  `import { sharedModuleEvaluations } from ${JSON.stringify(sharedStatePath)};`,
  'globalThis.__VIRTUAL_SETUP_RUNS__ = (globalThis.__VIRTUAL_SETUP_RUNS__ ?? 0) + 1;',
  'globalThis.__VIRTUAL_SETUP_SHARED_EVALS__ = sharedModuleEvaluations;',
  'console.log(`RSTEST_VIRTUAL_SETUP_RUN_${globalThis.__VIRTUAL_SETUP_RUNS__}`);',
  'console.log(`RSTEST_VIRTUAL_SHARED_EVALS_${sharedModuleEvaluations}`);',
].join('\n');

export default defineConfig({
  browser: {
    enabled: true,
    provider: 'playwright',
    headless: true,
    port: BROWSER_PORTS['setup-files'],
  },
  include: ['tests/**/*.test.ts'],
  setupFiles: [
    'data:text/javascript;base64,dm9pZCAw?AAAA#v1',
    `data:text/javascript;base64,${Buffer.from(virtualSetupSource).toString('base64')}`,
    './setup.ts',
    '../../../setup/fixtures/basic/sequence-first.ts',
    '../../../setup/fixtures/basic/sequence-second.ts',
  ],
  sequence: {
    setupFiles:
      process.env.SETUP_SEQUENCE === 'parallel'
        ? 'parallel'
        : process.env.SETUP_SEQUENCE === 'list'
          ? 'list'
          : undefined,
  },
  env: {
    SETUP_SEQUENCE: process.env.SETUP_SEQUENCE,
    SETUP_FAILURE: process.env.SETUP_FAILURE,
    SETUP_FAIL_FIRST_FILE: process.env.SETUP_FAIL_FIRST_FILE,
  },
  testTimeout: BROWSER_TEST_TIMEOUT,
});
