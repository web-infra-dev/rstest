import { createRequire } from 'node:module';
import { define } from 'rstack';
import { publishCheckPlugins } from '../../scripts/publishCheckPlugins.ts';
import { rslibRspackConfig } from '../../scripts/rslibConfig.ts';
import { rsdoctorCIPlugin } from '../../scripts/rsdoctorPlugin.ts';

const require = createRequire(import.meta.url);

define.lib({
  exports: true,
  plugins: publishCheckPlugins(),
  lib: [
    {
      syntax: 'es2023',
      dts: {
        isolated: true,
        bundle: true,
      },
      output: {
        sourceMap: process.env.SOURCEMAP === 'true',
        copy: [
          {
            from: require.resolve('swc-plugin-coverage-instrument'),
            to: 'swc_plugin_coverage.wasm',
          },
          {
            from: require.resolve('swc-plugin-coverage-instrument/LICENSE'),
            to: 'SWC-COVERAGE-LICENSE.txt',
          },
        ],
      },
    },
  ],
  tools: {
    rspack: {
      ...rslibRspackConfig,
      plugins: [rsdoctorCIPlugin()].filter(Boolean),
    },
  },
});
