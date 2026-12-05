// ESLint 9 flat config · Arrangement Studio 前端
import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const MOCK_IMPORT_MESSAGE =
  'IPC mock 只允许由 src/ipc/client.ts 在 DEV 分支动态加载（生产产物不得包含 mock，见 FA-12）。';

export default tseslint.config(
  {
    ignores: [
      'dist/**',
      'dist-ssr/**',
      'coverage/**',
      'node_modules/**',
      'target/**',
      'src-tauri/**',
      'src/ipc/bindings/**',
      'docs/**',
    ],
  },

  // 纯 JS（脚本与配置文件，运行在 Node 中）
  {
    files: ['**/*.{js,mjs,cjs}'],
    extends: [js.configs.recommended],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.node },
    },
  },

  // TypeScript / React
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
      'no-console': ['warn', { allow: ['info', 'warn', 'error'] }],
    },
  },

  // vite.config.ts 在 Node 中执行
  {
    files: ['vite.config.ts'],
    languageOptions: { globals: { ...globals.node } },
  },

  // IPC 边界：业务代码只能经 src/ipc/client.ts 与 src/ipc/events.ts 访问后端
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['src/ipc/client.ts', 'src/ipc/mock/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@tauri-apps/api/core',
              message: '命令调用只允许经 src/ipc/client.ts（统一错误转换为 AppError）。',
            },
            {
              name: '@tauri-apps/api/event',
              message: '事件订阅只允许经 src/ipc/events.ts（StrictMode 安全的幂等订阅器）。',
            },
          ],
          patterns: [
            {
              group: ['**/ipc/mock', '**/ipc/mock/**', './mock', './mock/**'],
              message: MOCK_IMPORT_MESSAGE,
            },
          ],
        },
      ],
    },
  },
);
