'use strict';

const js = require('@eslint/js');
const globals = require('globals');

const sharedRules = {
  eqeqeq: ['error', 'always'],
  'no-var': 'error',
  'prefer-const': 'error',
  'no-unused-vars': ['error', { argsIgnorePattern: '^_', caughtErrors: 'none' }],
  'no-implicit-globals': 'error',
  'no-throw-literal': 'error',
  'no-return-assign': 'error',
  'no-shadow': 'error',
  'no-console': 'off',
  'require-await': 'off',
};

module.exports = [
  { ignores: ['node_modules/**', 'android-tv/**', 'tv/**', 'data/**', 'logs/**'] },
  js.configs.recommended,
  {
    files: ['server.js', 'src/**/*.js', 'test/**/*.js', 'scripts/**/*.js', 'eslint.config.js'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'commonjs', globals: globals.node },
    rules: sharedRules,
  },
  {
    files: ['public/sw.js'],
    languageOptions: { ecmaVersion: 2022, sourceType: 'script', globals: globals.serviceworker },
    rules: sharedRules,
  },
  {
    // Browser tests drive a real page: the functions passed to page.evaluate run in the browser.
    files: ['test/browser/**/*.js'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'commonjs', globals: { ...globals.node, ...globals.browser } },
    rules: sharedRules,
  },
  {
    // Browser code: plain scripts, no bundler. Vue comes from /vendor/vue.js.
    files: ['public/**/*.js'],
    ignores: ['public/sw.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'script',
      globals: { ...globals.browser, Vue: 'readonly', JarvisLib: 'readonly', JarvisNav: 'readonly', JarvisStatus: 'readonly', JarvisRelease: 'readonly', module: 'readonly' },
    },
    rules: { ...sharedRules, 'no-implicit-globals': 'off' },
  },
];
