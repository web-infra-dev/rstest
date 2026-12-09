import { define } from 'rstack';
import { singleNodeLibConfig } from '../../scripts/rslibConfig.ts';

define.extends([singleNodeLibConfig]);

define.lib({
  exports: {
    custom: {
      './package.json': './package.json',
    },
  },
  source: {
    entry: {
      index: './src/index.ts',
      config: './src/config.ts',
    },
  },
  output: {
    externals: {
      '@rstest/core': '@rstest/core',
      playwright: 'playwright',
    },
  },
});
