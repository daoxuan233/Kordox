// @vitest-environment node
// 组件之外的界面文案（scripts/fe-lint-copy.mjs 只扫 src/components/**）：
// - 文案源文件（sw.ts 推送标题、router.ts 页面标题、errors.ts 动作文案、main.tsx、config.ts）的全部字符串字面量；
// - 其余非组件源码中 title / message / label 等文案字段；
// - fixtures 中会被演示界面展示的字符串值（全部 11 份 fixtures/demo-*.ts：展示文案字段须为中文且零命中；
//   协议枚举、ID、路径、URL、摘要等线数据键精准跳过，由屏组件映射为中文后展示）；
//   index.html 的 <title>；manifest 的 name / short_name / description。
// 规则与 fe-lint-copy 同表（工程代号、内部标识符整词匹配；两个遗留术语按片段拼接）。

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import * as demoBoundary from '../../fixtures/demo-boundary';
import * as demoCompose from '../../fixtures/demo-compose';
import * as demoDecision from '../../fixtures/demo-decision';
import * as demoDiff from '../../fixtures/demo-diff';
import * as demoEvidence from '../../fixtures/demo-evidence';
import * as demoHello from '../../fixtures/demo-hello';
import * as demoInbox from '../../fixtures/demo-inbox';
import * as demoPair from '../../fixtures/demo-pair';
import * as demoResume from '../../fixtures/demo-resume';
import * as demoSession from '../../fixtures/demo-session';
import * as demoSign from '../../fixtures/demo-sign';
import { ROUTES } from '../../src/app/router';
import { DESKTOP_ONLY_MESSAGE } from '../../src/ccp/errors';
import { renderPushNotification } from '../../src/sw';

const COMPANION = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const LEGACY_LOCK_CODE = ['U', '01'].join('-');
const LEGACY_REMOTE_RUNNER = ['Mac', 'Bridge', 'CliRunner'].join('');
const INTERNAL_CODES = ['M[0-9]', LEGACY_LOCK_CODE, 'D-?0?[0-9]', 'D16', 'FE-[0-9]{2}', 'MOD-[0-9]{2}', 'V-[0-9]{2}', 'P-[0-9]{2}', 'N4'];
const INTERNAL_IDENTIFIERS = [
  'cli_status',
  'node_status',
  String.raw`model-aliases\.json`,
  'sourceSha256',
  'envStrip',
  'maxPromptBytes',
  'aliases_preview',
  'LocalCliRunner',
  LEGACY_REMOTE_RUNNER,
  'remote_iso_gc',
  'orch_start',
  'run_start',
  'plan_only',
];
const wholeWords = (fragments: readonly string[]): RegExp => new RegExp(String.raw`\b(${fragments.join('|')})\b`, 'g');
const RULES = [
  { id: 'internal-code', re: wholeWords(INTERNAL_CODES) },
  { id: 'internal-identifier', re: wholeWords(INTERNAL_IDENTIFIERS) },
];
const COPY_FIELDS = new Set([
  'title',
  'aria-label',
  'aria-description',
  'aria-valuetext',
  'placeholder',
  'alt',
  'label',
  'hint',
  'desc',
  'description',
  'reason',
  'message',
  'children',
  'text',
  'where',
]);

function violations(text: string): string[] {
  return RULES.flatMap(({ id, re }) => [...text.matchAll(re)].map((match) => `${id}:${match[0]}`));
}

interface CopyString {
  readonly where: string;
  readonly text: string;
}

function parse(file: string): ts.SourceFile {
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ES2022, true, kind);
}

function rel(file: string): string {
  return relative(COMPANION, file).split(sep).join('/');
}

function stringPieces(node: ts.Node): string[] {
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isTemplateExpression(node)) return [node.head.text, ...node.templateSpans.map((span) => span.literal.text)];
  return [];
}

