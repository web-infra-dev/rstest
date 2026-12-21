import type { Rspack } from '@rsbuild/core';
import { defineConfig } from '@rstest/core';
import baseConfig from './rstest.config.mts';

const reportIncremental = {
  apply(compiler: Rspack.Compiler) {
    compiler.hooks.beforeCompile.tap('report-incremental', () => {
      const { name, incremental, output } = compiler.options;
      console.log(`compareBeforeEmit ${name}: ${output.compareBeforeEmit}`);
      console.log(
        `incremental ${name}: ${Boolean(incremental && incremental.buildModuleGraph)}`,
      );
      console.log(
        `watch filesystem ${name}: ${compiler.watchFileSystem?.constructor.name}`,
      );
      console.log(
        `watch ignores ${name}: ${compiler.options.watchOptions.ignored}`,
      );
    });
  },
};

export default defineConfig({
  projects: [
    {
      extends: baseConfig,
      name: 'default',
      tools: { rspack: { plugins: [reportIncremental] } },
    },
    {
      extends: baseConfig,
      name: 'explicit-object',
      tools: {
        rspack: {
          incremental: 'safe',
          output: { compareBeforeEmit: true },
          experiments: { nativeWatcher: false },
          watchOptions: { ignored: /test-temp-.*/ },
          plugins: [reportIncremental],
        },
      },
    },
    {
      extends: baseConfig,
      name: 'explicit-callback',
      tools: {
        rspack: (config) => {
          config.plugins.push(reportIncremental);
          config.incremental = 'safe';
          config.output.compareBeforeEmit = true;
          config.experiments ??= {};
          config.experiments.nativeWatcher = false;
          config.watchOptions = { ignored: /test-temp-.*/ };
        },
      },
    },
  ],
});
