#!/usr/bin/env node
// M2-F01 · scripts/fe-bundle-budget.mjs 的单元测试（node --test scripts/fe-bundle-budget.test.mjs）。
//
// 覆盖 w3-task-cards §5.7 末行 ①–⑨：
//   ① companion-capsule 3,000 / 3,001 B、companion-tab 18,000 / 18,001 B 的通过 / 超限；
//   ② Companion 入口禁入规则（含 .css）与 src/components/** 不误伤；
//   ③ RQ-4：companion.css 只被懒块引用时字节计入 companion-tab、入口 CSS 不变；
//   ④ 归因增量 2,500 通过 / 2,501 失败（纯函数）；⑤ 总量差 +2,500 通过 / +2,501 失败（纯函数 + 端到端）；
//   ⑥ 双口径联动（各自超限都 exit 1、都不超 exit 0、只给其一 exit 2）；⑦ 基线校验边界逐一 exit 2；
//   ⑧ 基线 dist 为任意绝对路径时比较结果不变；⑨ --max-delta 非法取值 exit 2。
// 夹具（manifest、chunk 模块清单、产物与源文件）全部在系统临时目录运行时生成，测试结束即删除，不入库任何二进制。

import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import {
  COMPANION_ATTRIBUTION_LIMIT,
  FORBIDDEN_COMPANION_IN_ENTRY,
  UsageError,
  evaluateIncrements,
  isForbiddenCompanionModule,
  parseArgs,
  validateBaseline,
} from './fe-bundle-budget.mjs';

const SCRIPT = fileURLToPath(new URL('./fe-bundle-budget.mjs', import.meta.url));
const SCENES = ['chat-empty', 'onboarding-strip', 'board-empty', 'board-no-waiting', 'canvas-idle', 'remote-offline'];
const roots = [];

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/* ───────────── 夹具 ───────────── */

/** 确定性伪随机字节（xorshift32）：高熵内容使 gzip -9 走存储块，字节数可逐一调到目标值。 */
function noise(length, seed) {
  let x = seed >>> 0 || 1;
  const out = Buffer.alloc(length);
  for (let i = 0; i < length; i += 1) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    out[i] = x & 0xff;
  }
  return out;
}

/** 生成 gzip -9 后恰为 target 字节的内容。 */
function bytesWithGzip(target, seed) {
  const pool = noise(target + 64, seed);
  for (let raw = Math.max(1, target - 64); raw <= target; raw += 1) {
    const buf = pool.subarray(0, raw);
    if (gzipSync(buf, { level: 9 }).length === target) return Buffer.from(buf);
  }
  throw new Error(`无法构造 gzip = ${target} B 的夹具`);
}

