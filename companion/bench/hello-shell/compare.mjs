#!/usr/bin/env node
// hello-shell 双档对比（docs/V1.2/m2/w1-task-cards.md §4.5 ②–④）。
//
// 默认：以同一 Vite 主版本与相同构建选项（es2022、默认压缩）构建 run.mjs 生成的两个变体，产物输出到
//   target/companion-bench-dist/{a-preact, b-react19}；逐文件 gzip -9（与 fe-bundle-budget.mjs 同口径的
//   zlib.gzipSync level 9）统计入口 JS（入口 + 静态导入闭包）、JS 总量与 CSS，写入同目录 results.json 的
//   size 段。cold_start 段：已由 qa-a 回填为 measured 时原样保留，否则写入 {"status": "pending_qa_a"} 占位——
//   本脚本从不生成、估算或改动任何真机毫秒数。方法与真机步骤见同目录 README.md。
// --check：只校验同目录 results.json 的结构与样本（不构建）。占位残留、样本数不足（每设备类别 × 每档 × 每指标 < 5）
//   或缺 operator 一律 exit 1。
//
// 用法：node companion/bench/hello-shell/compare.mjs [--check] [--skip-build] [--json] [--help]
// 退出码：0 = 成功；1 = 构建失败或 --check 不通过；2 = 用法错误、变体未生成或产物缺失。

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import { BENCH_DIR, display, REPO_ROOT, VARIANTS, variantDir, variantDist } from './run.mjs';

const TAG = '[hello-shell:compare]';
const USAGE = '用法：node companion/bench/hello-shell/compare.mjs [--check] [--skip-build] [--json] [--help]';

/** 结果文件名与 docs/V1.2/m2/w1-task-cards.md §4.5 / §4.8 一致：companion/bench/hello-shell/results.json。 */
export const RESULTS_FILE = join(BENCH_DIR, 'results.json');
export const SCHEMA = 'kordox.companion-hello-shell/1';
export const PENDING = 'pending_qa_a';
export const OPERATOR = 'qa-a';
export const MIN_SAMPLES = 5;
/** 真机冷启动必填指标：设备类别 → 每档必须各有 ≥ 5 个样本的指标名。 */
export const REQUIRED_METRICS = Object.freeze({
  android_mid_chrome: Object.freeze(['evaluate_compile_ms', 'fcp_ms']),
  ios_home_screen_pwa: Object.freeze(['marker_delta_ms']),
});

const slash = (value) => String(value).split('\\').join('/');
const isJs = (file) => /\.(?:m?js|cjs)$/i.test(file);
const isCss = (file) => /\.css$/i.test(file);
const formatBytes = (value) => `${value.toLocaleString('en-US')} B`;

class UsageError extends Error {}

function parseArgs(argv) {
  const opts = { check: false, skipBuild: false, json: false, help: false };
  for (const arg of argv) {
    if (arg === '--check') opts.check = true;
    else if (arg === '--skip-build') opts.skipBuild = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new UsageError(`未知参数：${arg}`);
  }
  return opts;
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== '.vite') out.push(...walk(path));
    } else if (entry.isFile()) {
      out.push(path);
    }
  }
  return out;
}

function installedVersion(dir, name) {
  const file = join(dir, 'node_modules', ...name.split('/'), 'package.json');
  return existsSync(file) ? readJson(file).version : null;
}

