import { defineConfig } from '@rstest/core';

export default defineConfig({
  extends: { onConsoleLog: (content) => !content.includes("I'm info") },
  onConsoleLog: (_content, type) => type !== 'stderr',
});
