#!/usr/bin/env node
// 手机伴侣 PWA 包体预算与构建隔离门禁（docs/V1.2/m2/w1-task-cards.md §4.6）。
//
// 构建后执行：npm --prefix companion run build && node scripts/companion-bundle-budget.mjs
//
// 数据源（companion/vite.config.ts 在 build 时产出到 target/companion-dist/）：
//   - .vite/manifest.json        build.manifest = true：入口 / 动态入口 / 静态 imports / css
//   - .vite/chunk-modules.json   emitChunkModuleMap 插件：每个 chunk 打包进去的模块 ID（相对 companion/ 根）
//
// 口径（与 scripts/fe-bundle-budget.mjs 一致）：逐文件 gzip -9（zlib.gzipSync level 9）后求和。
//   - 入口 JS = 入口 chunk + 其静态导入闭包；JS 总量 = 全部 JS chunk（sw.js 另计）；
//   - 懒块 = 每个动态入口 chunk（逐块判定）；CSS = 产物中全部 .css 合计；sw.js 单独判定。
//
// 预算档自动判定：companion/package.json 的 dependencies ∪ devDependencies ∪ peerDependencies ∪ optionalDependencies
//   包名精确匹配（不做前缀或子串匹配）：A 档标记 {preact, @preact/signals}；B 档标记 {react, react-dom, zustand}。
//   只命中 A → 档 A；只命中 B → 档 B；两集同时命中 → 双框架并存 exit 1；皆未命中 → exit 2。
//
// 阈值：档 A 入口 JS ≤ 80,000 B、JS 总量 ≤ 200,000 B；档 B 入口 JS ≤ 140,000 B（目标 120,000 B，超目标只告警）、
//   JS 总量 ≤ 260,000 B；两档共同：单个懒块 ≤ 30,000 B、CSS 合计 ≤ 16,000 B、sw.js ≤ 8,000 B。
//
// 越界与隔离：任一 chunk 的模块 ID 以 `..` 开头即失败；仓库存在 companion/dist/ 即失败；
//   产物目录缺 index.html、sw.js 或 build-info.json（或缺 .vite 清单）→ exit 2。
//
// 用法：node scripts/companion-bundle-budget.mjs [--root <仓库根>] [--dist <产物目录>] [--json] [--quiet] [--help]
//   --root 缺省为本脚本所在仓库根；--dist 缺省为 <root>/target/companion-dist；--json 把结果以 JSON 写到 stdout。
// 退出码：0 = 全部通过（可含告警）；1 = 超预算 / 越界 / 隔离违例 / 双框架并存；2 = 用法错误、依赖档位无法判定或产物缺失。

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const TAG = '[companion-bundle-budget]';
const USAGE = '用法：node scripts/companion-bundle-budget.mjs [--root <仓库根>] [--dist <产物目录>] [--json] [--quiet] [--help]';

export const TIER_MARKERS = Object.freeze({
  A: Object.freeze(['preact', '@preact/signals']),
  B: Object.freeze(['react', 'react-dom', 'zustand']),
});

export const BUDGETS = Object.freeze({
  A: Object.freeze({ entryJs: 80_000, entryJsTarget: null, totalJs: 200_000 }),
  B: Object.freeze({ entryJs: 140_000, entryJsTarget: 120_000, totalJs: 260_000 }),
  common: Object.freeze({ lazyChunk: 30_000, css: 16_000, sw: 8_000 }),
});

const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
const REQUIRED_ARTIFACTS = ['index.html', 'sw.js', 'build-info.json'];

class UsageError extends Error {}

