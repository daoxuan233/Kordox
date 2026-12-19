// ESLint 9 flat config · Kordox companion PWA（只加严：在根配置通用规则之上追加框架与边界纪律）
//
// 运行方式：npm --prefix companion run lint（根 npx eslint . 仍用根配置检查 companion/**）。
// flat config 中同名规则由后出现的配置块整体覆盖，因此三处 no-restricted-imports 各自写全清单。

import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const FRAMEWORK_MESSAGE =
  '框架包只允许出现在 src/ui/runtime.ts（preact / preact/*）与 src/app/store.ts（仅 @preact/signals）；屏组件经 useStore 取普通值。';
const REACT_MESSAGE = '本工程为 Preact 档（M2-UD-04 = A）：不得引入 react / react-dom / zustand。';
const TAURI_MESSAGE = 'companion 是独立 PWA，不得引用桌面端 @tauri-apps/*。';
const RELAY_MESSAGE = 'relay/ 为独立许可（FSL-1.1-ALv2）目录，companion 不得引用其中任何源码。';
const CAPACITOR_MESSAGE =
  'companion 只经 src/platform/** 与注入的 globalThis.Capacitor 交互（INV-M4-10）：不得引用 @capacitor/* 或 companion-shell/**。';

const preactPath = { name: 'preact', message: FRAMEWORK_MESSAGE };
const signalsPath = { name: '@preact/signals', message: FRAMEWORK_MESSAGE };
const preactPattern = { group: ['preact/*'], message: FRAMEWORK_MESSAGE };
const signalsPattern = { group: ['@preact/signals-*'], message: FRAMEWORK_MESSAGE };

const REACT_PATHS = [
  { name: 'react', message: REACT_MESSAGE },
  { name: 'react-dom', message: REACT_MESSAGE },
  { name: 'zustand', message: REACT_MESSAGE },
];
const BOUNDARY_PATTERNS = [
  { group: ['react/*', 'react-dom/*', 'zustand/*'], message: REACT_MESSAGE },
  { group: ['@tauri-apps/*'], message: TAURI_MESSAGE },
  { group: ['relay', 'relay/*', '**/relay', '**/relay/**'], message: RELAY_MESSAGE },
  { group: ['@capacitor/*'], message: CAPACITOR_MESSAGE },
  { group: ['companion-shell', 'companion-shell/*', '**/companion-shell', '**/companion-shell/**'], message: CAPACITOR_MESSAGE },
];

/** 全局：四类框架包与边界一律禁止。 */
const GLOBAL_RESTRICTION = {
  paths: [preactPath, signalsPath, ...REACT_PATHS],
  patterns: [preactPattern, signalsPattern, ...BOUNDARY_PATTERNS],
};
/** src/ui/runtime.ts：放行 preact / preact/hooks / preact/compat 等，其余照禁。 */
const RUNTIME_RESTRICTION = {
  paths: [signalsPath, ...REACT_PATHS],
  patterns: [signalsPattern, ...BOUNDARY_PATTERNS],
};
/** src/app/store.ts：只放行 @preact/signals（不放行 preact/hooks；需要 hooks 时经 ../ui/runtime）。 */
const STORE_RESTRICTION = {
  paths: [preactPath, ...REACT_PATHS],
  patterns: [preactPattern, signalsPattern, ...BOUNDARY_PATTERNS],
};

export default tseslint.config(
  { ignores: ['bench/**', 'node_modules/**', 'dist/**'] },

  {
    files: ['**/*.{js,mjs,cjs}'],
    extends: [js.configs.recommended],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.node },
    },
  },

  {
    files: ['**/*.{ts,tsx}'],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.browser },
    },
    plugins: { 'react-hooks': reactHooks },
    rules: {
      ...reactHooks.configs.recommended.rules,
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' },
      ],
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/consistent-type-imports': 'error',
      'no-console': ['error', { allow: ['warn', 'error'] }],
      eqeqeq: ['error', 'always'],
      'no-var': 'error',
      'prefer-const': 'error',
      'no-restricted-imports': ['error', GLOBAL_RESTRICTION],
    },
  },

  {
    files: ['vite.config.ts', 'vite.sw.config.ts'],
    languageOptions: { globals: { ...globals.node } },
  },

  // Playwright E2E（tests/e2e/**，在 Node 中执行；页内驱动 harness/** 运行在浏览器）：只追加 Node 全局声明，不放宽任何规则。
  {
    files: ['playwright.config.ts', 'tests/e2e/**/*.ts'],
    ignores: ['tests/e2e/support/harness/**'],
    languageOptions: { globals: { ...globals.node } },
  },

  {
    files: ['src/ui/runtime.ts'],
    rules: { 'no-restricted-imports': ['error', RUNTIME_RESTRICTION] },
  },

  {
    files: ['src/app/store.ts'],
    rules: { 'no-restricted-imports': ['error', STORE_RESTRICTION] },
  },
);
