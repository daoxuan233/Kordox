#!/usr/bin/env node
// hello-shell 双档生成（docs/V1.2/m2/w1-task-cards.md §4.5 ①）。
//
// 从共享模板 companion/bench/hello-shell/template/（hash 路由 + 3 个占位屏 + tokens.css + 一次 SHA-256 调用）
// 在 target/companion-hello-shell/{a-preact, b-react19} 生成两个变体并各自安装依赖：
//   A 档：preact@10 + @preact/signals + @preact/preset-vite
//   B 档：react@19 + react-dom@19 + zustand@5 + @vitejs/plugin-react（与根 package.json 同主版本）
// 模板只 import 由本脚本按变体写入的 ./runtime（AP-4 同构），模板源码本身不含任何框架 import。
// 依赖只装在 target/ 下，绝不写入 companion/package.json 与锁文件；构建产物由 compare.mjs 输出到 target/companion-bench-dist/。
//
// 用法：node companion/bench/hello-shell/run.mjs [--variant <a-preact|b-react19>] [--skip-install] [--clean] [--help]
//   --clean 只删除 target/companion-hello-shell/（安装目录，用后清理）；target/companion-bench-dist/ 保留供真机部署。
// 退出码：0 = 成功；1 = 安装失败；2 = 用法错误或模板缺失。

import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const TAG = '[hello-shell:run]';
const USAGE =
  '用法：node companion/bench/hello-shell/run.mjs [--variant <a-preact|b-react19>] [--skip-install] [--clean] [--help]';

export const BENCH_DIR = dirname(fileURLToPath(import.meta.url));
export const COMPANION_DIR = resolve(BENCH_DIR, '..', '..');
export const REPO_ROOT = resolve(COMPANION_DIR, '..');
export const TEMPLATE_DIR = join(BENCH_DIR, 'template');
export const WORK_ROOT = join(REPO_ROOT, 'target', 'companion-hello-shell');
export const DIST_ROOT = join(REPO_ROOT, 'target', 'companion-bench-dist');
const DESIGN_VARS_SOURCE = join(COMPANION_DIR, 'src', 'styles', 'tokens.css');

