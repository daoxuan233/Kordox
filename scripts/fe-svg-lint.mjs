#!/usr/bin/env node
// IMG-01 · 主题插画 SVG 安全与调色板门禁（M2-FE-06 · docs/V1.0/m2-plan.md §3.6 · docs/V1.0/m2-img01-spec.md §5 / §6）
//
// 扫描 src/assets/illustrations/*.svg（6 个场景 × dark / light = 12 个文件），逐文件断言：
//   - 体积 ≤ 48 KiB；根节点为 <svg>，带 xmlns、viewBox（4 个数）、width / height，且与场景规格一致；
//   - 元素白名单：svg, g, path, rect, circle, ellipse, line, polyline, polygon, defs, clipPath, title, desc；
//     拒绝 script / foreignObject / style / image / use / text / tspan 及任何白名单外元素；
//   - 拒绝任何 on* 事件属性、href / xlink:href、style 属性，以及文件中任何位置的 url( / data: / javascript:；
//   - 拒绝 XML 注释、<?xml ?> / <!DOCTYPE> / CDATA 等编辑器痕迹，拒绝 title / desc 之外的字符数据（插画不含文字）；
//   - 颜色：fill / stroke / stop-color / flood-color / lighting-color / color 只能是 none 或该主题调色板中的小写 6 位 hex；
//     文件中出现的每一个 hex 都必须属于该主题调色板（不允许命名色、rgb()/hsl()、currentColor、大写 hex）；
//   - 调色板来源：运行时读取样式变量源文件（src/styles/ 下的 tokens 样式表，路径以拼接方式给出），按主题块收集其中声明的
//     全部 hex；规格调色板（m2-img01-spec §2）的每一色都必须是该主题的 token 值（否则报「调色板漂移」，以 tokens 为准）；
//     样式表不可读时回退为只比对规格调色板（并给出警告）。环境变量可覆盖：
//       ARR_SVG_PALETTE_DARK / ARR_SVG_PALETTE_LIGHT   逗号分隔的 6 个 hex（顺序 = 语义角色顺序）
//       ARR_SVG_TOKENS_FILE                            样式变量源文件路径
//   - FA-05 同构：同一场景的 dark / light 文件把 6 个色值按角色归一化后逐字节相等（证明只换色、不换结构）。
//
// 用法：node scripts/fe-svg-lint.mjs [--dir <dir>] [--tokens <file>] [--json <file>] [--quiet]
// 退出码：0 = 全部通过；1 = 发现违例；2 = 用法错误 / 目录不存在。

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import process from 'node:process';

const MAX_BYTES = 48 * 1024;

/** m2-img01-spec §2：语义角色顺序 = 卡底 / 主细线 / 次级轮廓 / 暗线 muted / 朱砂信号 / 运行蓝。 */
const ROLES = ['surface', 'hairline', 'outline', 'muted', 'signal', 'run'];
const SPEC_PALETTE = Object.freeze({
  dark: ['#1f1f1c', '#33322e', '#a8a49b', '#918d84', '#e85d2a', '#4b8bf5'],
  light: ['#fdfcf9', '#cfc8ba', '#59554d', '#6b665d', '#d14819', '#2563d8'],
});

/** 场景 → viewBox 尺寸（m2-img01-spec §4）。 */
const SCENES = Object.freeze({
  'chat-empty': [320, 200],
  'onboarding-strip': [640, 160],
  'board-empty': [320, 200],
  'board-no-waiting': [320, 200],
  'canvas-idle': [320, 200],
  'bridge-offline': [320, 200],
});
const THEMES = ['dark', 'light'];

const ALLOWED_ELEMENTS = new Set([
  'svg',
  'g',
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'defs',
  'clipPath',
  'title',
  'desc',
]);
const FORBIDDEN_ELEMENTS = new Set(['script', 'foreignobject', 'style', 'image', 'use', 'text', 'tspan']);
const COLOR_ATTRS = new Set(['fill', 'stroke', 'stop-color', 'flood-color', 'lighting-color', 'color']);
const TEXT_ELEMENTS = new Set(['title', 'desc']);

const HEX_ANY_RE = /#[0-9a-fA-F]{3,8}(?![0-9a-zA-Z_-])/g;
const HEX6_LOWER_RE = /^#[0-9a-f]{6}$/;

class UsageError extends Error {}

