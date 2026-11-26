import { defineConfig } from 'oxlint'

// Based on middleapi/orpc's setup: type-aware lint plus type check in one run.
export default defineConfig({
  options: {
    typeAware: true,
    typeCheck: true,
  },
  ignorePatterns: ['dist/**', 'src/web/.generated/**', '**/drizzle/**'],
  categories: {
    correctness: 'error',
    suspicious: 'error',
  },
  plugins: ['eslint', 'typescript', 'unicorn', 'oxc', 'import', 'react'],
  rules: {
    'typescript/no-unsafe-type-assertion': 'off',
    'typescript/no-unnecessary-type-assertion': 'off',
    'typescript/unbound-method': 'off',
    'no-underscore-dangle': 'off',
    'no-shadow': 'off',
    // Typed getters like settings.get<T>() are deliberate.
    'typescript/no-unnecessary-type-parameters': 'off',
    // `if (!x) return toast(...)` early exits are the house style.
    'typescript/consistent-return': 'off',
    // Small helpers inside components and tests read better next to their use.
    'unicorn/consistent-function-scoping': 'off',
    // Effects here list only what should re-run them, on purpose; Date.now() in handlers is flagged wrongly.
    'react-hooks/exhaustive-deps': 'off',
    'react/exhaustive-effect-dependencies': 'off',
    'react/purity': 'off',
    'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    'typescript/require-array-sort-compare': ['error', { ignoreStringArrays: true }],

    'eqeqeq': ['error', 'always', { null: 'ignore' }],
    'guard-for-in': 'error',
    'no-prototype-builtins': 'error',
    'no-throw-literal': 'error',
    'prefer-promise-reject-errors': 'error',
    'no-console': ['error', { allow: ['warn', 'error'] }],
    'no-var': 'error',
    'prefer-const': 'error',
    'typescript/no-import-type-side-effects': 'error',
    'unicorn/prefer-node-protocol': 'error',
    'no-restricted-imports': [
      'error',
      {
        patterns: [
          { group: ['**/app/*', '**/app'], message: 'src/core never imports from src/app' },
        ],
      },
    ],
  },
  overrides: [
    {
      // Only src/core is held to "never import src/app".
      files: ['src/app/**', 'src/web/**', 'src/*.ts', 'tests/**', 'scripts/**'],
      rules: { 'no-restricted-imports': 'off' },
    },
    {
      // The command line, build scripts and tests print on purpose.
      files: ['src/main.ts', 'src/core/log.ts', 'scripts/**', 'tests/**'],
      rules: { 'no-console': 'off' },
    },
    {
      files: ['tests/**'],
      rules: {
        'no-unused-vars': 'off',
        // The pty helper strips terminal escape codes.
        'no-control-regex': 'off',
        'unicorn/consistent-function-scoping': 'off',
      },
    },
  ],
})
