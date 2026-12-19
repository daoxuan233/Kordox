#!/usr/bin/env node
// M3-Q01: check the stage report only. V3-12 belongs to the later G3-3 gate.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TAG = '[v12-m3-acceptance]';
const REPORT = new URL('../docs/V1.2/m3/acceptance-report.md', import.meta.url);
const USAGE = `Usage: node scripts/v12-m3-acceptance.mjs --check [--report <path>]
       node scripts/v12-m3-acceptance.mjs --help

Default: docs/V1.2/m3/acceptance-report.md
V3: 编号 | 对应 | 层级 | 平台 | 命令 | 提交 | 结果 | 证据 SHA-256
V3-04: 替身：FakeProcessLauncher 50 次<br>真实进程：Windows / macOS / Linux 各 50 次
AC: under "## AC 真机证据", use 编号 | 对应 | 层级 | 证据.
Exit codes: 0 pass, 1 missing or invalid report, 2 usage error.`;

const V3 = Array.from({ length: 17 }, (_, i) => `V3-${String(i + 1).padStart(2, '0')}`);
const V3_HEADER = '编号|对应|层级|平台|命令|提交|结果|证据SHA-256';
const ACS = ['AC-1', 'AC-2', 'AC-3'];
const TIERS = new Set(['库级', '接线级', 'CI', '实测床', '真机']);
const HEX40 = /^[0-9a-f]{40}$/i;
const HEX64 = /^[0-9a-f]{64}$/i;

function cells(line) {
  return line.replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((cell) =>
    cell.trim().replace(/^(`|\*\*)(.+)\1$/, '$2').trim());
}

// Only count Markdown table records, never prose, comments or fenced examples.
function* records(markdown) {
  let acLevel = 0;
  let header;
  let fence;
  const lines = markdown.replace(/<!--[\s\S]*?(?:-->|$)/g, '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (fence) {
      if (fence.test(line)) fence = null;
      continue;
    }
    const block = /^(`{3,}|~{3,})/.exec(line);
    if (block) {
      fence = new RegExp(`^${block[1][0]}{${block[1].length},}$`);
      header = null;
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      if (level <= acLevel) acLevel = 0;
      if (!acLevel && /^(?:[§\d.、]+\s*)?AC\b/i.test(heading[2])) acLevel = level;
      header = null;
    } else if (!line.includes('|')) {
      header = null;
    } else if (!header) {
      const separator = cells((lines[i + 1] ?? '').trim());
      const columns = cells(line);
      if (separator.length === columns.length && separator.every((cell) => /^:?-+:?$/.test(cell))) {
        header = columns;
        i++;
      }
    } else {
      yield { header, row: cells(line), inAC: acLevel > 0 };
    }
  }
}

function checkProcesses(row, errors) {
  const entries = row.slice(1, 5).flatMap((value) => value.split(/<br\s*\/?>|[;；]/i))
    .map((value) => value.trim());
  const fake = entries.some((value) => /^替身(?:证据)?[：:\s]+\S/.test(value) && !value.includes('真实进程'));
  if (!fake) errors.push('V3-04: 缺少独立替身证据');

  const verified = new Set();
  for (const entry of entries) {
    if (!/^真实进程(?:证据)?[：:\s]/.test(entry) || /替身|FakeProcessLauncher/i.test(entry)) continue;
    // A shared count must be explicitly per platform, not a three-platform total.
    const group = /((?:\b(?:Windows|macOS|Linux)\b[\s/、,，]*)+)各\s*(\d+)\s*次/i.exec(entry);
    if (group && Number(group[2]) >= 50) {
      for (const name of group[1].match(/[a-z]+/gi)) verified.add(name.toLowerCase());
    }
    const individual = /\b(Windows|macOS|Linux)\b[\s:：]*(?:(\d+)\s*次|×\s*(\d+)\b)/gi;
    for (const [, name, times, multiplier] of entry.matchAll(individual)) {
      if (Number(times ?? multiplier) >= 50) verified.add(name.toLowerCase());
    }
  }
  for (const name of ['Windows', 'macOS', 'Linux']) {
    if (!verified.has(name.toLowerCase())) errors.push(`V3-04: 缺少真实进程证据 (${name} ≥ 50 次)`);
  }
}

export function checkReport(markdown) {
  const errors = [];
  const seen = new Set();
  const physical = new Set();
  for (const { header, row, inAC } of records(markdown)) {
    const [id, , tier, , , commit, result, digest] = row;
    if (inAC && ACS.includes(id) && row.length === header.length) {
      const level = row[header.indexOf('层级')];
      const evidence = row[header.indexOf('证据')];
      if (['实测床', '真机'].includes(level) && evidence && evidence !== '-') physical.add(id);
    }
    const v3Table = header.join('|').replaceAll(' ', '') === V3_HEADER;
    if (!v3Table && !id.startsWith('V3-')) continue;
    if (!V3.includes(id)) errors.push(`${id}: 无效编号`);
    if (seen.has(id)) errors.push(`${id}: 重复行`);
    seen.add(id);
    if (!v3Table || row.length !== header.length) {
      errors.push(`${id}: V3 表列不符合规格`);
      continue;
    }
    if (!TIERS.has(tier)) errors.push(`${id}: 层级无效`);
    const pending = id === 'V3-12';
    const expected = pending ? '待 G3-3' : '通过';
    if (result !== expected) errors.push(`${id}: 结果必须为“${expected}”`);
    if (!pending) {
      if (!HEX40.test(commit)) errors.push(`${id}: 提交必须为 40 位十六进制`);
      if (!HEX64.test(digest)) errors.push(`${id}: 证据 SHA-256 必须为 64 位十六进制`);
    }
    if (id === 'V3-04') checkProcesses(row, errors);
  }
  for (const id of V3) if (!seen.has(id)) errors.push(`${id}: 缺行`);
  for (const id of ACS) if (!physical.has(id)) errors.push(`${id}: 缺少实测床或真机证据`);
  return errors;
}

function main(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log(USAGE);
    return 0;
  }
  const reportArg = args.length === 3 && args[1] === '--report' && args[2].trim() && !args[2].startsWith('--');
  if (args[0] !== '--check' || (args.length !== 1 && !reportArg)) {
    console.error(USAGE);
    return 2;
  }
  let report;
  try {
    report = readFileSync(args[2] ?? REPORT, 'utf8');
  } catch (error) {
    console.error(TAG, 'Cannot read acceptance report:', error.code);
    return 1;
  }
  const errors = checkReport(report);
  for (const error of errors) console.error(TAG, error);
  if (errors.length) return 1;
  console.log(TAG, '17 V3 rows verified (V3-12 pending G3-3); AC-1..AC-3 evidence present.');
  return 0;
}

if (import.meta.main ?? (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
