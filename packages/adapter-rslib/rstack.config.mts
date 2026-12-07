import { define } from 'rstack';
import { pluginLicense } from '../../scripts/licensePlugin.ts';
import {
  nodeBuiltinExternals,
  singleNodeLibConfig,
} from '../../scripts/rslibConfig.ts';

define.extends([singleNodeLibConfig]);

define.lib({
  exports: {
    custom: {
      './package.json': './package.json',
    },
  },
  plugins: [pluginLicense()],
  output: {
    // Bundle the shared config helpers into the adapter's dist so it carries no
    // runtime dependency on a core subpath; `false` opts this exact subpath out
    // of autoExternal.
    externals: {
      ...nodeBuiltinExternals,
      '@rstest/core/internal/adapter': false,
    },
  },
});
