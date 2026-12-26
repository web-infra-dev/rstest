import { define } from 'rstack';
import { osAgnosticTests } from './scripts/lint/os-agnostic-rule.ts';

const RESTRICTED_TIMER_GLOBALS = [
  'setTimeout',
  'clearTimeout',
  'setInterval',
  'clearInterval',
  'setImmediate',
  'clearImmediate',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'requestIdleCallback',
  'cancelIdleCallback',
] as const;

const TIMER_GLOBAL_OBJECTS = [
  'window',
  'globalThis',
  'self',
  'global',
] as const;

const restrictedTimerSyntaxRules = RESTRICTED_TIMER_GLOBALS.flatMap((name) => {
  const message = `Fake timers replace the ${name} global in user tests. Use getRealTimers() from runtime/realTimers (or @rstest/core/internal/browser-runtime in browser client code; extend realTimers.ts if it lacks ${name}).`;
  const selectors = [
    `CallExpression[callee.name='${name}']`,
    ...TIMER_GLOBAL_OBJECTS.flatMap((globalObj) => [
      `CallExpression[callee.object.name='${globalObj}'][callee.property.name='${name}']`,
      `CallExpression[callee.object.name='${globalObj}'][callee.property.value='${name}']`,
    ]),
  ];
  return selectors.map((selector) => ({ selector, message }));
});

define.lint(({ js, ts }) => [
  {
    ...js.configs.recommended,
    files: ['**/*.ts', '**/*.tsx', '**/*.mts', '**/*.cts'],
  },
  ts.configs.recommended,
  {
    languageOptions: {
      parserOptions: {
        // Unit tests need their own entry: a package tsconfig is `composite`
        // with `rootDir: src` and cannot include a sibling directory, so
        // without `tests/tsconfig.json` every test escapes both type-aware
        // lint rules and tsc itself.
        project: [
          './e2e/tsconfig.json',
          './packages/*/tsconfig.json',
          './packages/*/tests/tsconfig.json',
        ],
      },
    },
    rules: {
      '@typescript-eslint/ban-ts-comment': 'off',
      // Allow `typeof import(...)` for ambient `.d.ts` files, lazy worker
      // loaders, and `rs.requireActual`/`importActual` tests.
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', disallowTypeAnnotations: false },
      ],
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-require-imports': 'off',
      'prefer-const': 'off',
      'preserve-caught-error': 'error',
    },
  },
  {
    // Most packages keep unit tests under tests/; browser-ui colocates them as
    // src/**/*.test.{ts,tsx}. Both are ubuntu-only in CI, so cover both.
    files: [
      'packages/*/tests/**',
      'packages/*/src/**/*.test.ts',
      'packages/*/src/**/*.test.tsx',
    ],
    plugins: {
      'rstest-repo': { rules: { 'os-agnostic-tests': osAgnosticTests } },
    },
    rules: {
      'rstest-repo/os-agnostic-tests': 'error',
    },
  },
  {
    // Runtime and browser client code execute inside the user's test globalThis,
    // where fake timers (rstest.useFakeTimers) replace the timer globals.
    // Framework timers must go through the real-timer registry, or they hang,
    // leak into getTimerCount(), or misfire once a test enables fake timers.
    files: [
      'packages/core/src/runtime/**',
      'packages/browser/src/client/**',
      'packages/browser-react/src/**',
    ],
    rules: {
      'no-restricted-syntax': ['error', ...restrictedTimerSyntaxRules],
    },
  },
]);

define.fmt({
  singleQuote: true,
  sortPackageJson: true,
  plugins: ['heading-case'],
  ignorePatterns: [
    // Generated third-party license files, kept verbatim.
    '**/LICENSE.md',
    // Vendored Hairline engine, kept byte-for-byte.
    'website/theme/ui/hairline/kernel.js',
  ],
});

define.staged({
  '*.{md,mdx,json,jsonc,json5,css,less,scss,html,vue,yml,yaml}':
    'rs fmt --no-error-on-unmatched-pattern',
  '*.{js,jsx,ts,tsx,mjs,cjs,mts,cts}': [
    'rs lint',
    'rs fmt --no-error-on-unmatched-pattern',
  ],
});
