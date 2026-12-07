import { fileURLToPath } from 'node:url';
import { define } from 'rstack';
import { rspack } from 'rstack/lib';
import { dirname, resolve } from 'pathe';
import {
  pluginLicense,
  RAW_LICENSE_FILENAME,
} from '../../scripts/licensePlugin.ts';
import { rsdoctorCIPlugin } from '../../scripts/rsdoctorPlugin.ts';
import { nodeLibConfig } from '../../scripts/rslibConfig.ts';
import packageJson from './package.json' with { type: 'json' };

const browserUiRoot = dirname(
  fileURLToPath(import.meta.resolve('@rstest/browser-ui/package.json')),
);
const browserUiDist = resolve(browserUiRoot, 'dist');

define.extends([nodeLibConfig]);

define.lib({
  plugins: [
    pluginLicense({
      additionalLicenseFiles: [resolve(browserUiDist, RAW_LICENSE_FILENAME)],
    }),
  ],
  lib: [
    {
      id: 'rstest-browser',
      dts: {
        isolated: true,
        bundle: true,
      },
      output: {
        externals: {
          // Keep @rstest/core as external
          '@rstest/core': '@rstest/core',
          '@rstest/core/internal/browser': '@rstest/core/internal/browser',
        },
      },
      source: {
        tsconfigPath: './tsconfig.json',
        entry: {
          index: './src/index.ts',
        },
      },
      tools: {
        rspack: {
          plugins: [
            new rspack.CopyRspackPlugin({
              patterns: [
                {
                  from: browserUiDist,
                  to: 'browser-container',
                  context: browserUiDist,
                  globOptions: {
                    ignore: [
                      '**/*.LICENSE.txt',
                      '**/rsdoctor-data.json',
                      `**/${RAW_LICENSE_FILENAME}`,
                    ],
                  },
                  info: { minimized: true },
                },
              ],
            }),
            rsdoctorCIPlugin(),
          ].filter(Boolean),
        },
      },
    },
    {
      id: 'rstest-browser-client',
      dts: {
        isolated: true,
        bundle: true,
      },
      output: {
        target: 'web',
        distPath: 'dist/client',
        // Resolved by each browser project's Rsbuild alias.
        externals: ['__rstest_virtual_browser_manifest__'],
      },
      source: {
        tsconfigPath: './tsconfig.json',
        entry: {
          index: './src/client/index.ts',
          runner: './src/client/runner.ts',
        },
      },
      tools: {
        rspack: {
          plugins: [rsdoctorCIPlugin({ reportDir: '.rsdoctor/client' })].filter(
            Boolean,
          ),
        },
      },
    },
  ],
  source: {
    define: {
      RSTEST_VERSION: JSON.stringify(packageJson.version),
    },
  },
});
