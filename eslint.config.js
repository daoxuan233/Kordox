// ESLint 9 flat config · Arrangement Studio 前端
import path from 'node:path';

import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const MOCK_IMPORT_MESSAGE =
  'IPC mock 只允许由 src/ipc/client.ts 在 DEV 分支动态加载（生产产物不得包含 mock，见 FA-12）。';

// IPC 边界清单（no-restricted-imports）。flat config 中同名规则由后出现的配置块整体覆盖：
// 今后任何配置块若需再次设置 no-restricted-imports，必须合并这两份清单，不得另起一份。
const IPC_RESTRICTED_PATHS = [
  {
    name: '@tauri-apps/api/core',
    message: '命令调用只允许经 src/ipc/client.ts（统一错误转换为 AppError）。',
  },
  {
    name: '@tauri-apps/api/event',
    message: '事件订阅只允许经 src/ipc/events.ts（StrictMode 安全的幂等订阅器）。',
  },
];

const IPC_RESTRICTED_PATTERNS = [
  {
    group: ['**/ipc/mock', '**/ipc/mock/**', './mock', './mock/**'],
    message: MOCK_IMPORT_MESSAGE,
  },
];

// ── 功能模块边界（M0-F01）：本地插件规则 kordox/module-boundaries ─────────────────────────
// 独立规则名，不占用 no-restricted-imports，避免与上面的 IPC 边界在 flat config 中互相覆盖。
// 规则 A（宿主隔离）：src/** 中除 src/main.tsx 与 src/modules/** 外的文件不得引用 src/modules/**；
//   src/main.tsx 只可引用装配入口（import './modules'），不得直接引用模块内部。
// 规则 B（模块间隔离）：src/modules/<id>/** 不得引用 src/modules/<other>/**，也不得反向引用装配入口
//   src/modules、src/modules/index*（及 src/modules 根下其它源码文件）；src/modules 根下的装配文件不受约束。
// 检查 ImportDeclaration / ExportNamedDeclaration（带 source）/ ExportAllDeclaration / ImportExpression（静态字符串），
// 解析 ./、../ 相对路径与 @/、src/、/src/ 别名。

const MODULES_DIR = 'src/modules';
const MODULES_PREFIX = `${MODULES_DIR}/`;
const HOST_ENTRY = 'src/main.tsx';
/** 装配入口：src/modules/index（可带源码扩展名）。 */
const ASSEMBLY_ENTRY_RE = /^index(?:\.[cm]?[jt]sx?)?$/;
/** 带源码扩展名的单段路径（src/modules 根下的文件，而非模块目录）。 */
const SOURCE_FILE_RE = /\.[cm]?[jt]sx?$/;

function toPosix(value) {
  return String(value).replace(/\\/g, '/');
}

/**
 * 把 context.filename 归一化为项目内 `src/...` 路径；不在 src/ 下返回 null。
 * 同时兼容 Windows 绝对路径（反斜杠、盘符）与 lintText 传入的相对 filePath。
 */
function toProjectPath(filename, cwd) {
  const file = path.posix.normalize(toPosix(filename));
  if (file.startsWith('src/')) return file;
  if (cwd) {
    const relative = path.posix.relative(path.posix.normalize(toPosix(cwd)), file);
    if (relative.startsWith('src/')) return relative;
  }
  const index = file.lastIndexOf('/src/');
  return index === -1 ? null : file.slice(index + 1);
}

/** 把 import 来源解析为项目路径（去掉末尾斜杠）；第三方包等非项目路径返回 null。 */
function resolveImportTarget(specifier, importerDir) {
  const spec = toPosix(specifier).split('?')[0];
  let target;
  if (spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../')) {
    target = path.posix.join(importerDir, spec);
  } else if (spec.startsWith('@/')) {
    target = `src/${spec.slice(2)}`;
  } else if (spec.startsWith('src/') || spec.startsWith('/src/')) {
    target = spec.replace(/^\//, '');
  } else {
    return null;
  }
  return path.posix.normalize(target).replace(/\/+$/, '');
}

/** 路径相对 src/modules 的余段：'' 表示 src/modules 本身；不在其下返回 null。 */
function modulesRest(projectPath) {
  if (projectPath === MODULES_DIR) return '';
  return projectPath.startsWith(MODULES_PREFIX) ? projectPath.slice(MODULES_PREFIX.length) : null;
}

function isAssemblyEntry(rest) {
  return rest === '' || ASSEMBLY_ENTRY_RE.test(rest);
}

/** import 来源的静态字符串值（字符串字面量或无插值模板）；动态表达式返回 null。 */
function staticSource(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? null;
  }
  return null;
}

