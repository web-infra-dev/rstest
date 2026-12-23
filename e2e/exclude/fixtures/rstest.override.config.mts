import { defineConfig } from '@rstest/core';

export default defineConfig({
  extends: { exclude: ['**/dist/**'] },
  exclude: { patterns: ['**/aaa/**'], override: true },
});
