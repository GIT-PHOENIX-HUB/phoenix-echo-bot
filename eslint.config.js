import js from '@eslint/js';
import globals from 'globals';

export default [
  { ignores: ['node_modules/', 'archive/', 'docs/', 'automation/'] },
  js.configs.recommended,
  {
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: globals.node },
    rules: {
      // Starting `_` marks something left unused on purpose.
      'no-unused-vars': ['error', { args: 'none', varsIgnorePattern: '^_', caughtErrors: 'none' }]
    }
  }
];
