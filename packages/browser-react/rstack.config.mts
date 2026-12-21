import { define } from 'rstack';
import { rsdoctorCIPlugin } from '../../scripts/rsdoctorPlugin.ts';
import { baseLibConfig } from '../../scripts/rslibConfig.ts';

define.extends([baseLibConfig]);

define.lib({
  exports: {
    custom: {
      './package.json': './package.json',
    },
  },
  syntax: ['chrome 100'],
  dts: {
    isolated: true,
  },
  source: {
    entry: {
      index: './src/index.ts',
      pure: './src/pure.tsx',
    },
  },
  output: {
    target: 'web',
    externals: {
      // Keep react and react-dom as external (provided by user's project)
      react: 'react',
      'react-dom': 'react-dom',
      'react-dom/client': 'react-dom/client',
      'react/jsx-runtime': 'react/jsx-runtime',
      'react/jsx-dev-runtime': 'react/jsx-dev-runtime',
      // Keep @rstest/core as external
      '@rstest/core': '@rstest/core',
    },
  },
  tools: {
    rspack: {
      plugins: [rsdoctorCIPlugin()].filter(Boolean),
    },
  },
});