const moduleBoundariesRule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        '功能模块边界：宿主不得引用 src/modules/**（src/main.tsx 的装配入口除外）；模块之间不得互相引用，也不得反向引用装配入口。',
    },
    schema: [],
    messages: {
      hostImport:
        '宿主代码不得引用功能模块 "{{source}}"（解析为 {{target}}）：模块只经 src/kernel/extensions.ts 的插槽挂载，唯一装配入口是 src/main.tsx 的 import "./modules"。',
      hostEntryDeepImport:
        'src/main.tsx 只能引用装配入口 import "./modules"，不得直接引用模块内部 "{{source}}"（解析为 {{target}}）。',
      crossModule:
        '模块 "{{module}}" 不得引用其他模块 "{{other}}"：{{source}}（解析为 {{target}}）。跨模块协作只经 src/kernel/**。',
      assemblyImport:
        '模块 "{{module}}" 不得反向引用装配入口 "{{source}}"（解析为 {{target}}）：src/modules/index.ts 只负责装配各模块。',
    },
  },
  create(context) {
    const importer = toProjectPath(context.filename, context.cwd);
    if (importer === null) return {};
    const importerRest = modulesRest(importer);
    // src/modules 根下的文件（装配入口 index.ts 等）负责引入各 ./<id>，不受约束。
    if (importerRest !== null && !importerRest.includes('/')) return {};
    const importerModule = importerRest === null ? null : importerRest.split('/')[0];
    const importerDir = path.posix.dirname(importer);

    function check(sourceNode) {
      const source = staticSource(sourceNode);
      if (source === null) return;
      const target = resolveImportTarget(source, importerDir);
      if (target === null) return;
      const rest = modulesRest(target);
      if (rest === null) return;
      const data = { source, target };

      if (importerModule === null) {
        // 规则 A：宿主侧
        if (importer !== HOST_ENTRY) {
          context.report({ node: sourceNode, messageId: 'hostImport', data });
        } else if (!isAssemblyEntry(rest)) {
          context.report({ node: sourceNode, messageId: 'hostEntryDeepImport', data });
        }
        return;
      }

      // 规则 B：模块侧
      const other = rest.split('/')[0];
      if (isAssemblyEntry(rest) || (!rest.includes('/') && SOURCE_FILE_RE.test(rest))) {
        context.report({
          node: sourceNode,
          messageId: 'assemblyImport',
          data: { ...data, module: importerModule },
        });
      } else if (other !== importerModule) {
        context.report({
          node: sourceNode,
          messageId: 'crossModule',
          data: { ...data, module: importerModule, other },
        });
      }
    }

    return {
      ImportDeclaration(node) {
        check(node.source);
      },
      ExportNamedDeclaration(node) {
        if (node.source) check(node.source);
      },
      ExportAllDeclaration(node) {
        check(node.source);
      },
      ImportExpression(node) {
        check(node.source);
      },
    };
  },
};

const kordoxPlugin = {
  meta: { name: 'eslint-plugin-kordox-local' },
  rules: { 'module-boundaries': moduleBoundariesRule },
};

export default tseslint.config(
  {
    ignores: [
      'dist/**',
      'dist-ssr/**',
      'coverage/**',
      'node_modules/**',
      'target/**',
      'src-tauri/**',
      'companion-shell/android/**',
      'src/ipc/bindings/**',
      'docs/**',
      'crates/**/tests/fixtures/**',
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
    files: ['vite.config.ts', 'companion-shell/*.ts', 'companion-shell/tests/*.mjs'],
    languageOptions: { globals: { ...globals.node } },
  },

  // IPC 边界：业务代码只能经 src/ipc/client.ts 与 src/ipc/events.ts 访问后端
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['src/ipc/client.ts', 'src/ipc/mock/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        { paths: IPC_RESTRICTED_PATHS, patterns: IPC_RESTRICTED_PATTERNS },
      ],
    },
  },

  // 功能模块边界（M0-F01）：宿主 ↔ 模块、模块 ↔ 模块隔离；独立规则名，与 IPC 边界并存
  {
    files: ['src/**/*.{ts,tsx}'],
    plugins: { kordox: kordoxPlugin },
    rules: { 'kordox/module-boundaries': 'error' },
  },
);
