// Lint config for dev only. The app is classic browser scripts sharing the window.TCV namespace.
import js from '@eslint/js';
import css from '@eslint/css';
import globals from 'globals';

export default [
  { ignores: ['node_modules/**'] },
  {
    files: ['js/**/*.js'],
    ...js.configs.recommended,
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'script',
      globals: { ...globals.browser },
    },
    rules: {
      ...js.configs.recommended.rules,
      // Every file is an IIFE under 'use strict'; keep it that way so nothing leaks onto window.
      strict: ['error', 'global'],
      'no-implicit-globals': 'error',
      'no-var': 'error',
      'prefer-const': 'error',
      eqeqeq: ['error', 'smart'],
      'no-unused-vars': ['error', { args: 'after-used', argsIgnorePattern: '^_', caughtErrors: 'none' }],
    },
  },
  {
    files: ['test/**/*.js'],
    ...js.configs.recommended,
    languageOptions: { ecmaVersion: 2022, sourceType: 'commonjs', globals: { ...globals.node } },
    rules: { ...js.configs.recommended.rules, 'prefer-const': 'error', 'no-var': 'error' },
  },
  {
    files: ['eslint.config.mjs'],
    ...js.configs.recommended,
    languageOptions: { sourceType: 'module', globals: { ...globals.node } },
  },
  {
    files: ['css/**/*.css'],
    plugins: { css },
    language: 'css/css',
    rules: {
      ...css.configs.recommended.rules,
      // The app already requires WebCodecs (current Chromium), so newly available Baseline features are fine.
      // accent-color only misses Baseline because of Safari, which cannot run the app anyway.
      'css/use-baseline': ['error', { available: 'newly', allowProperties: ['accent-color'] }],
      // `[hidden] { display: none !important }` must beat component display rules.
      'css/no-important': 'off',
    },
  },
];
