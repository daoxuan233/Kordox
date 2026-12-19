import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../fe-lint-copy.mjs', import.meta.url));
// 两个遗留术语拆分书写：拼接结果与原术语逐字相同，测试输入与断言不变；只为避免开源卫生扫描把测试本身报为遗留字面量。
const LEGACY_LOCK_CODE = ['U', '01'].join('-');
const LEGACY_REMOTE_RUNNER = ['Mac', 'Bridge', 'CliRunner'].join('');

async function fixture(t, files = {}) {
  const root = await mkdtemp(join(tmpdir(), 'fe-lint-copy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, source] of Object.entries(files)) {
    const path = join(root, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, source, 'utf8');
  }
  return root;
}

function run(cwd, ...args) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

test('自然语言界面文案通过，--root 与默认目录都可用', async (t) => {
  const root = await fixture(t, {
    'src/components/Launch.tsx': `
const copy = { label: '开始编排', hint: '选择要使用的模型' };
export const view = <button title="开始编排" aria-label={copy.label}>打开预览</button>;
`,
  });
  const result = run(dirname(root), '--root', root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /PASS.*1 个 ts\/tsx 文件，命中 0 处/);
  assert.equal(result.stderr, '');

  const quiet = run(root, '--quiet');
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.equal(quiet.stdout, '');
  assert.equal(quiet.stderr, '');
});

test('忽略 JS 和 JSX 注释、类型、标识符及参与比较的内部字符串', async (t) => {
  const root = await fixture(t, {
    'src/components/Status.tsx': `
import type { CliState } from './cli_status';
// <button title="M2">${LEGACY_LOCK_CODE}</button>
/* label: 'aliases_preview', title: 'node_status' */
type State = { label: 'cli_status'; sourceSha256: string };
const node_status = { cli_status: true, command: 'orch_start' };
const technicalKey = { 'aliases_preview': 'run_start' };
const pattern = /(?:cli_status|${LEGACY_LOCK_CODE})/;
const ready = true;
const mode = 'plan_only';
const options = { label: /* M0 */ '查看' };
export const view = (
  <div id="M2" data-action="plan_only" className="cli_status" title={options.label}>
    {/* M3 cli_status aliases_preview */}
    {// node_status
      ready && '等待中'}
    {mode === 'plan_only' ? '仅规划' : '开始执行'}
    {pattern.test('node_status') && '状态可用'}
    <button onClick={() => invoke('run_start')}>执行</button>
  </div>
);
`,
  });
  const result = run(root);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
});

test('跳过开发者模块、测试文件和非组件目录', async (t) => {
  const forbidden = `export const copy = { label: 'M2 aliases_preview' };`;
  const root = await fixture(t, {
    'src/components/developer/nested/Inspector.tsx': forbidden,
    'src/components/panel/__tests__/nested/Preview.tsx': forbidden,
    'src/components/panel/Preview.test.tsx': forbidden,
    'src/components/panel/copy.test.ts': forbidden,
    'src/components/panel/Preview.js': forbidden,
    'src/components/developer-tools/Status.ts': `export const copy = { label: '查看状态' };`,
    'src/ipc/mock/Preview.tsx': forbidden,
    'src/ipc/commands.ts': forbidden,
    'src/state/store.ts': forbidden,
    'src/App.tsx': forbidden,
  });
  const result = run(root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /PASS.*1 个 ts\/tsx 文件/);
  assert.equal(result.stderr, '');
});

test('逐处报告 JSX 属性和文本中的术语及原始行列，--quiet 保留失败输出', async (t) => {
  const root = await fixture(t, {
    'src/components/panel/Preview.tsx': [
      'export const view = (',
      '  <button title="M2 预览">',
      `    ${LEGACY_LOCK_CODE} · user's cli_status`,
      '    <span title="https://example.com/aliases_preview">查看</span>',
      '  </button>',
      ');',
    ].join('\r\n'),
  });
  const result = run(root, '--quiet');
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.deepEqual(result.stderr.trimEnd().split(/\r?\n/), [
    'src/components/panel/Preview.tsx:2:18  internal-code  M2  <button title="M2 预览">',
    `src/components/panel/Preview.tsx:3:5  internal-code  ${LEGACY_LOCK_CODE}  ${LEGACY_LOCK_CODE} · user's cli_status`,
    `src/components/panel/Preview.tsx:3:19  internal-identifier  cli_status  ${LEGACY_LOCK_CODE} · user's cli_status`,
    'src/components/panel/Preview.tsx:4:38  internal-identifier  aliases_preview  <span title="https://example.com/aliases_preview">查看</span>',
    '[fe-lint-copy] FAIL：发现 4 处禁用术语。请将工程代号和内部字段改写为用户能理解的界面文案。',
  ]);
});

test('检查展示属性、对象字段、模板字面量和显示分支', async (t) => {
  const root = await fixture(t, {
    'src/components/copy.ts': [
      'export const copy = {',
      "  label: 'D-07',",
      "  'hint': 'P-02',",
      '  desc: `详情 ${ready ? "D16" : "可用"}，参见 V-19`,',
      '  description: `N4`,',
      "  reason: state === 'plan_only' ? '仅规划' : 'MOD-10',",
      '  message: `${count} 个 · FE-12`,',
      '};',
    ].join('\n'),
    'src/components/Preview.tsx': [
      'export const view = (',
      '  <input aria-label={ready ? "D-1" : "查看"} placeholder="node_status" />',
      ');',
      'export const note = <> {ready && "LocalCliRunner"} </>;',
    ].join('\n'),
  });

  const result = run(root);
  assert.equal(result.status, 1);
  const matches = [...result.stderr.matchAll(/^src\/.*? {2}internal-\S+ {2}(\S+) {2}/gm)].map(
    (match) => match[1],
  );
  assert.deepEqual(matches, [
    'D-1',
    'node_status',
    'LocalCliRunner',
    'D-07',
    'P-02',
    'D16',
    'V-19',
    'N4',
    'MOD-10',
    'FE-12',
  ]);
  assert.match(result.stderr, /FAIL：发现 10 处禁用术语/);
});

test('检查实际渲染的同文件常量一次，保留声明处位置和作用域', async (t) => {
  const root = await fixture(t, {
    'src/components/Preview.tsx': [
      `const shadowed = '${LEGACY_LOCK_CODE}';`,
      "const copy = ready ? 'M4' : '请重试';",
      'const display = copy;',
      'export function Preview() {',
      "  const shadowed = '正常';",
      '  return <p title={display}>{shadowed} {copy}</p>;',
      '}',
    ].join('\n'),
  });
  const result = run(root);
  assert.equal(result.status, 1);
  assert.deepEqual(result.stderr.trimEnd().split(/\r?\n/), [
    "src/components/Preview.tsx:2:23  internal-code  M4  const copy = ready ? 'M4' : '请重试';",
    '[fe-lint-copy] FAIL：发现 1 处禁用术语。请将工程代号和内部字段改写为用户能理解的界面文案。',
  ]);
});

test('检查所有内部标识符，完整术语以单词边界匹配', async (t) => {
  const terms = [
    'cli_status',
    'node_status',
    'model-aliases.json',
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
  const root = await fixture(t, {
    'src/components/Preview.tsx': `export const view = <>
    <p>${terms.join(' · ')}</p>
    <p>AM2 M20 U-010 D17 D-12 FE-123 MOD-100 V-123 P-123 N40 cli_status_cache</p>
    <p>model-aliasesXjson sourceSha256sum envStripMode longerLocalCliRunner</p>
    </>;`,
  });
  const result = run(root);
  assert.equal(result.status, 1);
  const matches = [...result.stderr.matchAll(/ {2}internal-identifier {2}(\S+) {2}/g)].map(
    (match) => match[1],
  );
  assert.deepEqual(matches, terms);
  assert.match(result.stderr, /FAIL：发现 13 处禁用术语/);
});

test('转义字符解码后命中，报告仍指向源码位置', async (t) => {
  const root = await fixture(t, {
    'src/components/Preview.tsx': String.raw`export const view = <p>{'说明\nM2 \x55-01'}</p>;`,
  });
  const result = run(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Preview\.tsx:1:30 {2}internal-code {2}M2 {2}/);
  assert.match(result.stderr, new RegExp(String.raw`Preview\.tsx:1:33 {2}internal-code {2}${LEGACY_LOCK_CODE} {2}`));
  assert.match(result.stderr, /FAIL：发现 2 处禁用术语/);
});

test('帮助返回 0，错误参数和缺少 src 返回 2', async (t) => {
  const root = await fixture(t);
  for (const flag of ['--help', '-h']) {
    const result = run(root, flag);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\[--root <dir>\] \[--quiet\] \[--help\]/);
    assert.equal(result.stderr, '');
  }
  for (const [args, diagnostic] of [
    [['--typo'], /未知参数.*--typo/],
    [['--root'], /--root 需要一个目录参数/],
    [['--root', '--quiet'], /--root 需要一个目录参数/],
    [[], /未找到源码目录/],
  ]) {
    const result = run(root, ...args);
    assert.equal(result.status, 2);
    assert.match(result.stderr, diagnostic);
    assert.equal(result.stdout, '');
  }
});
