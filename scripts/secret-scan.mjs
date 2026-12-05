import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const files = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
  cwd: root,
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
});

const rules = [
  ['provider credential', /\b(?:sk-[A-Za-z0-9_-]{16,}|(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}|AIza[A-Za-z0-9_-]{28,}|(?:AKIA|ASIA)[A-Z0-9]{16})\b/u],
  ['bearer credential', /\bBearer[ \t]+[A-Za-z0-9._~+/-]{16,}=*/iu],
  ['PEM private key', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[ \t]*(?:\r?\n|\\(?:r\\)?n)[ \t]*[A-Za-z0-9+/=]{8,}/u],
  ['user home path', /(?:[a-z]:[\\/]+Users[\\/]+|(?:^|[\s"'=(\x60])\/(?:Users|home)\/)[^\s/\\<>"'\x60]+/imu],
  ['URL with credentials', /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@[^/\s]+/iu],
];

const assignment = /(?:^|[^\w.-])["']?([A-Za-z_][A-Za-z0-9_.-]*)["']?[ \t]*([=:])[ \t]*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s,;&|"'<>]+))/gu;
const sensitive = /(?:api[_-]?key|access[_-]?key(?:[_-]?id)?|token|secret|password|passwd|private[_-]?key|database[_-]?url|connection[_-]?string)$/iu;
const envFile = /(?:^|\/)(?:\.env(?:\.[^/]+)?|[^/]+\.(?:env|properties|toml|ya?ml|json|ps1|sh|cmd|bat))$/iu;
const historicalDoc = /^docs\/V1\.0\//u;
const privateEndpoint = /(?:^|[^\d.])(?:(?:10|127)\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(?=:\d+|[/\s"'<>]|$)/u;
const decoder = new TextDecoder('utf-8', { fatal: true });

// Exact lines containing synthetic inputs to existing guards, tests and mocks.
const fixtures = new Map([
  ['crates/arr-drivers/src/guard.rs', [
    '3588051fe534ddcb13761cdd7aa576da40df8913d35eb22b64746532c520153b',
  ]],
  ['src-tauri/tests/fixtures/aliases/invalid.json', [
    '87536e53828fa13e17cbe114ef5c8c125d52ab3fa3e19370786c71d20aa856b1',
    '6fae41b920c39091e5b0b45f51623098123299cc97566e9f335b093fb9d0166e',
  ]],
  ['src-tauri/tests/m4_replay.rs', [
    'e53dcb21b6f1ae7afc5a0a0fef341804557ca61752b2b552cf9df1fb4dcbf366',
  ]],
  ['src/components/common/__tests__/error-boundary.test.tsx', [
    'ab7ac6bb1add84ccf1e601405becbb2545d6df46b0bb7be039ae28ecf02e1e3a',
  ]],
  ['src/components/common/__tests__/error-card.test.tsx', [
    '0b251ab94a3f1662644def858971397be6b7a254521def2f600db3079b323d1e',
    '14845d6dcb4b3f8e97e0e7dc16589af2f1d86e14e37a81e9d324165ad3b03b6f',
    '269a579fc6958c4c93f02a9c6a1fb6e03c7d93fcaaf41f92bf2cb550eef9c8b7',
    '15c6f67a5ded0e413b5f021841498e49f73c97a1be46f37b7a44e1f4320131f0',
    'b077be6b0731a87f8f20ff3750c9385c4386e3521a7cde77e58ba58cf7692cc3',
  ]],
  ['src/ipc/mock/m4Devices.ts', [
    '12133c0709a52fa2cca6d237eaba7be20e08be6e8fbd2de70c1b944e8fee85de',
  ]],
]);

function report(path, content, index, label) {
  const line = content.slice(0, index).split('\n').length;
  const approved = fixtures.get(path);
  if (approved) {
    const row = content.split(/\r?\n/u)[line - 1];
    if (approved.includes(createHash('sha256').update(row).digest('hex'))) return;
  }
  const display = path.includes('=') || rules.some(([, expression]) => expression.test(path))
    ? '[redacted filename]'
    : JSON.stringify(path);
  console.error('%s:%d: %s', display, line, label);
  process.exitCode = 1;
}

function scan(path, content) {
  for (const [label, expression] of rules) {
    for (const match of content.matchAll(new RegExp(expression.source, expression.flags + 'g'))) {
      report(path, content, match.index, label);
    }
  }

  if (historicalDoc.test(path)) {
    // Vite's public development endpoint is intentionally reproducible.
    const endpoint = privateEndpoint.exec(content.replaceAll('127.0.0.1:1420', 'localhost:1420'));
    if (endpoint) report(path, content, endpoint.index, 'private debug address');
  }

  for (const match of content.matchAll(assignment)) {
    const [, name, operator, doubleQuoted, singleQuoted, bare] = match;
    const value = doubleQuoted ?? singleQuoted ?? bare;
    const envStyle = operator === '=' && /^[A-Z][A-Z0-9_]+$/u.test(name);
    if (
      (envFile.test(path) || envStyle) &&
      sensitive.test(name) &&
      !/^(?:\$\S+|process\.env\.\w+|true|false|null|changeme|redacted|example)$/iu.test(value)
    ) {
      report(path, content, match.index, 'credential assignment');
    }
  }
}

if (files.error || files.status !== 0) {
  console.error('Could not enumerate the Git worktree.');
  process.exitCode = 1;
} else {
  let scanned = 0;
  for (const path of new Set(files.stdout.split('\0').filter(Boolean))) {
    const candidate = root + sep + path;
    try {
      const stat = lstatSync(candidate);
      if (stat.isSymbolicLink()) {
        scan(path, readlinkSync(candidate));
      } else if (stat.isFile()) {
        const location = relative(root, realpathSync(candidate));
        if (isAbsolute(location) || location === '..' || location.startsWith('..' + sep)) {
          report(path, '', 0, 'path outside the worktree');
          continue;
        }
        const bytes = readFileSync(candidate);
        if (!bytes.includes(0)) {
          let content;
          try {
            content = decoder.decode(bytes);
          } catch {
            continue;
          }
          scan(path, content);
          scanned += 1;
        }
      }
      scan(path, path);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      report(path, '', 0, 'unreadable worktree entry');
    }
  }
  if (!process.exitCode) console.info('Secret scan passed (%d UTF-8 files).', scanned);
}