/** 文件中的全部字符串字面量与模板片段（import 说明符除外）。 */
function allStrings(file: string): CopyString[] {
  const source = parse(file);
  const out: CopyString[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    for (const text of stringPieces(node)) {
      out.push({ where: `${rel(file)}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`, text });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/** 去掉括号、as / satisfies / ! / <T> 等外层包装（等价于编译器内部的 skipOuterExpressions）。 */
function unwrap(node: ts.Expression): ts.Expression {
  let expr = node;
  while (
    ts.isParenthesizedExpression(expr) ||
    ts.isAsExpression(expr) ||
    ts.isSatisfiesExpression(expr) ||
    ts.isNonNullExpression(expr) ||
    ts.isTypeAssertionExpression(expr)
  ) {
    expr = expr.expression;
  }
  return expr;
}

/** 文案字段（title / message / label …）上的字符串，含条件与拼接分支。 */
function copyFieldStrings(file: string): CopyString[] {
  const source = parse(file);
  const out: CopyString[] = [];
  const collect = (node: ts.Expression): void => {
    const expr = unwrap(node);
    for (const text of stringPieces(expr)) {
      out.push({ where: `${rel(file)}:${source.getLineAndCharacterOfPosition(expr.getStart(source)).line + 1}`, text });
    }
    if (ts.isConditionalExpression(expr)) {
      collect(expr.whenTrue);
      collect(expr.whenFalse);
    } else if (ts.isBinaryExpression(expr)) {
      collect(expr.left);
      collect(expr.right);
    } else if (ts.isArrayLiteralExpression(expr)) {
      for (const element of expr.elements) collect(ts.isSpreadElement(element) ? element.expression : element);
    }
  };
  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyAssignment(node) &&
      (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) &&
      COPY_FIELDS.has(node.name.text)
    ) {
      collect(node.initializer);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(path));
    else if (/\.tsx?$/.test(entry.name)) out.push(path);
  }
  return out.sort();
}

function stringValues(value: unknown, path = '$'): CopyString[] {
  if (typeof value === 'string') return [{ where: path, text: value }];
  if (Array.isArray(value)) return value.flatMap((item, index) => stringValues(item, `${path}[${index}]`));
  if (typeof value === 'object' && value !== null) {
    return Object.entries(value).flatMap(([key, member]) => stringValues(member, `${path}.${key}`));
  }
  return [];
}

function expectClean(strings: readonly CopyString[]): void {
  const hits = strings.flatMap(({ where, text }) => violations(text).map((hit) => `${where}  ${hit}  ${text}`));
  expect(hits).toEqual([]);
}

const COPY_SOURCES = ['src/sw.ts', 'src/app/router.ts', 'src/ccp/errors.ts', 'src/main.tsx', 'src/app/config.ts'];
const CJK = /[一-鿿]/;

// ── fixtures/demo-*.ts 展示文案 ──

/** 全部 11 份演示夹具（文件名 → 模块命名空间）；与磁盘上的 fixtures/demo-*.ts 逐一对齐。 */
const FIXTURES: Readonly<Record<string, object>> = {
  'demo-boundary': demoBoundary,
  'demo-compose': demoCompose,
  'demo-decision': demoDecision,
  'demo-diff': demoDiff,
  'demo-evidence': demoEvidence,
  'demo-hello': demoHello,
  'demo-inbox': demoInbox,
  'demo-pair': demoPair,
  'demo-resume': demoResume,
  'demo-session': demoSession,
  'demo-sign': demoSign,
};

/**
 * 线协议键：取值是协议枚举（mode: 'sandbox_write'、actorChannel: 'desktop' …）、ID、路径、URL、摘要或密码学材料，
 * 由屏组件映射为自然中文后再展示，不按文案检查（§4.4「协议枚举值属线数据」）。
 */
const WIRE_KEYS = new Set([
  'mode',
  'action',
  'method',
  'kind',
  'segment',
  'tier',
  'tierMax',
  'opens',
  'verdict',
  'choice',
  'independence',
  'reason',
  'state',
  'targetState',
  'expectedTargetState',
  'actorChannel',
  'actorPath',
  'proto',
  'grants',
  'scopes',
  'budgetField',
  'id',
  'path',
  'paths',
  'refs',
  'url',
  'rpId',
  'digest',
  'nonce',
  'sig',
]);
/** ID / 摘要 / 提交哈希 / 十六进制 / 幂等键类字段（sessionId、outputsDigest、targetHead、handshakeHashHex、idempotencyKey …）。 */
const WIRE_KEY_SUFFIX = /(?:Id|Digest|Head|Hex|Key)$/;
/** 线数据取值一律是不含空白与中文的 ASCII 记号；含中文或空白的值即便挂在线协议键下也照样检查。 */
const WIRE_ATOM = /^[\x21-\x7e]+$/;
/** 展示文案字段：取值必须是自然中文。 */
const CHINESE_COPY_KEYS = new Set([
  'title',
  'question',
  'detail',
  'lastStep',
  'label',
  'remaining',
  'prompt',
  'isolation',
]);

interface FixtureString extends CopyString {
  readonly key: string;
}

/** 递归取出全部字符串叶子；数组元素沿用所在字段的键名（refs[0] 的键仍是 refs）。 */
function fixtureStrings(value: unknown, where: string, key: string): FixtureString[] {
  if (typeof value === 'string') return [{ where, text: value, key }];
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => fixtureStrings(item, `${where}[${index}]`, key));
  }
  if (typeof value === 'object' && value !== null) {
    return Object.entries(value).flatMap(([name, member]) =>
      fixtureStrings(member, `${where}.${name}`, name),
    );
  }
  return [];
}

