#!/usr/bin/env node
// FA-13 · 前端包体预算与入口隔离门禁（M2-FE-06 · docs/V1.0/m2-plan.md §3.7）
//
// 构建后执行：npm run build && node scripts/fe-bundle-budget.mjs
//
// 数据源（均由 vite.config.ts 在 build 时产出）：
//   - dist/.vite/manifest.json        build.manifest = true：入口 / 动态入口 / 静态 imports / css / 资产
//   - dist/.vite/chunk-modules.json   emitChunkModuleMap 插件：每个 chunk 打包进去的模块 ID（manifest 不含此信息）
//
// 预算（gzip -9，zlib.gzipSync level 9，逐文件精确计量后求和）：
//   - 入口 JS（入口 chunk + 其静态依赖 chunk）   ≤ 220,000 B
//   - 入口 CSS（入口及其静态依赖引入的全部 CSS） ≤  30,000 B
//   - WorkBoard 系（动态入口 + 其独有的静态依赖，JS + CSS）     ≤ 60,000 B
//   - TopologyCanvas 系（动态入口 + 其独有的静态依赖，JS + CSS）≤ 40,000 B
// FA-13 隔离：入口 chunk 及其静态依赖的模块列表中不得出现 src/components/board/ 或 src/components/canvas/ 下的任何模块；
//   WorkBoard.tsx / TopologyCanvas.tsx 必须是动态入口（React.lazy / dynamic import 拆出的独立 chunk）。
// IMG-01：12 张主题插画必须作为独立 .svg 资产产出（assetsInlineLimit 对 .svg 返回 false，不内联进 JS）。
//
// 用法：node scripts/fe-bundle-budget.mjs [--dist <dir>] [--json <file>] [--quiet]
// 退出码：0 = 全部通过；1 = 超出预算 / FA-13 违例 / 插画被内联；2 = 用法错误 / 产物或清单缺失。

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { gzipSync } from 'node:zlib';

const BUDGETS = Object.freeze({
  entryJs: 220_000,
  entryCss: 30_000,
  workBoard: 60_000,
  topologyCanvas: 40_000,
});

const WORKBOARD_SRC = 'src/components/board/WorkBoard.tsx';
const CANVAS_SRC = 'src/components/canvas/TopologyCanvas.tsx';
/** 入口 chunk 及其静态依赖中禁止出现的模块（FA-13）。 */
const FORBIDDEN_IN_ENTRY = /(?:^|\/)src\/components\/(?:board|canvas)\//;

const ILLUSTRATION_SCENES = [
  'chat-empty',
  'onboarding-strip',
  'board-empty',
  'board-no-waiting',
  'canvas-idle',
  'bridge-offline',
];
const ILLUSTRATION_SOURCES = ILLUSTRATION_SCENES.flatMap((scene) => [
  `src/assets/illustrations/${scene}-dark.svg`,
  `src/assets/illustrations/${scene}-light.svg`,
]);

class UsageError extends Error {}

function parseArgs(argv) {
  const opts = { dist: 'dist', json: null, quiet: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dist' || arg === '--json') {
      const value = argv[i + 1];
      if (!value) throw new UsageError(`${arg} 需要一个参数`);
      opts[arg.slice(2)] = value;
      i += 1;
    } else if (arg === '--quiet') {
      opts.quiet = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else {
      throw new UsageError(`未知参数：${arg}`);
    }
  }
  return opts;
}

function slash(value) {
  return String(value).split('\\').join('/');
}

function readJson(file, label) {
  if (!existsSync(file)) throw new UsageError(`未找到 ${label}：${file}（请先执行 npm run build；vite.config.ts 需开启 build.manifest）`);
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new UsageError(`${label} 不是合法 JSON：${err instanceof Error ? err.message : String(err)}`);
  }
}

function formatBytes(value) {
  return `${value.toLocaleString('en-US')} B`;
}

function isJs(file) {
  return /\.(?:m?js|cjs)$/i.test(file);
}

