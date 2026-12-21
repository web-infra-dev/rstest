import { fileURLToPath } from 'node:url';
import { define } from 'rstack';
import { singleNodeLibConfig } from '../../scripts/rslibConfig.ts';

define.extends([singleNodeLibConfig]);

define.lib({
  exports: {
    custom: {
      './package.json': './package.json',
    },
  },
  output: {
    copy: [
      {
        from: fileURLToPath(
          import.meta.resolve('swc-plugin-coverage-instrument'),
        ),
        to: 'swc_plugin_coverage.wasm',
      },
      {
        from: fileURLToPath(
          import.meta.resolve('swc-plugin-coverage-instrument/LICENSE'),
        ),
        to: 'SWC-COVERAGE-LICENSE.txt',
      },
    ],
  },
});
