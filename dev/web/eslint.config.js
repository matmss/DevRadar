// ESLint flat config, as in Vite's React template (create-vite 9.0.7, its last ESLint-based one):
// @eslint/js recommended, react-hooks recommended, react-refresh's Vite preset, browser globals.
import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import { defineConfig, globalIgnores } from 'eslint/config';

export default defineConfig([
  // build/ is `vite build`'s output (vite.config.js `build.outDir`); node_modules is ignored by default.
  globalIgnores(['build', 'node_modules']),
  {
    files: ['**/*.{js,jsx}'],
    extends: [
      js.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      globals: globals.browser,
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
  },
  {
    // Vitest runs with `globals: true` (describe/it/expect/vi), in Node with jsdom (`global`).
    files: ['src/**/*.test.{js,jsx}', 'src/setupTests.js'],
    languageOptions: {
      globals: { ...globals.vitest, ...globals.node },
    },
  },
  {
    // Loaded by Vite/Vitest in Node.
    files: ['vite.config.js', 'eslint.config.js'],
    languageOptions: {
      globals: globals.node,
    },
  },
]);
