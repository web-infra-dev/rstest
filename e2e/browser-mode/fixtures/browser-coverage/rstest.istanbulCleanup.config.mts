import { defineConfig } from '@rstest/core';
import { BROWSER_PORTS } from '../ports';

export default defineConfig({
  browser: {
    enabled: true,
    provider: 'playwright',
    headless: true,
    port: BROWSER_PORTS['browser-coverage-v8'],
  },
  include: ['tests/cleanup-a.test.ts', 'tests/cleanup-b.test.ts'],
  isolate: false,
  setupFiles:
    process.env.WITH_SETUP === '1'
      ? [
          'data:text/javascript;base64,Z2xvYmFsVGhpcy5fX0NMRUFOVVBfU0VUVVBfUlVOU19fID0gKGdsb2JhbFRoaXMuX19DTEVBTlVQX1NFVFVQX1JVTlNfXyA/PyAwKSArIDE7Y29uc29sZS5sb2coYFJTVEVTVF9DT1ZFUkFHRV9TRVRVUF8ke2dsb2JhbFRoaXMuX19DTEVBTlVQX1NFVFVQX1JVTlNfX31gKTs=',
        ]
      : undefined,
  coverage: {
    enabled: true,
    provider: 'istanbul',
    include: ['src/**/*.ts'],
    reportsDirectory: './coverage-istanbul-cleanup',
  },
});