function isWireValue({ key, text }: FixtureString): boolean {
  return (WIRE_KEYS.has(key) || WIRE_KEY_SUFFIX.test(key)) && WIRE_ATOM.test(text);
}

/** 一个夹具模块中会被演示界面展示的字符串（已剔除线数据）。 */
function fixtureCopy(name: string, module: object): FixtureString[] {
  return Object.entries(module)
    .flatMap(([exportName, value]) =>
      fixtureStrings(value, `fixtures/${name}.ts:${exportName}`, exportName),
    )
    .filter((entry) => !isWireValue(entry));
}

describe('rule table', () => {
  it('flags engineering codes and internal identifiers as whole words only', () => {
    expect(violations('M2 阶段')).toEqual(['internal-code:M2']);
    expect(violations(`${LEGACY_LOCK_CODE} 锁`)).toEqual([`internal-code:${LEGACY_LOCK_CODE}`]);
    expect(violations('调用 run_start 失败')).toEqual(['internal-identifier:run_start']);
    expect(violations(LEGACY_REMOTE_RUNNER)).toEqual([`internal-identifier:${LEGACY_REMOTE_RUNNER}`]);
    expect(violations('P-256 签名 · SHA-256 · demo-phone-1')).toEqual([]);
  });
});

describe('copy-bearing source files', () => {
  it.each(COPY_SOURCES)('%s contains no engineering codes or internal identifiers', (file) => {
    const strings = allStrings(join(COMPANION, file));
    expect(strings.length).toBeGreaterThan(0);
    expectClean(strings);
  });

  it('copy fields in every other non-component source file are clean', () => {
    const files = walk(join(COMPANION, 'src')).filter((file) => {
      const path = rel(file);
      return !path.startsWith('src/components/') && !path.startsWith('src/ccp/bindings/') && !COPY_SOURCES.includes(path);
    });
    expect(files.length).toBeGreaterThan(10);
    expectClean(files.flatMap(copyFieldStrings));
  });
});

