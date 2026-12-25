import { join } from 'node:path';

export default {
  target: 'node',
  output: process.env.RSPACK_TEST_LIBRARY_TYPE
    ? { library: { type: process.env.RSPACK_TEST_LIBRARY_TYPE } }
    : undefined,
  externals: {
    'strip-ansi': 'commonjs node:path',
  },
  module: {
    rules: [
      {
        test: /\.ts$/,
        loader: 'builtin:swc-loader',
        options: { jsc: { parser: { syntax: 'typescript' } } },
      },
    ],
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