function parseArgs(argv) {
  const opts = { root: null, dist: null, json: false, quiet: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root' || arg === '--dist') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new UsageError(`${arg} 需要一个目录参数`);
      opts[arg.slice(2)] = value;
      i += 1;
    } else if (arg === '--json') {
      opts.json = true;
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

const slash = (value) => String(value).split('\\').join('/');
const isJs = (file) => /\.(?:m?js|cjs)$/i.test(file);
const isCss = (file) => /\.css$/i.test(file);
const formatBytes = (value) => `${value.toLocaleString('en-US')} B`;

function readJson(file, label) {
  if (!existsSync(file)) throw new UsageError(`未找到 ${label}：${slash(file)}`);
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new UsageError(`${label} 不是合法 JSON：${err instanceof Error ? err.message : String(err)}`);
  }
}

/** 依赖包名并集（精确包名，不做前缀 / 子串匹配）。 */
export function dependencyNames(pkg) {
  const names = new Set();
  for (const field of DEPENDENCY_FIELDS) {
    const deps = pkg?.[field];
    if (deps && typeof deps === 'object' && !Array.isArray(deps)) for (const name of Object.keys(deps)) names.add(name);
  }
  return names;
}

/** 档位判定：{tier: 'A' | 'B' | 'conflict' | 'none', hits: {A: [...], B: [...]}}。 */
export function detectTier(pkg) {
  const names = dependencyNames(pkg);
  const hits = {
    A: TIER_MARKERS.A.filter((name) => names.has(name)),
    B: TIER_MARKERS.B.filter((name) => names.has(name)),
  };
  if (hits.A.length > 0 && hits.B.length > 0) return { tier: 'conflict', hits };
  if (hits.A.length > 0) return { tier: 'A', hits };
  if (hits.B.length > 0) return { tier: 'B', hits };
  return { tier: 'none', hits };
}

function walkFiles(dir, skip) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!skip.has(entry.name)) out.push(...walkFiles(path, skip));
    } else if (entry.isFile()) {
      out.push(path);
    }
  }
  return out;
}

