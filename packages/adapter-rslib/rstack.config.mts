import { define } from 'rstack';
import { pluginLicense } from '../../scripts/licensePlugin.ts';
import { publishCheckPlugins } from '../../scripts/publishCheckPlugins.ts';
import {
  nodeBuiltinExternals,
  rslibRspackConfig,
} from '../../scripts/rslibConfig.ts';
import { rsdoctorCIPlugin } from '../../scripts/rsdoctorPlugin.ts';

define.lib({
  exports: true,
  plugins: [...publishCheckPlugins(), pluginLicense()],
  output: {
    // Bundle the shared config helpers into the adapter's dist so it carries no
    // runtime dependency on a core subpath; `false` opts this exact subpath out
    // of autoExternal.
    externals: {
      ...nodeBuiltinExternals,
      '@rstest/core/internal/adapter': false,
    },
  },
  lib: [
    {
      dts: {
        isolated: true,
        bundle: true,
      },
      bundle: true,
      syntax: 'es2023',
    },
  ],
  tools: {
    rspack: {
      ...rslibRspackConfig,
      plugins: [rsdoctorCIPlugin()].filter(Boolean),
    },
  },
});
