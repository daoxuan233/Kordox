#!/usr/bin/env node
// FA-01 · 颜色与阴影只来自设计 token（node scripts/fe-lint-tokens.mjs）
//
// 扫描 src/**/*.{ts,tsx,css}：除 src/styles/tokens.css 外，下列颜色字面量命中必须为 0。
// 注释同样计入（注释里需要提到颜色时请写 token 名），规则刻意保持简单、可预测：
//   hex-color       # 后紧跟 3 / 4 / 6 / 8 位十六进制；前面不是标识符字符 / & / #，后面不是标识符字符 / 连字符
//                   （因此 #root 这类 id 选择器、HTML 数字实体、URL 片段不会误报）
//   color-function  rgb( rgba( hsl( hsla( hwb( lab( lch( oklab( oklch(（不区分大小写；前面不能是标识符字符或连字符）
//
// 用法：node scripts/fe-lint-tokens.mjs [--root <dir>] [--quiet]
// 退出码：0 = 通过；1 = 发现颜色字面量；2 = 用法错误 / 缺少 src 目录或 src/styles/tokens.css。

import { readdir, readFile, stat } from 'node:fs/promises';
import { extname, join, relative, resolve } from 'node:path';
import process from 'node:process';

const TOKENS_FILE = 'src/styles/tokens.css';
const SCANNED_EXTENSIONS = new Set(['.ts', '.tsx', '.css']);
const SKIPPED_DIRS = new Set(['node_modules', '.git']);
const USAGE = '用法：node scripts/fe-lint-tokens.mjs [--root <dir>] [--quiet]';

/** @type {ReadonlyArray<{ id: string; re: RegExp; why: string }>} */
const RULES = [
  {
    id: 'hex-color',
    re: /(?<![\w&#])#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{4}|[0-9a-f]{3})(?![\w-])/gi,
    why: '十六进制颜色字面量',
  },
  {
    id: 'color-function',
    re: /(?<![\w-])(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\s*\(/gi,
    why: 'rgb()/rgba() 等颜色函数字面量',
  },
];

function parseArgs(argv) {
  const opts = { root: '.', quiet: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') {
      const value = argv[i + 1];
      if (!value) throw new Error('--root 需要一个目录参数');
      opts.root = value;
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

async function statOrNull(path) {
  try {
    return await stat(path);
  } catch {
    return null;
  }
}

async function walk(dir) {
  const out = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) out.push(...(await walk(full)));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function toPosix(path) {
  return path.split('\\').join('/');
}

/** 文本中的全部颜色字面量命中：1 起始行列号 + 所在行摘录。 */
function scan(text) {
  const hits = [];
  for (const rule of RULES) {
    for (const match of text.matchAll(rule.re)) {
      const index = match.index ?? 0;
      const lineStart = text.lastIndexOf('\n', index - 1) + 1;
      const lineEndRaw = text.indexOf('\n', index);
      const lineEnd = lineEndRaw === -1 ? text.length : lineEndRaw;
      hits.push({
        rule,
        line: text.slice(0, index).split('\n').length,
        col: index - lineStart + 1,
        literal: match[0],
        excerpt: text.slice(lineStart, lineEnd).trim().slice(0, 160),
      });
    }
  }
  return hits.sort((a, b) => a.line - b.line || a.col - b.col);
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[fe-lint-tokens] ${err instanceof Error ? err.message : String(err)}`);
    console.error(USAGE);
    return 2;
  }
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }

  const root = resolve(process.cwd(), opts.root);
  const srcDir = join(root, 'src');
  const srcStat = await statOrNull(srcDir);
  if (!srcStat || !srcStat.isDirectory()) {
    console.error(`[fe-lint-tokens] 未找到源码目录：${srcDir}`);
    return 2;
  }
  const tokensStat = await statOrNull(join(root, TOKENS_FILE));
  if (!tokensStat || !tokensStat.isFile()) {
    console.error(`[fe-lint-tokens] 未找到 ${TOKENS_FILE}：颜色 token 的唯一来源缺失`);
    return 2;
  }

  const files = (await walk(srcDir)).filter((f) => SCANNED_EXTENSIONS.has(extname(f).toLowerCase()));
  const findings = [];
  let exemptHits = 0;
  for (const file of files) {
    const rel = toPosix(relative(root, file));
    const hits = scan(await readFile(file, 'utf8'));
    if (rel === TOKENS_FILE) {
      exemptHits = hits.length;
    } else {
      for (const hit of hits) findings.push({ file: rel, ...hit });
    }
  }

  if (findings.length > 0) {
    console.error(
      `[fe-lint-tokens] FAIL：${TOKENS_FILE} 之外发现 ${findings.length} 处颜色字面量（请改用 var(--token)）`,
    );
    for (const f of findings) {
      console.error(`  - ${f.file}:${f.line}:${f.col}  ${f.rule.id}  ${f.literal}（${f.rule.why}）`);
      console.error(`      ${f.excerpt}`);
    }
    return 1;
  }

  if (!opts.quiet) {
    console.log(
      `[fe-lint-tokens] PASS：已扫描 src/ 下 ${files.length} 个 ts/tsx/css 文件，` +
        `${TOKENS_FILE} 之外颜色字面量 0 处（${TOKENS_FILE} 内 ${exemptHits} 处，豁免）`,
    );
  }
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    console.error('[fe-lint-tokens] 内部错误：', err);
    process.exitCode = 2;
  },
);
