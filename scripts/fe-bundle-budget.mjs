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
// --attribution（M1-F01）：额外打印入口 JS / CSS 的模块体积归因（前 N 大，缺省 20，可用 --top <n> 调整；
//   单独给出 --top <n> 即隐式开启 --attribution）。
//   chunk-modules.json 只记录每个 chunk 打包了哪些模块（不含模块级字节数），因此归因是估算值：
//   逐个模块读取源文件 → esbuild 独立压缩（不可用时回落为源码口径）→ gzip -9 得到权重 → 按权重把该 chunk 的实测
//   gzip 字节分摊给各模块；入口 CSS 同理，按入口闭包内 .css 模块的压缩后 gzip 权重分摊入口 CSS 实测总量。
//   归因不参与既有四项预算（entryJs / entryCss / workBoard / topologyCanvas）的判定，其阈值与口径保持不变；
//   M2-F01 起归因另承担一条新增判定：入口 JS 中模块 ID（仓库根相对）匹配 ^src/modules/companion/ 的估算 gzip 之和
//   即「M2 归因增量」，须 ≤ 2,500 B，超限计入违例（exit 1）。
//
// M2-F01（Companion 桌面 UI）：
//   - 懒块上限：CompanionCapsule 系 ≤ 3,000 B、CompanionTab 系 ≤ 18,000 B（动态入口 + 其独有静态依赖，JS + CSS，
//     含 companion.css 等懒块样式表）；
//   - 入口禁入：入口闭包全部模块（含 .css）按仓库根相对路径匹配 FORBIDDEN_COMPANION_IN_ENTRY 即违例
//     （src/modules/companion/ 下只放过 index.ts 与 register.ts；仓库根 companion/ 一律禁入）；
//   - --baseline <json> --max-delta <bytes>：「M2 总量差」= 当前 entry-js.gzip − 基线 checks[] 中 id 为 entry-js 的
//     gzip，须 ≤ max-delta。二者必须成对出现，并隐式开启 --attribution（同 --top 体例），使归因增量与总量差在同一次
//     运行内同时判定；基线只读取 entry-js 的 gzip（忽略 dist / generatedAt）；基线缺失 / 非法 JSON / checks 非数组 /
//     entry-js 缺失或重复 / gzip 不是非负安全整数一律按用法错误 exit 2；两条增量的实测值写入 --json 的 increments。
//
// 用法：node scripts/fe-bundle-budget.mjs [--dist <dir>] [--json <file>] [--quiet] [--attribution] [--top <n>]
//         [--baseline <json> --max-delta <0-99999>]
// 退出码：0 = 全部通过；1 = 超出预算 / FA-13 或 Companion 入口禁入违例 / 插画被内联 / M2 增量超限；
//         2 = 用法错误 / 产物或清单缺失 / 基线文件不合法。

import { Buffer } from 'node:buffer';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const BUDGETS = Object.freeze({
  entryJs: 220_000,
  entryCss: 30_000,
  workBoard: 60_000,
  topologyCanvas: 40_000,
  companionCapsule: 3_000,
  companionTab: 18_000,
});

const WORKBOARD_SRC = 'src/components/board/WorkBoard.tsx';
const CANVAS_SRC = 'src/components/canvas/TopologyCanvas.tsx';
const COMPANION_CAPSULE_SRC = 'src/modules/companion/CompanionCapsule.tsx';
const COMPANION_TAB_SRC = 'src/modules/companion/CompanionTab.tsx';
/** 入口 chunk 及其静态依赖中禁止出现的模块（FA-13）。 */
const FORBIDDEN_IN_ENTRY = /(?:^|\/)src\/components\/(?:board|canvas)\//;
/**
 * M2-F01：入口闭包（含 .css 模块）中禁止出现的 Companion 模块，按仓库根相对路径判定；不得并入上一条
 * （形如 (?:^|\/)companion\/ 的写法会误伤 src/modules/companion/ 的两个装配文件）。
 */
