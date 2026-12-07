import { createRequire } from 'node:module';
import { define } from 'rstack';
import { singleNodeLibConfig } from '../../scripts/rslibConfig.ts';

const require = createRequire(import.meta.url);

define.extends([singleNodeLibConfig]);

define.lib({
  exports: true,
  output: {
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
});