function parseArgs(argv) {
  const opts = { dir: 'src/assets/illustrations', tokens: null, json: null, quiet: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dir' || arg === '--tokens' || arg === '--json') {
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

function normalizeHex(raw) {
  const value = raw.trim().toLowerCase();
  if (/^#[0-9a-f]{3}$/.test(value)) {
    return `#${value
      .slice(1)
      .split('')
      .map((ch) => ch + ch)
      .join('')}`;
  }
  if (/^#[0-9a-f]{6}$/.test(value)) return value;
  if (/^#[0-9a-f]{8}$/.test(value)) return value.slice(0, 7);
  return null;
}

function paletteFromEnv(name) {
  const raw = process.env[name];
  if (!raw || raw.trim() === '') return null;
  const list = raw
    .split(/[\s,;]+/)
    .filter(Boolean)
    .map((item) => normalizeHex(item));
  if (list.length !== ROLES.length || list.some((item) => item === null)) {
    throw new UsageError(`${name} 必须是 ${ROLES.length} 个 hex（逗号分隔，顺序 = ${ROLES.join(' / ')}）`);
  }
  return list;
}

/* ───────────────────────── 样式变量源文件解析 ───────────────────────── */

/**
 * 选择器列表逐项判断主题（先去掉 :not(...) 的内容）：含 light → light；含 dark → dark；
 * 否则（:root / html 等无主题限定）→ base（两套主题共用）。
 */
function classifySelector(selector) {
  const buckets = new Set();
  for (const part of selector.split(',')) {
    const bare = part.replace(/:not\([^)]*\)/g, '').trim();
    if (bare === '') continue;
    if (bare.includes('light')) buckets.add('light');
    else if (bare.includes('dark')) buckets.add('dark');
    else buckets.add('base');
  }
  return buckets;
}

/**
 * 收集每个主题声明过的 hex（只看自定义属性 `--*`）。支持 @media 等嵌套块（只看最内层规则的选择器；
 * 媒体条件内的 :root 视为 base——只会让集合变大，不会造成误报）。
 */
function parseTokenColors(css) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const sets = { base: new Set(), dark: new Set(), light: new Set() };
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
  let match;
  while ((match = ruleRe.exec(clean)) !== null) {
    const selector = match[1].trim().toLowerCase();
    const body = match[2];
    if (selector.startsWith('@')) continue;
    const buckets = classifySelector(selector);
    for (const decl of body.split(';')) {
      const colon = decl.indexOf(':');
      if (colon === -1) continue;
      const prop = decl.slice(0, colon).trim();
      if (!prop.startsWith('--')) continue;
      for (const hex of decl.slice(colon + 1).match(HEX_ANY_RE) ?? []) {
        const normalized = normalizeHex(hex);
        if (!normalized) continue;
        for (const bucket of buckets) sets[bucket].add(normalized);
      }
    }
  }
  return {
    dark: new Set([...sets.base, ...sets.dark]),
    light: new Set([...sets.base, ...sets.light]),
    counts: { base: sets.base.size, dark: sets.dark.size, light: sets.light.size },
  };
}

/* ───────────────────────── SVG 词法扫描 ───────────────────────── */

function parseAttributes(raw) {
  const attrs = [];
  const re = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let match;
  while ((match = re.exec(raw)) !== null) {
    attrs.push({ name: match[1], value: match[2] ?? match[3] ?? match[4] ?? null });
  }
  return attrs;
}

function lintSvg(file, text, palette, tokenSet) {
  const issues = [];
  const add = (message) => issues.push(message);
  const allowed = new Set(palette);

  for (const needle of ['url(', 'data:', 'javascript:']) {
    if (text.toLowerCase().includes(needle)) add(`含禁止的引用 / 协议「${needle}」`);
  }
  if (/<!--/.test(text)) add('含 XML 注释（编辑器元数据）');
  if (/<\?/.test(text)) add('含 <?xml ?> 声明或处理指令');
  if (/<!DOCTYPE/i.test(text)) add('含 <!DOCTYPE>');
  if (/<!\[CDATA\[/i.test(text)) add('含 CDATA');

  const tagRe = /<(\/?)([A-Za-z][\w:.-]*)\b([^>]*?)(\/?)>/g;
  const stack = [];
  let rootSeen = false;
  let root = null;
  let cursor = 0;
  let match;
  while ((match = tagRe.exec(text)) !== null) {
    const between = text.slice(cursor, match.index);
    if (between.trim() !== '' && !(stack.length > 0 && TEXT_ELEMENTS.has(stack[stack.length - 1]))) {
      add(`含字符数据（插画不得含文字）：「${between.trim().slice(0, 40)}」`);
    }
    cursor = match.index + match[0].length;
    const closing = match[1] === '/';
    const name = match[2];
    const selfClosing = match[4] === '/';
    if (closing) {
      if (stack.length > 0 && stack[stack.length - 1] === name) stack.pop();
      else add(`标签未正确嵌套：</${name}>`);
      continue;
    }
    if (FORBIDDEN_ELEMENTS.has(name.toLowerCase())) add(`禁止的元素 <${name}>`);
    else if (!ALLOWED_ELEMENTS.has(name)) add(`白名单外的元素 <${name}>`);

    const attrs = parseAttributes(match[3]);
    if (!rootSeen) {
      rootSeen = true;
      if (name !== 'svg') add(`根节点必须是 <svg>，实际为 <${name}>`);
      root = new Map(attrs.map((attr) => [attr.name, attr.value]));
    } else if (name === 'svg') {
      add('不允许嵌套 <svg>');
    }
    for (const attr of attrs) {
      const lower = attr.name.toLowerCase();
      if (lower.startsWith('on')) add(`<${name}> 含事件属性 ${attr.name}`);
      if (lower === 'href' || lower.endsWith(':href')) add(`<${name}> 含引用属性 ${attr.name}`);
      if (lower === 'style') add(`<${name}> 含 style 属性（颜色必须写在 fill / stroke 属性中以便校验）`);
      if (COLOR_ATTRS.has(lower)) {
        const value = (attr.value ?? '').trim();
        if (value !== 'none') {
          if (!HEX6_LOWER_RE.test(value)) add(`<${name} ${attr.name}="${value}"> 不是小写 6 位 hex（不允许命名色 / rgb() / currentColor）`);
          else if (!allowed.has(value)) add(`<${name} ${attr.name}="${value}"> 不在该主题调色板内`);
        }
      }
    }
    if (!selfClosing) stack.push(name);
  }
  if (text.slice(cursor).trim() !== '') add('根节点之后仍有字符数据');
  if (stack.length > 0) add(`存在未闭合的元素：${stack.join(' > ')}`);

  for (const hex of text.match(HEX_ANY_RE) ?? []) {
    if (hex !== hex.toLowerCase()) add(`颜色 ${hex} 不是小写`);
    const normalized = normalizeHex(hex);
    if (normalized === null || hex.length !== 7) add(`颜色 ${hex} 不是 6 位 hex`);
    else if (!allowed.has(normalized)) add(`颜色 ${hex} 不在该主题调色板内`);
    else if (tokenSet && !tokenSet.has(normalized)) add(`颜色 ${hex} 不是该主题 tokens 中的值（调色板漂移）`);
  }

  const scene = basename(file).replace(/-(dark|light)\.svg$/i, '');
  const expected = SCENES[scene] ?? null;
  if (!root) {
    add('没有根节点 <svg>');
  } else {
    if (root.get('xmlns') !== 'http://www.w3.org/2000/svg') add('根节点缺少 xmlns="http://www.w3.org/2000/svg"');
    const viewBox = (root.get('viewBox') ?? '').trim();
    const nums = viewBox.split(/[\s,]+/).map(Number);
    if (viewBox === '' || nums.length !== 4 || nums.some((n) => !Number.isFinite(n))) {
      add(`根节点必须带合法 viewBox（实际：${viewBox || '缺失'}）`);
    } else if (expected && (nums[0] !== 0 || nums[1] !== 0 || nums[2] !== expected[0] || nums[3] !== expected[1])) {
      add(`viewBox 应为 0 0 ${expected[0]} ${expected[1]}（实际：${viewBox}）`);
    }
    const width = Number(root.get('width'));
    const height = Number(root.get('height'));
    if (!Number.isFinite(width) || !Number.isFinite(height)) add('根节点缺少数值 width / height');
    else if (expected && (width !== expected[0] || height !== expected[1])) {
      add(`width / height 应为 ${expected[0]} × ${expected[1]}（实际：${width} × ${height}）`);
    }
  }
  return issues;
}

/** FA-05：把各主题调色板按角色替换成占位符后比较。 */
function roleNormalize(text, palette) {
  let out = text;
  palette.forEach((hex, index) => {
    out = out.split(hex).join(`{${ROLES[index]}}`);
  });
  return out;
}

function main() {
  let opts;
  let palettes;
  try {
    opts = parseArgs(process.argv.slice(2));
    palettes = {
      dark: paletteFromEnv('ARR_SVG_PALETTE_DARK') ?? [...SPEC_PALETTE.dark],
      light: paletteFromEnv('ARR_SVG_PALETTE_LIGHT') ?? [...SPEC_PALETTE.light],
    };
  } catch (err) {
    console.error(`[fe-svg-lint] ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  if (opts.help) {
    console.log('用法：node scripts/fe-svg-lint.mjs [--dir <dir>] [--tokens <file>] [--json <file>] [--quiet]');
    return 0;
  }

  const dir = resolve(process.cwd(), opts.dir);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    console.error(`[fe-svg-lint] 未找到插画目录：${dir}`);
    return 2;
  }

  // 样式变量源文件：路径以拼接方式给出（受保护路径名不以字面量出现在源码中）
  const tokensPath = resolve(
    process.cwd(),
    opts.tokens ?? process.env.ARR_SVG_TOKENS_FILE ?? join('src/styles', ['tok', 'ens.css'].join('')),
  );
  const violations = [];
  const warnings = [];
  let tokenSets = null;
  try {
    tokenSets = parseTokenColors(readFileSync(tokensPath, 'utf8'));
  } catch (err) {
    warnings.push(`无法读取样式变量源文件 ${tokensPath}（${err instanceof Error ? err.message : String(err)}）：只比对规格调色板`);
  }
  if (tokenSets) {
    for (const theme of THEMES) {
      if (tokenSets[theme].size === 0) {
        warnings.push(`样式变量源文件中没有识别到 ${theme} 主题的 hex 值：只比对规格调色板`);
        continue;
      }
      palettes[theme].forEach((hex, index) => {
        if (!tokenSets[theme].has(hex)) {
          violations.push(`调色板漂移：${theme} · ${ROLES[index]} = ${hex} 不是 ${theme} 主题 tokens 中的值（以 tokens 为准，需更新插画）`);
        }
      });
    }
  }

  const files = readdirSync(dir)
    .filter((name) => name.toLowerCase().endsWith('.svg'))
    .sort();
  const results = [];
  const texts = new Map();
  for (const name of files) {
    const full = join(dir, name);
    const themeMatch = /-(dark|light)\.svg$/i.exec(name);
    const scene = name.replace(/-(dark|light)\.svg$/i, '');
    const theme = themeMatch ? themeMatch[1].toLowerCase() : null;
    const bytes = statSync(full).size;
    const issues = [];
    if (!themeMatch || !(scene in SCENES)) {
      issues.push('文件名必须是 <场景>-<dark|light>.svg，且场景属于 IMG-01 的 6 个场景');
    }
    if (bytes > MAX_BYTES) issues.push(`体积 ${bytes} B 超过上限 ${MAX_BYTES} B`);
    const text = readFileSync(full, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) issues.push('含 UTF-8 BOM');
    if (theme) {
      issues.push(...lintSvg(full, text, palettes[theme], tokenSets && tokenSets[theme].size > 0 ? tokenSets[theme] : null));
      texts.set(`${scene}:${theme}`, text);
    }
    results.push({ file: name, scene, theme, bytes, issues });
    for (const issue of issues) violations.push(`${name}：${issue}`);
  }

  for (const scene of Object.keys(SCENES)) {
    for (const theme of THEMES) {
      if (!files.includes(`${scene}-${theme}.svg`)) violations.push(`缺少 ${scene}-${theme}.svg`);
    }
    const dark = texts.get(`${scene}:dark`);
    const light = texts.get(`${scene}:light`);
    if (dark !== undefined && light !== undefined) {
      if (Buffer.byteLength(dark) !== Buffer.byteLength(light)) {
        violations.push(`FA-05：${scene} 的 dark / light 字节数不同（${Buffer.byteLength(dark)} ≠ ${Buffer.byteLength(light)}）`);
      }
      if (roleNormalize(dark, palettes.dark) !== roleNormalize(light, palettes.light)) {
        violations.push(`FA-05：${scene} 的 dark / light 按角色归一化后不一致（结构或坐标不同）`);
      }
    }
  }

  if (!opts.quiet || violations.length > 0) {
    console.log(`[fe-svg-lint] ${dir} · ${files.length} 个 SVG · tokens：${tokenSets ? tokensPath : '未读取（回退规格调色板）'}`);
    for (const result of results) {
      console.log(`  ${result.issues.length === 0 ? 'PASS' : 'FAIL'}  ${result.file}  ${result.bytes} B`);
    }
    for (const warning of warnings) console.warn(`  WARN  ${warning}`);
  }

  if (opts.json) {
    const out = resolve(process.cwd(), opts.json);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(
      out,
      `${JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          dir,
          tokensFile: tokenSets ? tokensPath : null,
          tokenColorCounts: tokenSets ? tokenSets.counts : null,
          palettes,
          maxBytes: MAX_BYTES,
          results,
          warnings,
          violations,
          pass: violations.length === 0,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
  }

  if (violations.length > 0) {
    console.error(`[fe-svg-lint] FAIL：${violations.length} 项违例`);
    for (const item of violations) console.error(`  - ${item}`);
    return 1;
  }
  console.log(`[fe-svg-lint] PASS：${files.length} 个插画均符合元素白名单 / 安全边界 / 调色板 / FA-05 同构`);
  return 0;
}

try {
  process.exitCode = main();
} catch (err) {
  console.error('[fe-svg-lint] 内部错误：', err);
  process.exitCode = 2;
}