export const FORBIDDEN_COMPANION_IN_ENTRY = /^(?:companion\/|src\/modules\/companion\/(?!(?:index|register)\.ts$))/;
/** M2 归因增量：入口 JS 中模块 ID（仓库根相对）匹配本规则的估算 gzip 之和，上限见 COMPANION_ATTRIBUTION_LIMIT。 */
export const COMPANION_ATTRIBUTION_RE = /^src\/modules\/companion\//;
export const COMPANION_ATTRIBUTION_LIMIT = 2_500;
/** --max-delta 的合法取值：0–99999 的整数。 */
const MAX_DELTA_RE = /^(?:0|[1-9]\d{0,4})$/;

const ILLUSTRATION_SCENES = [
  'chat-empty',
  'onboarding-strip',
  'board-empty',
  'board-no-waiting',
  'canvas-idle',
  'remote-offline',
];
const ILLUSTRATION_SOURCES = ILLUSTRATION_SCENES.flatMap((scene) => [
  `src/assets/illustrations/${scene}-dark.svg`,
  `src/assets/illustrations/${scene}-light.svg`,
]);

export class UsageError extends Error {}

const USAGE =
  '用法：node scripts/fe-bundle-budget.mjs [--dist <dir>] [--json <file>] [--quiet] [--attribution] [--top <n>]' +
  ' [--baseline <json> --max-delta <0-99999>]（--top 与 --max-delta 隐式开启 --attribution；--baseline 与 --max-delta 必须成对）';
const DEFAULT_ATTRIBUTION_TOP = 20;