const slash = (value) => String(value).split('\\').join('/');
export const display = (path) => slash(relative(REPO_ROOT, path)) || '.';

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function versionOf(pkg, name, fallback) {
  for (const field of ['dependencies', 'devDependencies']) {
    const value = pkg?.[field]?.[name];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return fallback;
}

const companionPkg = readJson(join(COMPANION_DIR, 'package.json'));
const rootPkg = existsSync(join(REPO_ROOT, 'package.json')) ? readJson(join(REPO_ROOT, 'package.json')) : {};

/** 两档共用：同一 Vite 主版本（取 companion/package.json）与同一 @noble/hashes。 */
const SHARED = {
  dependencies: { '@noble/hashes': versionOf(companionPkg, '@noble/hashes', '^1.8.0') },
  devDependencies: { vite: versionOf(companionPkg, 'vite', '^6.0.0') },
};

const RUNTIME_A = `// 由 companion/bench/hello-shell/run.mjs 生成（A 档：Preact 10 + @preact/signals），请勿手改。
import { signal, useComputed, type Signal } from '@preact/signals';
import { render as preactRender, type ComponentChild } from 'preact';

export { useLayoutEffect } from 'preact/hooks';

export interface Store<S> {
  get(): S;
  set(next: S): void;
}

const states = new WeakMap<object, Signal<unknown>>();

export function createStore<S>(initial: S): Store<S> {
  const state = signal<S>(initial);
  const store: Store<S> = {
    get: () => state.peek(),
    set: (next: S) => {
      state.value = next;
    },
  };
  states.set(store, state as Signal<unknown>);
  return store;
}

export function useStore<S, T>(store: Store<S>, selector: (state: S) => T): T {
  const state = states.get(store) as Signal<S>;
  return useComputed(() => selector(state.value)).value;
}

export function render(node: ComponentChild, root: Element): void {
  preactRender(node, root);
}
`;

const RUNTIME_B = `// 由 companion/bench/hello-shell/run.mjs 生成（B 档：React 19 + react-dom 19 + Zustand 5），请勿手改。
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { useStore as useZustandStore } from 'zustand';
import { createStore as createVanillaStore, type StoreApi } from 'zustand/vanilla';

export { useLayoutEffect } from 'react';

export interface Store<S> {
  get(): S;
  set(next: S): void;
}

const apis = new WeakMap<object, StoreApi<unknown>>();

export function createStore<S>(initial: S): Store<S> {
  const api = createVanillaStore<S>()(() => initial);
  const store: Store<S> = {
    get: () => api.getState(),
    set: (next: S) => api.setState(next, true),
  };
  apis.set(store, api as StoreApi<unknown>);
  return store;
}

export function useStore<S, T>(store: Store<S>, selector: (state: S) => T): T {
  return useZustandStore(apis.get(store) as StoreApi<S>, selector);
}

export function render(node: ReactNode, root: Element): void {
  createRoot(root).render(node);
}
`;

function viteConfig(variantId, pluginImport, pluginCall) {
  return `// 由 companion/bench/hello-shell/run.mjs 生成，请勿手改。两档构建选项一致：es2022、默认压缩、无 sourcemap。
import { fileURLToPath } from 'node:url';
${pluginImport}
import { defineConfig } from 'vite';

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: './',
  cacheDir: 'node_modules/.vite',
  logLevel: 'warn',
  plugins: [${pluginCall}],
  build: {
    outDir: '../../companion-bench-dist/${variantId}',
    emptyOutDir: true,
    manifest: true,
    target: 'es2022',
    sourcemap: false,
    reportCompressedSize: false,
  },
});
`;
}

export const VARIANTS = Object.freeze({
  'a-preact': Object.freeze({
    id: 'a-preact',
    tier: 'A',
    label: 'Preact 10 + @preact/signals',
    frameworkPackages: ['preact', '@preact/signals'],
    dependencies: {
      preact: versionOf(companionPkg, 'preact', '^10.26.0'),
      '@preact/signals': versionOf(companionPkg, '@preact/signals', '^2.0.0'),
    },
    devDependencies: { '@preact/preset-vite': versionOf(companionPkg, '@preact/preset-vite', '^2.10.0') },
    runtime: RUNTIME_A,
    config: viteConfig(
      'a-preact',
      "import preact from '@preact/preset-vite';",
      'preact({ prefreshEnabled: false, reactAliasesEnabled: false })',
    ),
  }),
  'b-react19': Object.freeze({
    id: 'b-react19',
    tier: 'B',
    label: 'React 19 + react-dom 19 + Zustand 5',
    frameworkPackages: ['react', 'react-dom', 'zustand'],
    dependencies: {
      react: versionOf(rootPkg, 'react', '^19.0.0'),
      'react-dom': versionOf(rootPkg, 'react-dom', '^19.0.0'),
      zustand: versionOf(rootPkg, 'zustand', '^5.0.0'),
    },
    devDependencies: { '@vitejs/plugin-react': versionOf(rootPkg, '@vitejs/plugin-react', '^4.3.0') },
    runtime: RUNTIME_B,
    config: viteConfig('b-react19', "import react from '@vitejs/plugin-react';", 'react()'),
  }),
});

export function variantDir(id) {
  return join(WORK_ROOT, id);
}

export function variantDist(id) {
  return join(DIST_ROOT, id);
}

/** 生成一个变体：复制模板、写入 runtime / package.json / vite.config.mjs，并复制 companion 的 tokens.css。 */
export function generate(id) {
  const variant = VARIANTS[id];
  const dir = variantDir(id);
  rmSync(join(dir, 'src'), { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  cpSync(TEMPLATE_DIR, dir, { recursive: true });
  cpSync(DESIGN_VARS_SOURCE, join(dir, 'src', 'tokens.css'));
  writeFileSync(join(dir, 'src', 'runtime.ts'), variant.runtime);
  writeFileSync(join(dir, 'vite.config.mjs'), variant.config);
  const pkg = {
    name: `kordox-hello-shell-${id}`,
    private: true,
    type: 'module',
    description: `Kordox companion hello-shell benchmark (${variant.label}); generated, do not edit`,
    license: 'Apache-2.0',
    dependencies: { ...SHARED.dependencies, ...variant.dependencies },
    devDependencies: { ...SHARED.devDependencies, ...variant.devDependencies },
  };
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
  return dir;
}

export function install(id) {
  const dir = variantDir(id);
  const result = spawnSync('npm install --no-audit --no-fund --ignore-scripts --loglevel=error', {
    cwd: dir,
    stdio: 'inherit',
    shell: true,
  });
  return result.status === 0;
}

function parseArgs(argv) {
  const opts = { variants: Object.keys(VARIANTS), skipInstall: false, clean: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--variant') {
      const value = argv[i + 1];
      if (!value || !Object.hasOwn(VARIANTS, value)) throw new Error(`--variant 只接受 ${Object.keys(VARIANTS).join(' / ')}`);
      opts.variants = [value];
      i += 1;
    } else if (arg === '--skip-install') {
      opts.skipInstall = true;
    } else if (arg === '--clean') {
      opts.clean = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return opts;
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`${TAG} ${err instanceof Error ? err.message : String(err)}`);
    console.error(USAGE);
    return 2;
  }
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }
  if (opts.clean) {
    rmSync(WORK_ROOT, { recursive: true, force: true });
    console.log(`${TAG} 已清理 ${display(WORK_ROOT)}/（构建产物 ${display(DIST_ROOT)}/ 保留）`);
    return 0;
  }
  if (!existsSync(join(TEMPLATE_DIR, 'src', 'main.tsx')) || !existsSync(DESIGN_VARS_SOURCE)) {
    console.error(`${TAG} 模板或 tokens.css 缺失：${display(TEMPLATE_DIR)}`);
    return 2;
  }
  for (const id of opts.variants) {
    const dir = generate(id);
    console.log(`${TAG} ${id}（${VARIANTS[id].label}）→ ${display(dir)}/`);
    if (opts.skipInstall) continue;
    if (!install(id)) {
      console.error(`${TAG} ${id} 依赖安装失败`);
      return 1;
    }
  }
  console.log(`${TAG} 完成；下一步：node companion/bench/hello-shell/compare.mjs`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