function evaluate(opts) {
  const root = resolve(opts.root ?? join(dirname(fileURLToPath(import.meta.url)), '..'));
  const companionDir = join(root, 'companion');
  const distDir = opts.dist ? resolve(process.cwd(), opts.dist) : join(root, 'target', 'companion-dist');
  const display = (path) => slash(relative(root, path)) || '.';

  const pkg = readJson(join(companionDir, 'package.json'), 'companion/package.json');
  const detected = detectTier(pkg);
  const report = {
    schema: 'kordox.companion-bundle-budget/1',
    root: slash(root),
    dist: display(distDir),
    gzipLevel: 9,
    tier: detected.tier,
    markers: detected.hits,
    budgets: null,
    checks: [],
    lazyChunks: [],
    outOfRootModules: [],
    violations: [],
    warnings: [],
    pass: false,
  };
  if (detected.tier === 'none') {
    throw new UsageError(
      `companion/package.json 未命中任何框架标记（A：${TIER_MARKERS.A.join(', ')}；B：${TIER_MARKERS.B.join(', ')}），无法判定预算档`,
    );
  }
  if (detected.tier === 'conflict') {
    report.violations.push(
      `双框架并存：同时命中 A 档标记（${detected.hits.A.join(', ')}）与 B 档标记（${detected.hits.B.join(', ')}）`,
    );
    return report;
  }
  const tierBudget = BUDGETS[detected.tier];
  report.budgets = { ...tierBudget, ...BUDGETS.common };

  const strayDist = join(companionDir, 'dist');
  if (existsSync(strayDist)) {
    report.violations.push(`构建隔离：仓库中存在 ${display(strayDist)}/（产物只允许出现在 target/companion-dist/）`);
  }

  if (!existsSync(distDir) || !statSync(distDir).isDirectory()) {
    throw new UsageError(`未找到构建产物目录：${display(distDir)}（请先执行 npm --prefix companion run build）`);
  }
  const missing = REQUIRED_ARTIFACTS.filter((name) => !existsSync(join(distDir, name)));
  if (missing.length > 0) throw new UsageError(`构建产物缺少：${missing.join('、')}`);
  const manifest = readJson(join(distDir, '.vite', 'manifest.json'), 'Vite manifest');
  const moduleMap = readJson(join(distDir, '.vite', 'chunk-modules.json'), 'chunk 模块清单（emitChunkModuleMap）');
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new UsageError('manifest 形状不符（应为 key → chunk 描述的对象）');
  }
  const chunks = Array.isArray(moduleMap?.chunks) ? moduleMap.chunks : null;
  if (chunks === null) throw new UsageError('chunk-modules.json 缺少 chunks 数组');

  const sizes = new Map();
  const measure = (file) => {
    const key = slash(file);
    let hit = sizes.get(key);
    if (!hit) {
      const full = join(distDir, key);
      if (!existsSync(full)) throw new UsageError(`manifest / chunk 清单引用了不存在的产物文件：${key}`);
      const buf = readFileSync(full);
      hit = { raw: buf.length, gzip: gzipSync(buf, { level: 9 }).length };
      sizes.set(key, hit);
    }
    return hit;
  };
  const sum = (files) =>
    files.reduce(
      (acc, file) => {
        const size = measure(file);
        return { raw: acc.raw + size.raw, gzip: acc.gzip + size.gzip };
      },
      { raw: 0, gzip: 0 },
    );

  /* ── 入口 JS：manifest 静态闭包 ∪ chunk 清单 imports 闭包 ── */
  const entryKeys = Object.keys(manifest).filter((key) => manifest[key]?.isEntry === true);
  if (entryKeys.length === 0) throw new UsageError('manifest 中没有 isEntry 的 chunk');
  const closureKeys = new Set();
  const keyStack = [...entryKeys];
  while (keyStack.length > 0) {
    const key = keyStack.pop();
    if (closureKeys.has(key) || !manifest[key]) continue;
    closureKeys.add(key);
    for (const next of manifest[key].imports ?? []) keyStack.push(next);
  }
  const entryFiles = new Set();
  for (const key of closureKeys) {
    const file = manifest[key]?.file;
    if (file && isJs(file)) entryFiles.add(slash(file));
  }
  const chunkByFile = new Map(chunks.map((chunk) => [slash(chunk.fileName), chunk]));
  const fileStack = [...entryFiles, ...chunks.filter((chunk) => chunk.isEntry).map((chunk) => slash(chunk.fileName))];
  const visited = new Set();
  while (fileStack.length > 0) {
    const file = fileStack.pop();
    if (visited.has(file) || !isJs(file)) continue;
    visited.add(file);
    entryFiles.add(file);
    for (const next of chunkByFile.get(file)?.imports ?? []) fileStack.push(slash(next));
  }
  const entryJsFiles = [...entryFiles].sort();

  /* ── JS 总量：manifest 与 chunk 清单中的全部 JS chunk（sw.js 由独立构建产出，另计） ── */
  const allJs = new Set();
  for (const entry of Object.values(manifest)) if (entry?.file && isJs(entry.file)) allJs.add(slash(entry.file));
  for (const chunk of chunks) if (isJs(slash(chunk.fileName))) allJs.add(slash(chunk.fileName));
  allJs.delete('sw.js');
  const totalJsFiles = [...allJs].sort();

  /* ── 懒块：每个动态入口 chunk ── */
  const lazyFiles = new Set();
  for (const entry of Object.values(manifest)) {
    if (entry?.isDynamicEntry === true && entry.file && isJs(entry.file)) lazyFiles.add(slash(entry.file));
  }
  for (const chunk of chunks) if (chunk.isDynamicEntry === true) lazyFiles.add(slash(chunk.fileName));
  for (const file of [...lazyFiles].sort()) {
    const size = measure(file);
    const pass = size.gzip <= BUDGETS.common.lazyChunk;
    report.lazyChunks.push({ file, ...size, budget: BUDGETS.common.lazyChunk, pass });
    if (!pass) report.violations.push(`懒块 ${file} gzip ${formatBytes(size.gzip)} 超出预算 ${formatBytes(BUDGETS.common.lazyChunk)}`);
  }

  /* ── CSS：产物中全部 .css ── */
  const cssFiles = walkFiles(distDir, new Set(['.vite']))
    .map((path) => slash(relative(distDir, path)))
    .filter(isCss)
    .sort();

  const entryJs = sum(entryJsFiles);
  const totalJs = sum(totalJsFiles);
  const css = sum(cssFiles);
  const sw = sum(['sw.js']);
  report.checks = [
    {
      id: 'entry-js',
      label: '入口 JS（入口 + 静态导入闭包）',
      ...entryJs,
      budget: tierBudget.entryJs,
      target: tierBudget.entryJsTarget,
      files: entryJsFiles,
    },
    { id: 'total-js', label: 'JS 总量（不含 sw.js）', ...totalJs, budget: tierBudget.totalJs, target: null, files: totalJsFiles },
    { id: 'css', label: 'CSS 合计', ...css, budget: BUDGETS.common.css, target: null, files: cssFiles },
    { id: 'sw', label: 'sw.js', ...sw, budget: BUDGETS.common.sw, target: null, files: ['sw.js'] },
  ].map((check) => {
    const pass = check.gzip <= check.budget;
    const warn = pass && check.target !== null && check.gzip > check.target;
    if (!pass) report.violations.push(`${check.label} gzip ${formatBytes(check.gzip)} 超出预算 ${formatBytes(check.budget)}`);
    if (warn) report.warnings.push(`${check.label} gzip ${formatBytes(check.gzip)} 超出目标 ${formatBytes(check.target)}（未超预算，仅告警）`);
    return { ...check, pass, warn };
  });
  if (entryJsFiles.length === 0) report.violations.push('入口闭包中没有任何 JS 文件');

  /* ── 越界：模块 ID（相对 companion/ 根）以 .. 开头 ── */
  for (const chunk of chunks) {
    for (const id of chunk.modules ?? []) {
      const normalized = slash(id);
      if (normalized.startsWith('..')) report.outOfRootModules.push({ chunk: slash(chunk.fileName), id: normalized });
    }
  }
  for (const item of report.outOfRootModules) {
    report.violations.push(`模块越界：${item.chunk} 打包了 companion/ 之外的 ${item.id}`);
  }

  report.pass = report.violations.length === 0;
  return report;
}