export function parseArgs(argv) {
  const opts = {
    dist: 'dist',
    json: null,
    quiet: false,
    help: false,
    attribution: false,
    top: DEFAULT_ATTRIBUTION_TOP,
    baseline: null,
    maxDelta: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dist' || arg === '--json' || arg === '--baseline') {
      const value = argv[i + 1];
      if (!value) throw new UsageError(`${arg} 需要一个参数`);
      opts[arg.slice(2)] = value;
      i += 1;
    } else if (arg === '--max-delta') {
      const value = argv[i + 1];
      if (value === undefined || !MAX_DELTA_RE.test(value)) throw new UsageError('--max-delta 需要一个 0–99999 的整数');
      opts.maxDelta = Number(value);
      // M2-F01：总量差与归因增量必须在同一次运行内同时判定（同 --top 隐式开启归因的体例）
      opts.attribution = true;
      i += 1;
    } else if (arg === '--top') {
      const value = argv[i + 1];
      if (!value || !/^[1-9]\d{0,3}$/.test(value)) throw new UsageError('--top 需要一个 1–9999 的整数');
      opts.top = Number(value);
      // M1-F02（F01 R1 m4）：单独给出 --top 也隐式开启归因，避免参数被静默忽略
      opts.attribution = true;
      i += 1;
    } else if (arg === '--attribution') {
      opts.attribution = true;
    } else if (arg === '--quiet') {
      opts.quiet = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else {
      throw new UsageError(`未知参数：${arg}`);
    }
  }
  if ((opts.baseline === null) !== (opts.maxDelta === null)) {
    throw new UsageError('--baseline 与 --max-delta 必须成对出现（两条 M2 增量预算同时判定）');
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

/* ── M2-F01：基线校验、Companion 入口禁入与两条增量预算（纯函数，供 scripts/fe-bundle-budget.test.mjs 直接断言） ── */

/**
 * 校验基线报告并取出 entry-js 的 gzip（只读这一项，忽略 dist / generatedAt 等其余字段）。
 * 任一不合法即抛 UsageError（exit 2）：顶层不是对象、checks 不是数组、id === 'entry-js' 的项缺失或多于 1 项、
 * 该项 gzip 不是非负安全整数（字符串 / null / NaN / 小数 / 负数均拒绝）。
 */
export function validateBaseline(json, label = '基线文件') {
  if (json === null || typeof json !== 'object' || Array.isArray(json)) throw new UsageError(`${label}的顶层必须是对象`);
  if (!Array.isArray(json.checks)) throw new UsageError(`${label}的 checks 不是数组`);
  const hits = json.checks.filter((check) => check !== null && typeof check === 'object' && check.id === 'entry-js');
  if (hits.length !== 1) throw new UsageError(`${label}中 id 为 entry-js 的项必须恰好 1 项（实际 ${hits.length} 项）`);
  const { gzip } = hits[0];
  if (!(Number.isSafeInteger(gzip) && gzip >= 0)) {
    throw new UsageError(`${label}中 entry-js 的 gzip 必须是非负安全整数（实际 ${typeof gzip === 'number' ? String(gzip) : JSON.stringify(gzip)}）`);
  }
  return { entryJsGzip: gzip };
}

/** 读取并校验基线文件：缺失或非法 JSON 同样按 UsageError（exit 2）处理。 */
export function readBaseline(file) {
  return validateBaseline(readJson(file, '基线文件'), '基线文件');
}

/** 模块 ID 规范为仓库根相对路径（正斜杠、去掉查询串与前导 ./；rootDir 下的绝对路径转为相对路径）。 */
export function toRepoRelative(id, rootDir = process.cwd()) {
  let value = slash(id).replace(/^\0+/, '').split('?')[0];
  const root = slash(rootDir).replace(/\/+$/, '');
  if (root && value.toLowerCase().startsWith(`${root.toLowerCase()}/`)) value = value.slice(root.length + 1);
  return value.replace(/^(?:\.\/)+/, '');
}

/** Companion 入口禁入判定（模块 ID 先规范为仓库根相对路径再匹配）。 */
export function isForbiddenCompanionModule(id, rootDir = process.cwd()) {
  return FORBIDDEN_COMPANION_IN_ENTRY.test(toRepoRelative(id, rootDir));
}

/**
 * 两条 M2 增量预算的纯判定（同时判定，各自独立计入违例）：
 * - 归因增量：attributionRows（入口 JS 归因行 { id, estimatedGzip }）中匹配 ^src/modules/companion/ 的估算之和 ≤ 2,500 B；
 *   attributionRows 为 null（未开启归因）时不判定；
 * - 总量差：entryJsGzip − baselineEntryJsGzip ≤ maxDelta；二者任一为 null 时不判定。
 */
export function evaluateIncrements({ attributionRows = null, entryJsGzip, baselineEntryJsGzip = null, maxDelta = null, rootDir }) {
  let attribution = null;
  if (attributionRows !== null) {
    const rows = attributionRows.filter((row) => COMPANION_ATTRIBUTION_RE.test(toRepoRelative(row.id, rootDir)));
    const measured = rows.reduce((sum, row) => sum + row.estimatedGzip, 0);
    attribution = {
      pattern: COMPANION_ATTRIBUTION_RE.source,
      measured,
      limit: COMPANION_ATTRIBUTION_LIMIT,
      pass: measured <= COMPANION_ATTRIBUTION_LIMIT,
      modules: rows.map((row) => ({ id: row.id, estimatedGzip: row.estimatedGzip })),
    };
  }
  let totalDelta = null;
  if (baselineEntryJsGzip !== null && maxDelta !== null) {
    const delta = entryJsGzip - baselineEntryJsGzip;
    totalDelta = { baselineGzip: baselineEntryJsGzip, currentGzip: entryJsGzip, delta, maxDelta, pass: delta <= maxDelta };
  }
  const violations = [];
  if (attribution && !attribution.pass) {
    violations.push(
      `M2 归因增量：入口 JS 中 src/modules/companion/ 模块估算 gzip ${formatBytes(attribution.measured)} 超出 ${formatBytes(attribution.limit)}`,
    );
  }
  if (totalDelta && !totalDelta.pass) {
    violations.push(
      `M2 总量差：入口 JS gzip ${formatBytes(totalDelta.currentGzip)} − 基线 ${formatBytes(totalDelta.baselineGzip)} = ` +
        `${formatBytes(totalDelta.delta)}，超出 --max-delta ${formatBytes(totalDelta.maxDelta)}`,
    );
  }
  return { attribution, totalDelta, violations };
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

/* ── --attribution：模块体积归因（估算，不参与预算判定） ── */

const CODE_LOADERS = Object.freeze({
  '.ts': 'ts',
  '.tsx': 'tsx',
  '.js': 'js',
  '.jsx': 'jsx',
  '.mjs': 'js',
  '.cjs': 'js',
  '.json': 'json',
  '.css': 'css',
});

/** esbuild 随 Vite 安装；不可用时返回 null，归因回落为源码口径。 */
function loadEsbuild() {
  try {
    return createRequire(import.meta.url)('esbuild');
  } catch {
    return null;
  }
}

/**
 * 模块权重：源文件经 esbuild 独立压缩后的 gzip -9 字节数；读不到源文件（虚拟模块等）返回 null。
 * 非代码资产（.svg / 字体等）在 JS 里只剩一个资产 URL 字符串，按该字符串计权（文件本体独立产出，不在 JS 内）。
 */
function moduleWeight(id, rootDir, esbuild) {
  const path = id.split('?')[0];
  const full = resolve(rootDir, path);
  if (!existsSync(full) || !statSync(full).isFile()) return null;
  const ext = extname(path).toLowerCase();
  const loader = CODE_LOADERS[ext];
  if (!loader) {
    const stub = Buffer.from(`export default "/assets/${path.slice(path.lastIndexOf('/') + 1)}"`, 'utf8');
    return { raw: stub.length, gzip: gzipSync(stub, { level: 9 }).length, method: 'asset-url' };
  }
  const source = readFileSync(full, 'utf8');
  let code = source;
  let method = 'source';
  if (esbuild && loader) {
    try {
      const options = loader === 'css' ? { loader, minify: true } : { loader, minify: true, jsx: 'automatic', target: 'es2022' };
      code = esbuild.transformSync(source, { ...options, legalComments: 'none' }).code;
      method = 'esbuild';
    } catch {
      // 语法不被独立转换接受时回落为源码口径
    }
  }
  const buf = Buffer.from(code, 'utf8');
  return { raw: buf.length, gzip: gzipSync(buf, { level: 9 }).length, method };
}

/** 归因分组：node_modules 按包名，src 按前三级目录（如 src/components/chat）。 */
function sourceGroup(id) {
  const at = id.lastIndexOf('node_modules/');
  if (at !== -1) {
    const rest = id.slice(at + 'node_modules/'.length).split('/');
    return rest[0].startsWith('@') && rest.length > 1 ? `${rest[0]}/${rest[1]}` : rest[0];
  }
  if (id.startsWith('src/')) return id.split('/').slice(0, -1).slice(0, 3).join('/');
  return '（其他）';
}

/**
 * 把实测 gzip 总量按模块权重分摊（各 bucket 独立分摊：JS 以 chunk 文件为 bucket，CSS 以入口 CSS 总量为一个 bucket）。
 * @param {{ id: string, bucket: string }[]} items
 * @param {Map<string, number>} bucketGzip
 */
function attribute(items, bucketGzip, rootDir, esbuild) {
  // Rollup 的 CommonJS 代理模块（`?commonjs-*`）规整后与源文件同名：同一 bucket 内只计一次
  const unique = new Map();
  for (const item of items) unique.set(`${item.bucket}\n${item.id}`, item);
  const rows = [...unique.values()].map((item) => ({ ...item, weight: moduleWeight(item.id, rootDir, esbuild) }));
  const weightSum = new Map();
  for (const row of rows) {
    if (row.weight) weightSum.set(row.bucket, (weightSum.get(row.bucket) ?? 0) + row.weight.gzip);
  }
  return rows
    .map((row) => {
      const sum = weightSum.get(row.bucket) ?? 0;
      const total = bucketGzip.get(row.bucket) ?? 0;
      const estimate = row.weight && sum > 0 ? Math.round((total * row.weight.gzip) / sum) : 0;
      return {
        id: row.id,
        chunk: row.bucket,
        estimatedGzip: estimate,
        minifiedRaw: row.weight?.raw ?? null,
        minifiedGzip: row.weight?.gzip ?? null,
        method: row.weight?.method ?? 'unmeasured',
      };
    })
    .sort((a, b) => b.estimatedGzip - a.estimatedGzip || a.id.localeCompare(b.id));
}

function groupTotals(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = sourceGroup(row.id);
    const hit = groups.get(key) ?? { group: key, estimatedGzip: 0, modules: 0 };
    hit.estimatedGzip += row.estimatedGzip;
    hit.modules += 1;
    groups.set(key, hit);
  }
  return [...groups.values()].sort((a, b) => b.estimatedGzip - a.estimatedGzip || a.group.localeCompare(b.group));
}

function percent(part, whole) {
  return whole > 0 ? `${((part * 100) / whole).toFixed(1)}%` : '—';
}

function printAttribution(label, rows, total, top) {
  const shown = rows.slice(0, top);
  const unmeasured = rows.filter((row) => row.method === 'unmeasured').length;
  const fallback = rows.filter((row) => row.method === 'source').length;
  console.log(
    `  ATTR  ${label}：前 ${shown.length} / 共 ${rows.length} 个模块（实测 gzip ${formatBytes(total)} 按模块独立压缩后 gzip 权重分摊，估算值）` +
      `${unmeasured > 0 ? `；${unmeasured} 个无源文件模块未计量` : ''}${fallback > 0 ? `；${fallback} 个按源码口径计量` : ''}`,
  );
  shown.forEach((row, index) => {
    const rank = String(index + 1).padStart(4);
    const est = formatBytes(row.estimatedGzip).padStart(10);
    const share = percent(row.estimatedGzip, total).padStart(6);
    const raw = row.minifiedRaw === null ? '未计量'.padStart(10) : formatBytes(row.minifiedRaw).padStart(10);
    console.log(`        ${rank}. ${est} ${share}  压缩后 ${raw}  ${row.id}`);
  });
  const groups = groupTotals(rows).slice(0, Math.min(top, 10));
  console.log(`        按来源汇总（前 ${groups.length}）：`);
  for (const group of groups) {
    console.log(
      `          - ${group.group}  ≈ ${formatBytes(group.estimatedGzip)}（${percent(group.estimatedGzip, total)}，${group.modules} 个模块）`,
    );
  }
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
    console.log(USAGE);
    return 0;
  }

  const distDir = resolve(process.cwd(), opts.dist);
  let manifest;
  let moduleMap;
  let baseline = null;
  try {
    // M2-F01：先校验基线（不合法即 exit 2，不静默通过、不回落为 0）
    if (opts.baseline !== null) baseline = readBaseline(resolve(process.cwd(), opts.baseline));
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
  // M2-F01：同一入口闭包模块列表（含 .css 模块）上的 Companion 禁入扫描
  const companionLeaked = entryModules.filter((item) => isForbiddenCompanionModule(item.id));
  for (const item of companionLeaked) {
    violations.push(
      `M2 入口禁入：入口闭包 ${item.file} 打包了 ${item.id}（Companion 组件 / 样式 / IPC 包装必须留在懒块，只允许 index.ts 与 register.ts）`,
    );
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
  const capsule = family(COMPANION_CAPSULE_SRC, 'CompanionCapsule');
  const companionTab = family(COMPANION_TAB_SRC, 'CompanionTab');

  const checks = [
    { id: 'entry-js', label: '入口 JS（入口 + 静态依赖）', gzip: entryJs.gzip, raw: entryJs.raw, budget: BUDGETS.entryJs, files: entryJsFiles },
    { id: 'entry-css', label: '入口 CSS', gzip: entryCss.gzip, raw: entryCss.raw, budget: BUDGETS.entryCss, files: entryFiles.css },
    { id: 'workboard', label: 'WorkBoard 系（JS + CSS）', gzip: board.gzip, raw: board.raw, budget: BUDGETS.workBoard, files: [...board.js, ...board.css] },
    { id: 'topology-canvas', label: 'TopologyCanvas 系（JS + CSS）', gzip: canvas.gzip, raw: canvas.raw, budget: BUDGETS.topologyCanvas, files: [...canvas.js, ...canvas.css] },
    { id: 'companion-capsule', label: 'CompanionCapsule 系（JS + CSS）', gzip: capsule.gzip, raw: capsule.raw, budget: BUDGETS.companionCapsule, files: [...capsule.js, ...capsule.css] },
    { id: 'companion-tab', label: 'CompanionTab 系（JS + CSS）', gzip: companionTab.gzip, raw: companionTab.raw, budget: BUDGETS.companionTab, files: [...companionTab.js, ...companionTab.css] },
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

  /* ── --attribution：入口 JS / CSS 模块体积归因（估算） ──
   * JS：入口闭包内每个 chunk 的实测 gzip 按其非 .css 模块的权重分摊；
   * CSS：入口 CSS 实测 gzip 总量按入口闭包内 .css 模块（被入口静态引入的样式表）的权重分摊。 */
  let attribution = null;
  if (opts.attribution) {
    const rootDir = process.cwd();
    const esbuild = loadEsbuild();
    const chunkGzip = new Map(entryJsFiles.map((file) => [file, measure(file).gzip]));
    const jsRows = attribute(
      entryModules.filter((item) => !isCss(item.id)).map((item) => ({ id: item.id, bucket: item.file })),
      chunkGzip,
      rootDir,
      esbuild,
    );
    const cssIds = [...new Set(entryModules.filter((item) => isCss(item.id)).map((item) => item.id))];
    const cssRows = attribute(
      cssIds.map((id) => ({ id, bucket: 'entry-css' })),
      new Map([['entry-css', entryCss.gzip]]),
      rootDir,
      esbuild,
    );
    attribution = {
      method: esbuild ? 'esbuild-minify+gzip9 weight, proportional to measured chunk gzip' : 'source gzip9 weight (esbuild unavailable)',
      top: opts.top,
      entryJs: { gzip: entryJs.gzip, modules: jsRows, groups: groupTotals(jsRows) },
      entryCss: { gzip: entryCss.gzip, modules: cssRows, groups: groupTotals(cssRows) },
    };
  }

  /* ── M2-F01：两条增量预算同时判定（归因增量随 --attribution；总量差随 --baseline / --max-delta） ── */
  const increments = evaluateIncrements({
    attributionRows: attribution ? attribution.entryJs.modules : null,
    entryJsGzip: entryJs.gzip,
    baselineEntryJsGzip: baseline ? baseline.entryJsGzip : null,
    maxDelta: opts.maxDelta,
    rootDir: process.cwd(),
  });
  violations.push(...increments.violations);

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
      `  ${companionLeaked.length === 0 ? 'PASS' : 'FAIL'}  M2 入口禁入：入口闭包（含 .css）Companion 禁入模块 ${companionLeaked.length} 个`,
    );
    console.log(
      `  ${illustrations.every((item) => item.emitted) ? 'PASS' : 'FAIL'}  IMG-01 插画独立资产：` +
        `${illustrations.filter((item) => item.emitted).length} / ${illustrations.length}`,
    );
  }
  if (attribution) {
    if (!attribution.method.startsWith('esbuild')) {
      console.log('  ATTR  未找到 esbuild：归因权重回落为源码 gzip 口径（含注释与类型，偏差更大）');
    }
    printAttribution('入口 JS 模块体积归因', attribution.entryJs.modules, attribution.entryJs.gzip, opts.top);
    printAttribution('入口 CSS 样式表体积归因', attribution.entryCss.modules, attribution.entryCss.gzip, opts.top);
  }
  if (increments.attribution) {
    const item = increments.attribution;
    console.log(
      `  ${item.pass ? 'PASS' : 'FAIL'}  M2 增量①归因：入口 JS 中 src/modules/companion/ 模块估算 gzip ${formatBytes(item.measured)}` +
        ` / 上限 ${formatBytes(item.limit)}（${item.modules.length} 个模块）`,
    );
  }
  if (increments.totalDelta) {
    const item = increments.totalDelta;
    console.log(
      `  ${item.pass ? 'PASS' : 'FAIL'}  M2 增量②总量差：入口 JS gzip ${formatBytes(item.currentGzip)} − 基线 ${formatBytes(item.baselineGzip)}` +
        ` = ${formatBytes(item.delta)} / 上限 ${formatBytes(item.maxDelta)}`,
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
    ...(attribution ? { attribution } : {}),
    companionEntry: { forbiddenModules: companionLeaked },
    increments: { attribution: increments.attribution, totalDelta: increments.totalDelta },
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
  console.log('[fe-bundle-budget] PASS：入口 / 看板 / 画布 / CSS / Companion 懒块预算、入口隔离与 M2 增量全部通过');
  return 0;
}

/** 只在作为脚本直接运行时执行（被测试文件 import 纯函数时不运行 main）。 */
function invokedDirectly() {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  try {
    process.exitCode = main();
  } catch (err) {
    console.error('[fe-bundle-budget] 内部错误：', err);
    process.exitCode = 2;
  }
}
