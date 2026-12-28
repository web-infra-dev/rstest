import { join } from 'node:path';

export default {
  target: 'node',
  module: {
    rules: [
      {
        test: /index\.test\.ts$/,
        loader: 'builtin:swc-loader',
        options: { jsc: { parser: { syntax: 'typescript' } } },
      },
    ],
  },
  output: process.env.RSPACK_TEST_LIBRARY_TYPE
    ? { library: { type: process.env.RSPACK_TEST_LIBRARY_TYPE } }
    : undefined,
  externals: {
    'strip-ansi': 'commonjs node:path',
  },
  resolve: {
    fallback: {
      'adapter-fallback': join(import.meta.dirname, 'fallback.ts'),
    },
    tsConfig: {
      configFile: join(import.meta.dirname, 'tsconfig.json'),
      references: [join(import.meta.dirname, 'tsconfig.paths.json')],
    },
  },
};