function git(args) {
  const result = spawnSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

function build(id) {
  const dir = variantDir(id);
  const viteBin = join(dir, 'node_modules', 'vite', 'bin', 'vite.js');
  if (!existsSync(join(dir, 'package.json')) || !existsSync(viteBin)) {
    throw new UsageError(`变体 ${id} 尚未生成或未安装依赖（${display(dir)}）；请先运行 node companion/bench/hello-shell/run.mjs`);
  }
  const result = spawnSync(process.execPath, [viteBin, 'build', '--config', 'vite.config.mjs'], { cwd: dir, stdio: 'inherit' });
  return result.status === 0;
}

/** 统计一个变体的产物：入口 JS = manifest 中 isEntry 的 chunk + 其静态 imports 闭包；JS 总量 = 全部 .js；CSS = 全部 .css。 */
export function measure(distDir) {
  const manifestFile = join(distDir, '.vite', 'manifest.json');
  if (!existsSync(manifestFile)) throw new UsageError(`缺少 Vite manifest：${display(manifestFile)}`);
  const manifest = readJson(manifestFile);
  const sizeOf = new Map();
  const size = (file) => {
    if (!sizeOf.has(file)) {
      const buf = readFileSync(join(distDir, file));
      sizeOf.set(file, { raw_bytes: buf.length, gzip_bytes: gzipSync(buf, { level: 9 }).length });
    }
    return sizeOf.get(file);
  };
  const total = (files) => {
    const sorted = [...files].sort();
    return sorted.reduce(
      (acc, file) => {
        const item = size(file);
        return { raw_bytes: acc.raw_bytes + item.raw_bytes, gzip_bytes: acc.gzip_bytes + item.gzip_bytes, files: acc.files };
      },
      { raw_bytes: 0, gzip_bytes: 0, files: sorted },
    );
  };

  const closure = new Set();
  const stack = Object.keys(manifest).filter((key) => manifest[key]?.isEntry === true);
  if (stack.length === 0) throw new UsageError(`manifest 中没有入口 chunk：${display(manifestFile)}`);
  while (stack.length > 0) {
    const key = stack.pop();
    if (closure.has(key) || !manifest[key]) continue;
    closure.add(key);
    for (const next of manifest[key].imports ?? []) stack.push(next);
  }
  const entryFiles = [...closure].map((key) => slash(manifest[key].file)).filter(isJs);
  const files = walk(distDir).map((path) => slash(path.slice(distDir.length + 1)));
  return {
    entry_js: total(entryFiles),
    total_js: total(files.filter(isJs)),
    css: total(files.filter(isCss)),
  };
}

function ratio(a, b) {
  return a > 0 ? Math.round((b / a) * 100) / 100 : null;
}

/** 生成 size 段（读取已构建的产物；不触碰 cold_start）。 */
export function sizeSection() {
  const section = {};
  for (const [id, variant] of Object.entries(VARIANTS)) {
    const dir = variantDir(id);
    const versions = {};
    for (const name of [...variant.frameworkPackages, '@noble/hashes', 'vite']) versions[name] = installedVersion(dir, name);
    section[id] = { tier: variant.tier, label: variant.label, versions, dist: display(variantDist(id)), ...measure(variantDist(id)) };
  }
  const a = section['a-preact'];
  const b = section['b-react19'];
  section.delta_b_minus_a = {
    entry_js_gzip_bytes: b.entry_js.gzip_bytes - a.entry_js.gzip_bytes,
    total_js_gzip_bytes: b.total_js.gzip_bytes - a.total_js.gzip_bytes,
    css_gzip_bytes: b.css.gzip_bytes - a.css.gzip_bytes,
    entry_js_gzip_ratio: ratio(a.entry_js.gzip_bytes, b.entry_js.gzip_bytes),
  };
  return section;
}

function isSampleList(value) {
  return Array.isArray(value) && value.every((item) => typeof item === 'number' && Number.isFinite(item) && item > 0);
}

/** 结构与样本校验；返回错误列表（空 = 通过）。 */
export function checkResults(results) {
  const errors = [];
  if (results === null || typeof results !== 'object') return ['结果文件不是 JSON 对象'];
  if (results.schema !== SCHEMA) errors.push(`schema 应为 ${SCHEMA}`);
  for (const id of Object.keys(VARIANTS)) {
    const item = results.size?.[id];
    for (const part of ['entry_js', 'total_js', 'css']) {
      const bytes = item?.[part]?.gzip_bytes;
      if (!Number.isSafeInteger(bytes) || bytes <= 0) errors.push(`size.${id}.${part}.gzip_bytes 缺失或不是正整数`);
    }
  }
  if (JSON.stringify(results).includes(PENDING)) errors.push(`仍有 ${PENDING} 占位残留（真机冷启动数据未回填）`);
  const cold = results.cold_start;
  if (!cold || cold.status !== 'measured') errors.push('cold_start.status 必须为 measured');
  if (cold?.operator !== OPERATOR) errors.push(`cold_start.operator 必须为 ${OPERATOR}`);
  for (const [device, metrics] of Object.entries(REQUIRED_METRICS)) {
    const entry = cold?.devices?.[device];
    if (!entry) {
      errors.push(`cold_start.devices.${device} 缺失`);
      continue;
    }
    for (const field of ['os', 'browser']) {
      if (typeof entry[field] !== 'string' || entry[field].trim() === '') errors.push(`cold_start.devices.${device}.${field} 缺失`);
    }
    for (const id of Object.keys(VARIANTS)) {
      for (const metric of metrics) {
        const samples = entry.samples?.[id]?.[metric];
        if (!isSampleList(samples) || samples.length < MIN_SAMPLES) {
          errors.push(`cold_start.devices.${device}.samples.${id}.${metric} 需要至少 ${MIN_SAMPLES} 个正数样本`);
        }
      }
    }
  }
  return errors;
}

function printTable(size) {
  const rows = Object.keys(VARIANTS).map((id) => [id, size[id]]);
  console.log(`${TAG} gzip -9 体积（逐文件压缩后求和）`);
  for (const [id, item] of rows) {
    console.log(
      `  ${id.padEnd(10)} 入口 JS ${formatBytes(item.entry_js.gzip_bytes).padStart(10)} · JS 总量 ${formatBytes(item.total_js.gzip_bytes).padStart(10)} · CSS ${formatBytes(item.css.gzip_bytes).padStart(8)}  （${item.label}）`,
    );
  }
  const delta = size.delta_b_minus_a;
  console.log(
    `  B − A      入口 JS ${formatBytes(delta.entry_js_gzip_bytes)}（B / A = ${delta.entry_js_gzip_ratio}）· JS 总量 ${formatBytes(delta.total_js_gzip_bytes)}`,
  );
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`${TAG} ${err.message}`);
    console.error(USAGE);
    return 2;
  }
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }

  if (opts.check) {
    if (!existsSync(RESULTS_FILE)) {
      console.error(`${TAG} 未找到 ${display(RESULTS_FILE)}`);
      return 2;
    }
    const errors = checkResults(readJson(RESULTS_FILE));
    if (errors.length > 0) {
      console.error(`${TAG} --check FAIL：${errors.length} 项`);
      for (const item of errors) console.error(`  - ${item}`);
      return 1;
    }
    console.log(`${TAG} --check PASS：体积与真机冷启动样本结构完整（operator = ${OPERATOR}）`);
    return 0;
  }

  try {
    if (!opts.skipBuild) {
      for (const id of Object.keys(VARIANTS)) {
        if (!build(id)) {
          console.error(`${TAG} ${id} 构建失败`);
          return 1;
        }
      }
    }
    const previous = existsSync(RESULTS_FILE) ? readJson(RESULTS_FILE) : null;
    const coldStart = previous?.cold_start?.status === 'measured' ? previous.cold_start : { status: PENDING };
    const status = git(['status', '--porcelain']);
    const results = {
      schema: SCHEMA,
      purpose: 'M2-UD-04 = A 的留档与可逆性佐证（不重开议题）；体积为执行器本地实测，真机冷启动只由 qa-a 实测回填',
      measured_at: new Date().toISOString(),
      build: {
        base_commit: git(['rev-parse', 'HEAD']),
        worktree_dirty: status === null ? null : status.length > 0,
        node: process.version,
        platform: `${process.platform}-${process.arch}`,
        target: 'es2022',
        minify: 'vite default (esbuild)',
        gzip_level: 9,
      },
      size: sizeSection(),
      cold_start: coldStart,
    };
    writeFileSync(RESULTS_FILE, `${JSON.stringify(results, null, 2)}\n`);
    if (opts.json) console.log(JSON.stringify(results, null, 2));
    else printTable(results.size);
    console.log(`${TAG} 已写入 ${display(RESULTS_FILE)}（cold_start.status = ${results.cold_start.status}）`);
    return 0;
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`${TAG} ${err.message}`);
      return 2;
    }
    throw err;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