function isCss(file) {
  return /\.css$/i.test(file);
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[fe-bundle-budget] ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  if (opts.help) {
    console.log('用法：node scripts/fe-bundle-budget.mjs [--dist <dir>] [--json <file>] [--quiet]');
    return 0;
  }

  const distDir = resolve(process.cwd(), opts.dist);
  let manifest;
  let moduleMap;
  try {
    if (!existsSync(distDir) || !statSync(distDir).isDirectory()) {
      throw new UsageError(`未找到构建产物目录：${distDir}（请先执行 npm run build）`);
    }
    manifest = readJson(join(distDir, '.vite', 'manifest.json'), 'Vite manifest');
    moduleMap = readJson(join(distDir, '.vite', 'chunk-modules.json'), 'chunk 模块清单（vite.config.ts emitChunkModuleMap）');
  } catch (err) {
    console.error(`[fe-bundle-budget] ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    console.error('[fe-bundle-budget] manifest 形状不符（应为 key → chunk 描述的对象）');
    return 2;
  }
  const chunks = Array.isArray(moduleMap?.chunks) ? moduleMap.chunks : null;
  if (chunks === null) {
    console.error('[fe-bundle-budget] chunk-modules.json 缺少 chunks 数组');
    return 2;
  }

  const violations = [];
  const sizeCache = new Map();
  const measure = (file) => {
    const key = slash(file);
    let hit = sizeCache.get(key);
    if (!hit) {
      const full = join(distDir, key);
      if (!existsSync(full)) {
        violations.push(`产物文件缺失：${key}（manifest 引用了不存在的文件）`);
        hit = { raw: 0, gzip: 0 };
      } else {
        const buf = readFileSync(full);
        hit = { raw: buf.length, gzip: gzipSync(buf, { level: 9 }).length };
      }
      sizeCache.set(key, hit);
    }
    return hit;
  };

  /* ── manifest：入口与静态依赖闭包 ── */
  const entryKeys = Object.keys(manifest).filter((key) => manifest[key]?.isEntry === true);
  if (entryKeys.length === 0) {
    console.error('[fe-bundle-budget] manifest 中没有 isEntry 的 chunk');
    return 2;
  }

  const staticClosure = (keys) => {
    const seen = new Set();
    const stack = [...keys];
    while (stack.length > 0) {
      const key = stack.pop();
      if (seen.has(key) || !manifest[key]) continue;
      seen.add(key);
      for (const next of manifest[key].imports ?? []) stack.push(next);
    }
    return seen;
  };

  const filesOf = (keys) => {
    const js = new Set();
    const css = new Set();
    for (const key of keys) {
      const entry = manifest[key];
      if (entry?.file && isJs(entry.file)) js.add(slash(entry.file));
      if (entry?.file && isCss(entry.file)) css.add(slash(entry.file));
      for (const file of entry?.css ?? []) css.add(slash(file));
    }
    return { js: [...js].sort(), css: [...css].sort() };
  };

  const entryClosure = staticClosure(entryKeys);
  const entryFiles = filesOf(entryClosure);

  /* ── chunk 模块清单：按 rollup imports（文件名）再求一次入口闭包，两种口径取并集 ── */
  const chunkByFile = new Map(chunks.map((chunk) => [slash(chunk.fileName), chunk]));
  const entryChunkFiles = new Set();
  const fileStack = [
    ...entryFiles.js,
    ...chunks.filter((chunk) => chunk.isEntry).map((chunk) => slash(chunk.fileName)),
  ];
  while (fileStack.length > 0) {
    const file = fileStack.pop();
    if (entryChunkFiles.has(file)) continue;
    entryChunkFiles.add(file);
    for (const next of chunkByFile.get(file)?.imports ?? []) {
      const nextFile = slash(next);
      if (isJs(nextFile) && !entryChunkFiles.has(nextFile)) fileStack.push(nextFile);
    }
  }
  const entryJsFiles = [...entryChunkFiles].sort();

  const entryModules = [];
  for (const file of entryChunkFiles) {
    const chunk = chunkByFile.get(file);
    if (!chunk) {
      violations.push(`chunk 模块清单缺少入口闭包中的 ${file}（无法证明 FA-13 隔离）`);
      continue;
    }
    for (const id of chunk.modules ?? []) entryModules.push({ file, id: slash(id) });
  }
  const leaked = entryModules.filter((item) => FORBIDDEN_IN_ENTRY.test(item.id));
  for (const item of leaked) {
    violations.push(`FA-13：入口闭包 ${item.file} 打包了 ${item.id}（看板 / 画布必须是独立动态 chunk）`);
  }
  if (entryModules.length === 0) {
    violations.push('入口闭包的模块列表为空（chunk-modules.json 与 manifest 不一致）');
  }

  /* ── 动态入口：WorkBoard 系 / TopologyCanvas 系 ── */
  const findDynamic = (src, label) => {
    const key = Object.keys(manifest).find((k) => slash(k) === src || slash(manifest[k]?.src ?? '') === src);
    if (!key) {
      violations.push(`FA-13：manifest 中找不到 ${label}（${src}）——它没有被拆成独立 chunk`);
      return null;
    }
    if (manifest[key].isDynamicEntry !== true) {
      violations.push(`FA-13：${label}（${src}）不是动态入口（isDynamicEntry 必须为 true）`);
    }
    if (entryClosure.has(key)) {
      violations.push(`FA-13：${label}（${src}）出现在入口的静态依赖闭包中`);
    }
    return key;
  };

  const family = (src, label) => {
    const key = findDynamic(src, label);
    if (key === null) return { key: null, js: [], css: [], gzip: 0, raw: 0 };
    const own = [...staticClosure([key])].filter((k) => !entryClosure.has(k));
    const files = filesOf(own);
    const css = files.css.filter((file) => !entryFiles.css.includes(file));
    let gzip = 0;
    let raw = 0;
    for (const file of [...files.js, ...css]) {
      const size = measure(file);
      gzip += size.gzip;
      raw += size.raw;
    }
    return { key, js: files.js, css, gzip, raw };
  };

  const sum = (files) =>
    files.reduce(
      (acc, file) => {
        const size = measure(file);
        return { raw: acc.raw + size.raw, gzip: acc.gzip + size.gzip };
      },
      { raw: 0, gzip: 0 },
    );

  const entryJs = sum(entryJsFiles);
  const entryCss = sum(entryFiles.css);
  const board = family(WORKBOARD_SRC, 'WorkBoard');
  const canvas = family(CANVAS_SRC, 'TopologyCanvas');

  const checks = [
    { id: 'entry-js', label: '入口 JS（入口 + 静态依赖）', gzip: entryJs.gzip, raw: entryJs.raw, budget: BUDGETS.entryJs, files: entryJsFiles },
    { id: 'entry-css', label: '入口 CSS', gzip: entryCss.gzip, raw: entryCss.raw, budget: BUDGETS.entryCss, files: entryFiles.css },
    { id: 'workboard', label: 'WorkBoard 系（JS + CSS）', gzip: board.gzip, raw: board.raw, budget: BUDGETS.workBoard, files: [...board.js, ...board.css] },
    { id: 'topology-canvas', label: 'TopologyCanvas 系（JS + CSS）', gzip: canvas.gzip, raw: canvas.raw, budget: BUDGETS.topologyCanvas, files: [...canvas.js, ...canvas.css] },
  ];
  for (const check of checks) {
    check.pass = check.gzip <= check.budget;
    if (!check.pass) {
      violations.push(`${check.label} gzip ${formatBytes(check.gzip)} 超出预算 ${formatBytes(check.budget)}`);
    }
  }
  if (entryJsFiles.length === 0) violations.push('入口闭包中没有任何 JS 文件');
  if (entryFiles.css.length === 0) violations.push('入口闭包中没有任何 CSS 文件');

  /* ── IMG-01：插画作为独立 .svg 资产产出（未被内联） ──
   * 口径 1：manifest 中以源路径为键（或 src 字段）的资产条目（键可能带 ?url 查询串，比较前去掉）；
   * 口径 2（兜底）：任一 chunk 的 assets 列表里出现 `<scene>-<theme>-<hash>.svg`（Vite 缺省 assetFileNames）。
   * 两种口径都找不到即视为被内联或丢失。 */
  const bare = (value) => slash(value).split('?')[0];
  const referencedAssets = new Set();
  for (const entry of Object.values(manifest)) {
    for (const file of entry?.assets ?? []) referencedAssets.add(slash(file));
    if (entry?.file && /\.svg$/i.test(entry.file)) referencedAssets.add(slash(entry.file));
  }
  const illustrations = ILLUSTRATION_SOURCES.map((src) => {
    const key = Object.keys(manifest).find((k) => bare(k) === src || bare(manifest[k]?.src ?? '') === src);
    let file = key ? slash(manifest[key].file ?? '') : null;
    if (file === null || file === '') {
      const stem = src.slice(src.lastIndexOf('/') + 1).replace(/\.svg$/i, '');
      const prefix = `${stem}-`;
      file =
        [...referencedAssets].find((asset) => {
          const name = asset.slice(asset.lastIndexOf('/') + 1);
          return name.startsWith(prefix) && /^[A-Za-z0-9_-]+\.svg$/.test(name.slice(prefix.length));
        }) ?? null;
    }
    const emitted = file !== null && /\.svg$/i.test(file) && existsSync(join(distDir, file));
    if (!emitted) {
      violations.push(`IMG-01：${src} 没有作为独立 .svg 资产产出（检查 assetsInlineLimit 是否对 .svg 返回 false）`);
    }
    return { src, file, emitted };
  });

  /* ── 输出 ── */
  if (!opts.quiet || violations.length > 0) {
    console.log(`[fe-bundle-budget] dist = ${distDir}`);
    for (const check of checks) {
      console.log(
        `  ${check.pass ? 'PASS' : 'FAIL'}  ${check.label}: gzip ${formatBytes(check.gzip)} / 预算 ${formatBytes(check.budget)}` +
          `（原始 ${formatBytes(check.raw)}，${check.files.length} 个文件）`,
      );
      for (const file of check.files) {
        const size = measure(file);
        console.log(`          - ${file}  gzip ${formatBytes(size.gzip)}  raw ${formatBytes(size.raw)}`);
      }
    }
    console.log(
      `  ${leaked.length === 0 ? 'PASS' : 'FAIL'}  FA-13 入口隔离：入口闭包 ${entryChunkFiles.size} 个 chunk / ${entryModules.length} 个模块，` +
        `board / canvas 模块 ${leaked.length} 个`,
    );
    console.log(
      `  ${illustrations.every((item) => item.emitted) ? 'PASS' : 'FAIL'}  IMG-01 插画独立资产：` +
        `${illustrations.filter((item) => item.emitted).length} / ${illustrations.length}`,
    );
  }

  const summary = {
    generatedAt: new Date().toISOString(),
    dist: slash(distDir),
    gzipLevel: 9,
    budgets: BUDGETS,
    checks: checks.map(({ id, label, gzip, raw, budget, pass, files }) => ({
      id,
      label,
      gzip,
      raw,
      budget,
      pass,
      files: files.map((file) => ({ file, ...measure(file) })),
    })),
    fa13: {
      entryChunks: [...entryChunkFiles].sort(),
      entryModuleCount: entryModules.length,
      forbiddenModules: leaked,
      workBoardKey: board.key,
      topologyCanvasKey: canvas.key,
    },
    illustrations,
    violations,
    pass: violations.length === 0,
  };
  if (opts.json) {
    const out = resolve(process.cwd(), opts.json);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    if (!opts.quiet) console.log(`[fe-bundle-budget] summary -> ${out}`);
  }

  if (violations.length > 0) {
    console.error(`[fe-bundle-budget] FAIL：${violations.length} 项违例`);
    for (const item of violations) console.error(`  - ${item}`);
    return 1;
  }
  console.log('[fe-bundle-budget] PASS：入口 / 看板 / 画布 / CSS 预算与 FA-13 入口隔离全部通过');
  return 0;
}

try {
  process.exitCode = main();
} catch (err) {
  console.error('[fe-bundle-budget] 内部错误：', err);
  process.exitCode = 2;
}