function put(root, rel, content) {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

/**
 * 生成一份可通过全部既有检查的最小 dist（入口 + WorkBoard + TopologyCanvas + Companion 两个懒块 + 12 张插画）。
 * @param {{ entryGzip?: number, entryModules?: string[], capsuleGzip?: number, tabGzip?: number, tabCss?: number | null,
 *           sources?: Record<string, string> }} [options]
 */
function fixture(options = {}) {
  const { entryGzip = 6_000, entryModules = ['src/main.tsx'], capsuleGzip = 1_500, tabGzip = 9_000, tabCss = null, sources = {} } = options;
  const root = mkdtempSync(join(tmpdir(), 'fe-bundle-budget-'));
  roots.push(root);
  const manifest = {
    'index.html': { file: 'assets/index.js', src: 'index.html', isEntry: true, css: ['assets/index.css'] },
    'src/components/board/WorkBoard.tsx': { file: 'assets/WorkBoard.js', src: 'src/components/board/WorkBoard.tsx', isDynamicEntry: true },
    'src/components/canvas/TopologyCanvas.tsx': {
      file: 'assets/TopologyCanvas.js',
      src: 'src/components/canvas/TopologyCanvas.tsx',
      isDynamicEntry: true,
    },
    'src/modules/companion/CompanionCapsule.tsx': {
      file: 'assets/CompanionCapsule.js',
      src: 'src/modules/companion/CompanionCapsule.tsx',
      isDynamicEntry: true,
    },
    'src/modules/companion/CompanionTab.tsx': {
      file: 'assets/CompanionTab.js',
      src: 'src/modules/companion/CompanionTab.tsx',
      isDynamicEntry: true,
      ...(tabCss === null ? {} : { css: ['assets/companion.css'] }),
    },
  };
  put(root, 'dist/assets/index.js', bytesWithGzip(entryGzip, 11));
  put(root, 'dist/assets/index.css', 'body{margin:0}\n'.repeat(40));
  put(root, 'dist/assets/WorkBoard.js', bytesWithGzip(800, 12));
  put(root, 'dist/assets/TopologyCanvas.js', bytesWithGzip(700, 13));
  put(root, 'dist/assets/CompanionCapsule.js', bytesWithGzip(capsuleGzip, 14));
  put(root, 'dist/assets/CompanionTab.js', bytesWithGzip(tabGzip - (tabCss ?? 0), 15));
  if (tabCss !== null) put(root, 'dist/assets/companion.css', bytesWithGzip(tabCss, 16));
  for (const scene of SCENES) {
    for (const theme of ['dark', 'light']) {
      const src = `src/assets/illustrations/${scene}-${theme}.svg`;
      manifest[src] = { file: `assets/${scene}-${theme}-a1.svg`, src };
      put(root, `dist/assets/${scene}-${theme}-a1.svg`, '<svg xmlns="http://www.w3.org/2000/svg"/>');
    }
  }
  put(root, 'dist/.vite/manifest.json', JSON.stringify(manifest));
  const chunk = (fileName, modules, extra = {}) => ({
    fileName,
    name: fileName,
    isEntry: false,
    isDynamicEntry: true,
    facadeModuleId: null,
    imports: [],
    dynamicImports: [],
    modules,
    ...extra,
  });
  put(
    root,
    'dist/.vite/chunk-modules.json',
    JSON.stringify({
      version: 1,
      chunks: [
        chunk('assets/index.js', entryModules, { isEntry: true, isDynamicEntry: false }),
        chunk('assets/WorkBoard.js', ['src/components/board/WorkBoard.tsx']),
        chunk('assets/TopologyCanvas.js', ['src/components/canvas/TopologyCanvas.tsx']),
        chunk('assets/CompanionCapsule.js', ['src/modules/companion/CompanionCapsule.tsx']),
        chunk('assets/CompanionTab.js', ['src/modules/companion/CompanionTab.tsx']),
      ],
    }),
  );
  for (const [rel, content] of Object.entries(sources)) put(root, rel, content);
  return root;
}

function baselineFile(root, content, name = 'baseline.json') {
  put(root, name, typeof content === 'string' ? content : JSON.stringify(content));
  return name;
}

function baselineOf(entryGzip, extra = {}) {
  return { generatedAt: '2026-01-01T00:00:00.000Z', dist: 'dist', checks: [{ id: 'entry-js', gzip: entryGzip }], ...extra };
}

/** 在夹具根目录下运行脚本，返回退出码与 --json 报告。 */
function run(root, args = []) {
  const out = join(root, 'out.json');
  rmSync(out, { force: true });
  const result = spawnSync(process.execPath, [SCRIPT, '--dist', 'dist', '--json', 'out.json', '--quiet', ...args], {
    cwd: root,
    encoding: 'utf8',
  });
  const report = existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : null;
  return { status: result.status, report, stderr: result.stderr, stdout: result.stdout };
}

function check(report, id) {
  return report.checks.find((item) => item.id === id);
}

/** 入口里的 Companion 装配文件（允许出现在入口）带一个足够大的源文件，使归因估算远超 2,500 B。 */
const BIG_REGISTER = {
  'src/main.tsx': 'export const a = 1;\n',
  'src/modules/companion/register.ts': `export const blob = "${noise(6_000, 21).toString('base64')}";\n`,
};

/* ───────────── 既有口径不变 ───────────── */

describe('既有预算与检查项不放宽', () => {
  test('BUDGETS 既有 4 项原值不变，只追加 2 项；checks 既有 4 项 id 与顺序不变，末尾追加 2 项', () => {
    const { status, report } = run(fixture());
    assert.equal(status, 0);
    assert.deepEqual(report.budgets, {
      entryJs: 220_000,
      entryCss: 30_000,
      workBoard: 60_000,
      topologyCanvas: 40_000,
      companionCapsule: 3_000,
      companionTab: 18_000,
    });
    assert.deepEqual(
      report.checks.map((item) => item.id),
      ['entry-js', 'entry-css', 'workboard', 'topology-canvas', 'companion-capsule', 'companion-tab'],
    );
    assert.deepEqual(report.increments, { attribution: null, totalDelta: null });
  });
});

/* ───────────── ① 两个新懒块上限 ───────────── */

describe('① Companion 懒块上限', () => {
  test('companion-capsule：3,000 B 通过、3,001 B 超限（exit 1）', () => {
    const ok = run(fixture({ capsuleGzip: 3_000 }));
    assert.equal(ok.status, 0);
    assert.equal(check(ok.report, 'companion-capsule').gzip, 3_000);
    assert.equal(check(ok.report, 'companion-capsule').pass, true);
    const over = run(fixture({ capsuleGzip: 3_001 }));
    assert.equal(over.status, 1);
    assert.equal(check(over.report, 'companion-capsule').gzip, 3_001);
    assert.equal(check(over.report, 'companion-capsule').pass, false);
    assert.ok(over.report.violations.some((item) => item.includes('CompanionCapsule')));
  });

  test('companion-tab：18,000 B 通过、18,001 B 超限（exit 1）', () => {
    const ok = run(fixture({ tabGzip: 18_000 }));
    assert.equal(ok.status, 0);
    assert.equal(check(ok.report, 'companion-tab').gzip, 18_000);
    const over = run(fixture({ tabGzip: 18_001 }));
    assert.equal(over.status, 1);
    assert.equal(check(over.report, 'companion-tab').pass, false);
    assert.ok(over.report.violations.some((item) => item.includes('CompanionTab')));
  });
});

/* ───────────── ② 入口禁入 ───────────── */

describe('② Companion 入口禁入（仓库根相对路径；含 .css）', () => {
  test('规则命中 companion/x.ts、CompanionTab.tsx、companion.css；放过 index.ts / register.ts；不误伤 src/components/**', () => {
    for (const id of [
      'companion/x.ts',
      'companion/src/ccp/bindings/Frame.ts',
      'src/modules/companion/CompanionTab.tsx',
      'src/modules/companion/companion.css',
      'src/modules/companion/api.ts',
      'src/modules/companion/qr.ts',
    ]) {
      assert.equal(FORBIDDEN_COMPANION_IN_ENTRY.test(id), true, id);
    }
    for (const id of [
      'src/modules/companion/index.ts',
      'src/modules/companion/register.ts',
      'src/components/companion/Widget.tsx',
      'src/components/chat/companionMeta.ts',
      'src/components/board/WorkBoard.tsx',
      'src/modules/smdp/capsule.css',
      'node_modules/companion/index.js',
    ]) {
      assert.equal(FORBIDDEN_COMPANION_IN_ENTRY.test(id), false, id);
    }
  });

  test('模块 ID 先规范为仓库根相对路径再匹配（绝对路径 / 反斜杠 / 前导 ./ / 查询串）', () => {
    const root = 'Z:/ci/repo';
    assert.equal(isForbiddenCompanionModule('Z:\\ci\\repo\\src\\modules\\companion\\api.ts', root), true);
    assert.equal(isForbiddenCompanionModule('Z:/ci/repo/src/modules/companion/register.ts', root), false);
    assert.equal(isForbiddenCompanionModule('./src/modules/companion/companion.css?inline', root), true);
    assert.equal(isForbiddenCompanionModule('./src/modules/companion/index.ts', root), false);
  });

  test('入口闭包打包了 companion.css → exit 1；只有 index.ts / register.ts → exit 0', () => {
    const leaked = run(fixture({ entryModules: ['src/main.tsx', 'src/modules/companion/companion.css'] }));
    assert.equal(leaked.status, 1);
    assert.deepEqual(
      leaked.report.companionEntry.forbiddenModules.map((item) => item.id),
      ['src/modules/companion/companion.css'],
    );
    assert.ok(leaked.report.violations.some((item) => item.startsWith('M2 入口禁入')));
    const tab = run(fixture({ entryModules: ['src/main.tsx', 'src/modules/companion/CompanionTab.tsx'] }));
    assert.equal(tab.status, 1);
    const allowed = run(
      fixture({ entryModules: ['src/main.tsx', 'src/modules/companion/index.ts', 'src/modules/companion/register.ts'] }),
    );
    assert.equal(allowed.status, 0);
    assert.deepEqual(allowed.report.companionEntry.forbiddenModules, []);
  });
});

/* ───────────── ③ RQ-4 ───────────── */

describe('③ RQ-4：companion.css 计入 companion-tab', () => {
  test('懒块样式表字节计入 companion-tab，入口 CSS 不变', () => {
    const plain = run(fixture({ tabGzip: 9_000 }));
    const styled = run(fixture({ tabGzip: 9_000, tabCss: 900 }));
    assert.equal(plain.status, 0);
    assert.equal(styled.status, 0);
    const tab = check(styled.report, 'companion-tab');
    assert.equal(tab.gzip, 9_000);
    assert.deepEqual(
      tab.files.map((item) => item.file),
      ['assets/CompanionTab.js', 'assets/companion.css'],
    );
    assert.equal(tab.files.find((item) => item.file === 'assets/companion.css').gzip, 900);
    assert.deepEqual(check(styled.report, 'entry-css'), check(plain.report, 'entry-css'));
    // 样式表使 companion-tab 超限时同样失败（不另设豁免）
    const over = run(fixture({ tabGzip: 18_001, tabCss: 2_000 }));
    assert.equal(over.status, 1);
  });
});

/* ───────────── ④ / ⑤ 纯判定函数的边界值 ───────────── */

describe('④ / ⑤ 增量预算纯判定', () => {
  test('④ 归因增量：companion 模块估算之和 2,500 通过、2,501 失败；其它模块不计入', () => {
    assert.equal(COMPANION_ATTRIBUTION_LIMIT, 2_500);
    const rows = (a, b) => [
      { id: 'src/modules/companion/register.ts', estimatedGzip: a },
      { id: 'src/modules/companion/index.ts', estimatedGzip: b },
      { id: 'src/components/chat/Chat.tsx', estimatedGzip: 90_000 },
      { id: 'node_modules/react-dom/index.js', estimatedGzip: 50_000 },
    ];
    const ok = evaluateIncrements({ attributionRows: rows(2_000, 500), entryJsGzip: 150_000 });
    assert.equal(ok.attribution.measured, 2_500);
    assert.equal(ok.attribution.pass, true);
    assert.deepEqual(ok.violations, []);
    assert.equal(ok.totalDelta, null);
    const over = evaluateIncrements({ attributionRows: rows(2_000, 501), entryJsGzip: 150_000 });
    assert.equal(over.attribution.measured, 2_501);
    assert.equal(over.attribution.pass, false);
    assert.equal(over.violations.length, 1);
    assert.match(over.violations[0], /M2 归因增量/);
  });

  test('⑤ 总量差：+2,500 通过、+2,501 失败；未开启归因时不判定归因', () => {
    const ok = evaluateIncrements({ entryJsGzip: 102_500, baselineEntryJsGzip: 100_000, maxDelta: 2_500 });
    assert.deepEqual(ok.totalDelta, { baselineGzip: 100_000, currentGzip: 102_500, delta: 2_500, maxDelta: 2_500, pass: true });
    assert.equal(ok.attribution, null);
    assert.deepEqual(ok.violations, []);
    const over = evaluateIncrements({ entryJsGzip: 102_501, baselineEntryJsGzip: 100_000, maxDelta: 2_500 });
    assert.equal(over.totalDelta.delta, 2_501);
    assert.equal(over.totalDelta.pass, false);
    assert.match(over.violations[0], /M2 总量差/);
    // 体积下降（负增量）同样通过
    assert.equal(evaluateIncrements({ entryJsGzip: 90_000, baselineEntryJsGzip: 100_000, maxDelta: 0 }).totalDelta.pass, true);
  });

  test('⑤ 端到端：--max-delta 2500 在 +2,500 exit 0、+2,501 exit 1，increments 登记实测值', () => {
    const ok = fixture({ entryGzip: 6_000 });
    const okRun = run(ok, ['--baseline', baselineFile(ok, baselineOf(3_500)), '--max-delta', '2500']);
    assert.equal(okRun.status, 0);
    assert.deepEqual(okRun.report.increments.totalDelta, {
      baselineGzip: 3_500,
      currentGzip: 6_000,
      delta: 2_500,
      maxDelta: 2_500,
      pass: true,
    });
    assert.equal(okRun.report.increments.attribution.measured, 0);
    const over = fixture({ entryGzip: 6_001 });
    const overRun = run(over, ['--baseline', baselineFile(over, baselineOf(3_500)), '--max-delta', '2500']);
    assert.equal(overRun.status, 1);
    assert.equal(overRun.report.increments.totalDelta.delta, 2_501);
  });
});

/* ───────────── ⑥ 双口径联动 ───────────── */

describe('⑥ 两条增量预算同时判定', () => {
  test('--max-delta 隐式开启归因；必须与 --baseline 成对', () => {
    assert.equal(parseArgs(['--baseline', 'b.json', '--max-delta', '2500']).attribution, true);
    assert.throws(() => parseArgs(['--max-delta', '2500']), UsageError);
    assert.throws(() => parseArgs(['--baseline', 'b.json']), UsageError);
  });

  test('归因超限而总量差未超 → exit 1', () => {
    const root = fixture({ entryGzip: 10_000, entryModules: ['src/main.tsx', 'src/modules/companion/register.ts'], sources: BIG_REGISTER });
    const result = run(root, ['--baseline', baselineFile(root, baselineOf(9_000)), '--max-delta', '2500']);
    assert.equal(result.status, 1);
    assert.equal(result.report.increments.totalDelta.pass, true);
    assert.equal(result.report.increments.attribution.pass, false);
    assert.ok(result.report.increments.attribution.measured > COMPANION_ATTRIBUTION_LIMIT);
    assert.deepEqual(result.report.companionEntry.forbiddenModules, []);
  });

  test('总量差超限而归因未超 → exit 1', () => {
    const root = fixture({ entryGzip: 10_000 });
    const result = run(root, ['--baseline', baselineFile(root, baselineOf(7_499)), '--max-delta', '2500']);
    assert.equal(result.status, 1);
    assert.equal(result.report.increments.attribution.pass, true);
    assert.equal(result.report.increments.totalDelta.pass, false);
  });

  test('两者均未超 → exit 0', () => {
    const root = fixture({ entryGzip: 10_000 });
    const result = run(root, ['--attribution', '--baseline', baselineFile(root, baselineOf(9_000)), '--max-delta', '2500']);
    assert.equal(result.status, 0);
    assert.equal(result.report.increments.attribution.pass, true);
    assert.equal(result.report.increments.totalDelta.pass, true);
  });

  test('只给 --max-delta 或只给 --baseline → exit 2', () => {
    const root = fixture();
    assert.equal(run(root, ['--max-delta', '2500']).status, 2);
    assert.equal(run(root, ['--attribution', '--baseline', baselineFile(root, baselineOf(1))]).status, 2);
  });
});

/* ───────────── ⑦ 基线校验边界 ───────────── */

describe('⑦ 基线校验失败一律 exit 2', () => {
  const cases = [
    ['基线文件缺失', null],
    ['非法 JSON', '{"checks": ['],
    ['顶层不是对象', '[]'],
    ['checks 不是数组', JSON.stringify({ checks: { id: 'entry-js', gzip: 1 } })],
    ['entry-js 项缺失', JSON.stringify({ checks: [{ id: 'entry-css', gzip: 1 }] })],
    ['entry-js 项重复', JSON.stringify({ checks: [{ id: 'entry-js', gzip: 1 }, { id: 'entry-js', gzip: 1 }] })],
    ['gzip 为字符串', JSON.stringify({ checks: [{ id: 'entry-js', gzip: '1000' }] })],
    ['gzip 为 null', JSON.stringify({ checks: [{ id: 'entry-js', gzip: null }] })],
    ['gzip 为 NaN（非法 JSON 字面量）', '{"checks": [{"id": "entry-js", "gzip": NaN}]}'],
    ['gzip 为小数', JSON.stringify({ checks: [{ id: 'entry-js', gzip: 1000.5 }] })],
    ['gzip 为负数', JSON.stringify({ checks: [{ id: 'entry-js', gzip: -1 }] })],
    ['gzip 超出安全整数', '{"checks": [{"id": "entry-js", "gzip": 9007199254740993}]}'],
  ];
  for (const [name, content] of cases) {
    test(name, () => {
      const root = fixture();
      const file = content === null ? 'missing-baseline.json' : baselineFile(root, content);
      const result = run(root, ['--baseline', file, '--max-delta', '2500']);
      assert.equal(result.status, 2, `${name}: ${result.stderr}`);
      assert.equal(result.report, null);
    });
  }

  test('纯函数：NaN / 字符串 / null / 小数 / 负数 / 缺失 / 重复均抛 UsageError；合法值返回 gzip', () => {
    for (const gzip of [Number.NaN, '1', null, 1.5, -1, undefined, Number.POSITIVE_INFINITY]) {
      assert.throws(() => validateBaseline({ checks: [{ id: 'entry-js', gzip }] }), UsageError, String(gzip));
    }
    assert.throws(() => validateBaseline({ checks: [] }), UsageError);
    assert.throws(() => validateBaseline({ checks: [{ id: 'entry-js', gzip: 1 }, { id: 'entry-js', gzip: 2 }] }), UsageError);
    assert.throws(() => validateBaseline(null), UsageError);
    assert.deepEqual(validateBaseline({ checks: [{ id: 'entry-css', gzip: 'x' }, { id: 'entry-js', gzip: 0 }] }), { entryJsGzip: 0 });
  });

  test('仓库内 M1 基线文件本身合法：entry-js 恰 1 项、gzip 为非负安全整数、dist 为相对值、来源短哈希已登记', () => {
    const file = fileURLToPath(new URL('./fe-bundle-baseline.m1.json', import.meta.url));
    const text = readFileSync(file, 'utf8');
    const json = JSON.parse(text);
    const { entryJsGzip } = validateBaseline(json);
    assert.ok(entryJsGzip > 0);
    assert.equal(json.dist, 'dist');
    assert.equal(json.sourceCommit, '05ed072ae46');
    assert.doesNotMatch(text, /[A-Za-z]:[\\/]|\/(?:Users|home)\//);
  });
});

/* ───────────── ⑧ dist 绝对路径不影响比较 ───────────── */

describe('⑧ 基线 dist 字段被忽略', () => {
  test('dist 为任意绝对路径或相对值时比较结果一致', () => {
    const root = fixture({ entryGzip: 8_000 });
    const results = ['dist', 'Z:/ci/build/dist', '/var/build/dist', 'Z:\\ci\\build\\dist'].map((dist, index) =>
      run(root, ['--baseline', baselineFile(root, baselineOf(6_000, { dist, generatedAt: `2026-0${index + 1}-01` }), `b${index}.json`), '--max-delta', '2500']),
    );
    for (const result of results) {
      assert.equal(result.status, 0);
      assert.deepEqual(result.report.increments.totalDelta, results[0].report.increments.totalDelta);
    }
  });
});

/* ───────────── ⑨ --max-delta 非法取值 ───────────── */

describe('⑨ --max-delta 非法取值 → exit 2', () => {
  for (const value of ['-1', '100000', '1.5', 'abc', '1e3', '0x10', '', ' 2500']) {
    test(JSON.stringify(value), () => {
      assert.throws(() => parseArgs(['--baseline', 'b.json', '--max-delta', value]), UsageError);
      const root = fixture();
      const result = run(root, ['--baseline', baselineFile(root, baselineOf(1)), '--max-delta', value]);
      assert.equal(result.status, 2);
    });
  }

  test('缺少取值 → exit 2；0 与 99999 合法', () => {
    assert.throws(() => parseArgs(['--baseline', 'b.json', '--max-delta']), UsageError);
    assert.equal(parseArgs(['--baseline', 'b.json', '--max-delta', '0']).maxDelta, 0);
    assert.equal(parseArgs(['--baseline', 'b.json', '--max-delta', '99999']).maxDelta, 99_999);
  });
});