describe('user-visible strings outside components', () => {
  it('page titles are natural Chinese and routes use semantic slugs', () => {
    for (const route of ROUTES) {
      expect(route.id).toMatch(/^[a-z]+$/);
      expect(route.title).toMatch(CJK);
    }
    expectClean(ROUTES.map((route) => ({ where: `route:${route.id}`, text: route.title })));
  });

  it('push notifications and desktop-only actions read naturally', () => {
    // 非法载荷不弹通知（Phase 1 R2），因此只有规范计数通知一种标题。
    expect(renderPushNotification(null)).toBeNull();
    const titles = [renderPushNotification('{"n":3}')?.title ?? '', DESKTOP_ONLY_MESSAGE];
    for (const title of titles) expect(title).toMatch(CJK);
    expectClean(titles.map((text) => ({ where: 'runtime', text })));
  });

  it('fixture strings that the demo can display are clean', () => {
    const strings = [
      ...stringValues(demoHello.DEMO_HELLO, 'DEMO_HELLO'),
      ...stringValues(demoHello.DEMO_PATHS, 'DEMO_PATHS'),
    ];
    expect(strings.length).toBeGreaterThan(5);
    expectClean(strings);
  });

  it('covers every fixtures/demo-*.ts file', () => {
    const onDisk = readdirSync(join(COMPANION, 'fixtures'))
      .filter((file) => /^demo-.+\.ts$/.test(file))
      .map((file) => file.replace(/\.ts$/, ''))
      .sort();
    expect(onDisk).toHaveLength(11);
    expect(Object.keys(FIXTURES).sort()).toEqual(onDisk);
  });

  it('skips wire enums, IDs, paths and URLs but still checks display copy', () => {
    const sample = fixtureCopy('sample', {
      DRAFT: {
        mode: 'plan_only',
        runId: 'run-1',
        refs: ['a/b.ts'],
        actorChannel: 'desktop',
        url: 'wss://relay.example.com/v1',
      },
      VIEW: { title: '调用 plan_only 失败', state: '工作树干净', detail: 'M2 阶段' },
    });
    expect(sample.map((entry) => entry.key)).toEqual(['title', 'state', 'detail']);
    expect(sample.flatMap(({ text }) => violations(text))).toEqual([
      'internal-identifier:plan_only',
      'internal-code:M2',
    ]);
  });

  it.each(Object.entries(FIXTURES))(
    '%s: display copy is natural Chinese with no codes or internal identifiers',
    (name, module) => {
      const copy = fixtureCopy(name, module);
      expect(copy.length).toBeGreaterThan(0);
      expectClean(copy);
      const notChinese = copy
        .filter((entry) => CHINESE_COPY_KEYS.has(entry.key) && !CJK.test(entry.text))
        .map(({ where, text }) => `${where}  ${text}`);
      expect(notChinese).toEqual([]);
    },
  );

  it('the fixtures carry Chinese display copy across the decision, inbox, sign and resume flows', () => {
    const chinese = Object.entries(FIXTURES)
      .flatMap(([name, module]) => fixtureCopy(name, module))
      .filter((entry) => CHINESE_COPY_KEYS.has(entry.key));
    expect(chinese.length).toBeGreaterThan(30);
    const flows = [
      'demo-boundary',
      'demo-compose',
      'demo-decision',
      'demo-evidence',
      'demo-inbox',
      'demo-resume',
      'demo-sign',
    ];
    for (const name of flows) {
      expect(chinese.some((entry) => entry.where.startsWith(`fixtures/${name}.ts:`)), name).toBe(true);
    }
  });

  it('index.html <title> and the web manifest copy are clean', () => {
    const html = readFileSync(join(COMPANION, 'index.html'), 'utf8');
    const title = /<title>([^<]*)<\/title>/.exec(html)?.[1] ?? '';
    expect(title).toMatch(CJK);
    expect(html).toMatch(/<html lang="zh-CN">/);
    const manifest = JSON.parse(readFileSync(join(COMPANION, 'public', 'manifest.webmanifest'), 'utf8')) as Record<
      string,
      unknown
    >;
    const copy = ['name', 'short_name', 'description'].map((key) => ({
      where: `manifest.${key}`,
      text: String(manifest[key] ?? ''),
    }));
    for (const entry of copy) expect(entry.text.length).toBeGreaterThan(0);
    expectClean([{ where: 'index.html <title>', text: title }, ...copy]);
  });
});
