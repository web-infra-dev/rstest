import { defineConfig, type Reporter } from '@rstest/core';

const outputPath = process.env.RSTEST_INTERRUPTED_JSON_PATH;
const ready: Reporter = {
  onUserConsoleLog(log) {
    if (log.content.includes('ready for interruption')) {
      process.stderr.write('ready for interruption\n');
    }
  },
};

export default defineConfig({
  reporters: outputPath
    ? ['md', ['json', { outputPath }], ready]
    : [
        [
          'md',
          {
            header: false,
            reproduction: false,
            candidateFiles: false,
            codeFrame: false,
            stack: false,
          },
        ],
        ready,
      ],
});
