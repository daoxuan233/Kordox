#!/usr/bin/env node
// FA-12 · 生产产物不得包含 IPC mock（构建后执行：npm run build && node scripts/fe-assert-no-mock.mjs）
//
// 检查 dist/ 中的 JS（及 HTML 内联脚本）产物：只要出现任一 mock 分支标记或 mock fixture 特征串即非零退出。
// 特征串与 src/ipc/mock/fixtures.ts、src/ipc/mock/m2Fixtures.ts、src/ipc/mock/m2Board.ts、src/ipc/client.ts 中的标记
// 一一对应；修改任一侧时必须同步另一侧（M2-FE-06 补充了 M2 夹具特征串，见 MARKERS 中 m2-* 条目）。
//
// 用法：node scripts/fe-assert-no-mock.mjs [--dist <dir>] [--quiet]
// 退出码：0 = 通过；1 = 发现 mock 痕迹；2 = 用法错误 / dist 不存在 / 没有可检查的 JS 产物。

import { readdir, readFile, stat } from 'node:fs/promises';
import { extname, join, relative, resolve } from 'node:path';
import process from 'node:process';

/** @type {ReadonlyArray<{ id: string; needle: string; why: string }>} */
const MARKERS = [
  {
    id: 'mock-branch-sentinel',
    needle: '__ARR_IPC_MOCK__',
    why: 'mock 后端哨兵（src/ipc/mock/fixtures.ts MOCK_SENTINEL）',
  },
  {
    id: 'mock-env-flag',
    needle: 'VITE_IPC_MOCK',
    why: 'VITE_IPC_MOCK 分支未被死代码消除（src/ipc/client.ts 的 DEV 分支）',
  },
  {
    id: 'mock-fixture-root',
    needle: 'arr-mock-fixture',
    why: 'mock fixture 项目根路径 / 项目 ID',
  },
  { id: 'mock-url-scheme', needle: 'mock://', why: 'mock 数据目录 URL' },
  { id: 'mock-task-id', needle: 'mock-task-', why: 'mock 远端 taskId 前缀' },
  { id: 'mock-module-path', needle: 'ipc/mock/', why: 'mock 模块路径（chunk 名或模块 ID）' },
  // ── M2（M2-FE-06 · FA-12）：src/ipc/mock/m2Fixtures.ts / m2Board.ts 的特征串 ──
  // 注意：M2 的 ?stage= 舞台名（orch-planning / orch-r3-fuse / board-only-wait / empty-illustrations 等）**不能**作为
  // 特征串——src/ipc/types.ts 的 M2_STAGE_VIEWS 被 src/state/url.ts（viewForStage）在生产代码中使用，
  // 舞台名会合法地出现在入口产物里。这里只登记只存在于 mock 夹具中的字面量。
  { id: 'm2-mock-module', needle: 'm2Fixtures', why: 'M2 mock 夹具模块名（chunk 名或模块 ID）' },
  { id: 'm2-mock-board-module', needle: 'm2Board', why: 'M2 mock 看板快照模块名（chunk 名或模块 ID）' },
  { id: 'm2-mock-wait-span', needle: 'm2-wait-span', why: 'M2 看板舞台「等你」span ID（m2Fixtures.ts seedM2Stage）' },
  { id: 'm2-mock-wait-turn', needle: 'm2-wait-turn', why: 'M2 看板舞台「等你」turn ID（m2Fixtures.ts seedM2Stage）' },
  {
    id: 'm2-mock-sandbox-text',
    needle: 'IPC round-trip verified',
    why: 'M2 沙箱产出夹具正文（m2Fixtures.ts SANDBOX_FIXTURE_TEXT）',
  },
];

const SCANNED_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.html']);

function parseArgs(argv) {
  const opts = { dist: 'dist', quiet: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dist') {
      const value = argv[i + 1];
      if (!value) throw new Error('--dist 需要一个目录参数');
      opts.dist = value;
      i += 1;
    } else if (arg === '--quiet') {
      opts.quiet = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return opts;
}

async function walk(dir) {
  const out = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await walk(full)));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function snippet(text, index, needleLength) {
  const start = Math.max(0, index - 40);
  const end = Math.min(text.length, index + needleLength + 40);
  return text.slice(start, end).replace(/\s+/g, ' ');
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[fe-assert-no-mock] ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  if (opts.help) {
    console.log('用法：node scripts/fe-assert-no-mock.mjs [--dist <dir>] [--quiet]');
    return 0;
  }

  const distDir = resolve(process.cwd(), opts.dist);
  let distStat;
  try {
    distStat = await stat(distDir);
  } catch {
    console.error(`[fe-assert-no-mock] 未找到构建产物目录：${distDir}（请先执行 npm run build）`);
    return 2;
  }
  if (!distStat.isDirectory()) {
    console.error(`[fe-assert-no-mock] ${distDir} 不是目录`);
    return 2;
  }

  const files = (await walk(distDir)).filter((f) => SCANNED_EXTENSIONS.has(extname(f).toLowerCase()));
  const jsFiles = files.filter((f) => extname(f).toLowerCase() !== '.html');
  if (jsFiles.length === 0) {
    console.error(`[fe-assert-no-mock] ${distDir} 中没有任何 JS 产物，无法证明 mock 已剔除`);
    return 2;
  }

  const findings = [];
  for (const file of files) {
    const rel = relative(distDir, file).split('\\').join('/');
    for (const marker of MARKERS) {
      if (rel.includes(marker.needle)) {
        findings.push({ file: rel, marker, context: `文件路径：${rel}` });
      }
    }
    const text = await readFile(file, 'utf8');
    for (const marker of MARKERS) {
      const index = text.indexOf(marker.needle);
      if (index !== -1) {
        findings.push({ file: rel, marker, context: snippet(text, index, marker.needle.length) });
      }
    }
  }

  if (findings.length > 0) {
    console.error(`[fe-assert-no-mock] FAIL：生产产物中发现 ${findings.length} 处 mock 痕迹`);
    for (const f of findings) {
      console.error(`  - ${f.file} · ${f.marker.id}（${f.marker.why}）`);
      console.error(`      …${f.context}…`);
    }
    return 1;
  }

  if (!opts.quiet) {
    console.log(
      `[fe-assert-no-mock] PASS：已检查 ${files.length} 个产物文件（JS ${jsFiles.length} 个），` +
        `${MARKERS.length} 类 mock 特征串均未出现`,
    );
  }
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    console.error('[fe-assert-no-mock] 内部错误：', err);
    process.exitCode = 2;
  },
);
