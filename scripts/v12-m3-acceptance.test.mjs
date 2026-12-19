import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkReport } from './v12-m3-acceptance.mjs';

const script = fileURLToPath(new URL('./v12-m3-acceptance.mjs', import.meta.url));
const commit = 'aB12'.repeat(10);
const digest = '34Cd'.repeat(16);
const real = '真实进程：Windows 50 次<br>真实进程：macOS 50 次<br>真实进程：Linux 50 次';
const fake = '替身：FakeProcessLauncher 50 次';
const rows = Array.from({ length: 17 }, (_, index) => {
  const id = `V3-${String(index + 1).padStart(2, '0')}`;
  if (id === 'V3-12') return '| V3-12 | O-02 | CI | Linux | 待验 | - | 待 G3-3 | - |';
  const evidence = id === 'V3-04' ? `${fake}<br>${real}` : 'cargo test';
  return `| ${id} | INV | 接线级 | 三平台 | ${evidence} | ${commit} | 通过 | ${digest} |`;
});
const ac = `## AC 真机证据

| 编号 | 对应 | 层级 | 证据 |
| --- | --- | --- | --- |
| AC-1 | V3-01 | CI | 三平台 |
| AC-1 | V3-02 | 真机 | 投影对拍 |
| AC-2 | V3-05 | 实测床 | Linux Strong + Standard |
| AC-3 | V3-07 | 真机 | 两种切流各 20 个样本 |`;

const valid = `# M3 验收
## V3

| 编号 | 对应 | 层级 | 平台 | 命令 | 提交 | 结果 | 证据 SHA-256 |
| --- | --- | --- | --- | --- | --- | --- | --- |
${rows.join('\n')}

${ac}

## 真机总清单交接
`;

function rejects(before, after, diagnostic) {
  const changed = valid.replace(before, after);
  assert.notEqual(changed, valid);
  assert.match(checkReport(changed).join('\n'), diagnostic);
}

test('complete stage report passes with separate evidence and mixed AC tiers', () => {
  assert.deepEqual(checkReport(valid), []);
  const grouped = valid.replace(real, '真实进程：Windows / macOS / Linux 各 50 次')
    .replace('接线级', '库级').replaceAll('\n', '\r\n');
  assert.deepEqual(checkReport(grouped), []);
});

test('rejects missing, duplicate and out-of-range V3 IDs even with 17 rows', () => {
  rejects(rows[16], '', /V3-17/);
  rejects('V3-17', 'V3-16', /V3-16/);
  rejects(rows[16], `${rows[16]}\n${rows[16]}`, /V3-17/);
  rejects(rows[16], `${rows[16]}\n${rows[16].replace('17', '18')}`, /V3-18/);
  rejects('V3-01', 'V3-00', /V3-00/);
  rejects(rows[16], `${rows[16]}\n${rows[16].replace('V3-17', 'other')}`, /other/);
  rejects('提交 | 结果', '提交结果 |', /V3/);
});

test('validates the tier on every row including V3-12', () => {
  rejects('接线级', '自动化', /V3-01.*层级/);
  rejects('O-02 | CI', 'O-02 | 待定', /V3-12.*层级/);
});

test('validates the exact commit, SHA-256 and result columns', () => {
  rejects(commit, commit.slice(1), /V3-01.*提交/);
  rejects(commit, 'g'.repeat(40), /V3-01.*提交/);
  rejects(digest, digest + '0', /V3-01.*SHA-256/);
  rejects(digest, 'z'.repeat(64), /V3-01.*SHA-256/);
  rejects('通过', '未通过', /V3-01.*结果/);
});

test('V3-12 cannot pass early, even with well-formed hashes', () => {
  rejects('- | 待 G3-3 | -', `${commit} | 通过 | ${digest}`, /V3-12.*待 G3-3/);
  rejects('待 G3-3', '待验', /V3-12.*待 G3-3/);
});

test('V3-04 separates fake from real process evidence for all three platforms', () => {
  rejects(real, '', /V3-04.*真实进程/);
  rejects(fake, '', /V3-04.*替身/);
  rejects(`${fake}<br>${real}`, '替身与真实进程：Windows / macOS / Linux 各 50 次', /V3-04/);
  rejects('真实进程：macOS', '替身：macOS', /V3-04.*macOS/);
  rejects('Linux 50 次', 'Linux 49 次', /V3-04.*Linux/);
  rejects('Linux 50 次', 'Linux -50 次', /V3-04.*Linux/);
  rejects('真实进程：Linux', '真实进程：FakeProcessLauncher Linux', /V3-04.*Linux/);
  rejects('Windows 50 次', 'Linux 50 次', /V3-04.*Windows/);
});

test('each AC needs a physical or testbed tier in the AC table, not in prose or another section', () => {
  rejects('V3-02 | 真机', 'V3-02 | 库级', /AC-1/);
  rejects('实测床 | Linux', 'CI | 实测床 Linux', /AC-2/);
  rejects('AC-3 | V3-07', 'AC-30 | V3-07', /AC-3/);
  rejects('两种切流各 20 个样本', '', /AC-3/);
  rejects('AC-3 | V3-07 | 真机', 'AC-3 | V3-07 | 非真机', /AC-3/);
  rejects(ac, ac.replace('AC-3 | V3-07 | 真机', 'AC-3 | V3-07 | CI') +
    '\n\n## 真机总清单交接\n\n' + ac.slice(ac.indexOf('|')), /AC-3/);
  rejects('## AC 真机证据', '## 真机总清单交接', /AC-1/);
  rejects(ac, `<!--\n${ac}\n-->`, /AC-2/);
  rejects(ac, `~~~md\n${ac}\n~~~`, /AC-3/);
});

test('CLI prints help, rejects malformed arguments and fails on missing input', () => {
  const cli = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  const help = cli('--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--check.*--report/);
  for (const args of [[], ['--report', 'x'], ['--check', '--report'], ['--check', '--unknown']]) {
    assert.equal(cli(...args).status, 2);
  }
  assert.equal(cli('--check', '--report', 'missing-m3-report.md').status, 1);
});