function printTable(report) {
  console.log(`${TAG} 预算档 ${report.tier}（A 标记：${report.markers.A.join(', ') || '—'}；B 标记：${report.markers.B.join(', ') || '—'}）`);
  console.log(`${TAG} dist = ${report.dist}（gzip -9）`);
  for (const check of report.checks) {
    const status = check.pass ? (check.warn ? 'WARN' : 'PASS') : 'FAIL';
    const target = check.target === null ? '' : `，目标 ${formatBytes(check.target)}`;
    console.log(
      `  ${status}  ${check.label}: gzip ${formatBytes(check.gzip)} / 预算 ${formatBytes(check.budget)}${target}` +
        `（原始 ${formatBytes(check.raw)}，${check.files.length} 个文件）`,
    );
  }
  for (const lazy of report.lazyChunks) {
    console.log(`  ${lazy.pass ? 'PASS' : 'FAIL'}  懒块 ${lazy.file}: gzip ${formatBytes(lazy.gzip)} / 预算 ${formatBytes(lazy.budget)}`);
  }
  if (report.checks.length > 0) {
    console.log(`  ${report.lazyChunks.length === 0 ? 'INFO' : 'PASS'}  懒块数量：${report.lazyChunks.length}`);
    console.log(
      `  ${report.outOfRootModules.length === 0 ? 'PASS' : 'FAIL'}  模块越界：${report.outOfRootModules.length} 个以 .. 开头的模块 ID`,
    );
  }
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

  let report;
  try {
    report = evaluate(opts);
  } catch (err) {
    if (err instanceof UsageError) {
      if (opts.json) console.log(JSON.stringify({ schema: 'kordox.companion-bundle-budget/1', error: err.message, pass: false }, null, 2));
      console.error(`${TAG} ${err.message}`);
      return 2;
    }
    throw err;
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (!opts.quiet || !report.pass) {
    printTable(report);
  }
  for (const warning of report.warnings) console.error(`${TAG} WARN：${warning}`);
  if (!report.pass) {
    console.error(`${TAG} FAIL：${report.violations.length} 项违例`);
    for (const item of report.violations) console.error(`  - ${item}`);
    return 1;
  }
  if (!opts.json) console.log(`${TAG} PASS：档 ${report.tier} 入口 / 总量 / 懒块 / CSS / sw.js 预算与构建隔离全部通过`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (err) {
    console.error(`${TAG} 内部错误：`, err);
    process.exitCode = 2;
  }
}
