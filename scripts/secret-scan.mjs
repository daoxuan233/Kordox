import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { isAbsolute, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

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
const shell = 'companion-shell/';
const gradleScript = /\.gradle(?:\.kts)?$/iu;
const jsSource = /\.(?:ts|tsx|js|mjs)$/iu;
const androidXml = /(?:^|\/)(?:AndroidManifest\.xml|res\/.*\.xml)$/iu;
const signingName = /(?:^|\.)(?:store[._-]?password|key[._-]?password)$/iu;
const jsCredential = /^(?:password|secret|api[_-]?key|token)$/iu;
export const forbiddenAndroidDependency = /(?:\bcom\.google\.(?:gms|firebase|android\.gms)\b|\bplay-services-)/iu;

function forbiddenTrackedFile(path) {
  return /^(?:google-services\.json|keystore\.properties|gradle-wrapper\.jar)$/iu.test(posix.basename(path)) ||
    /\.(?:keystore|jks|apk|aab)$/iu.test(path) ||
    path.toLowerCase() === 'companion-shell/android/local.properties';
}

// Tokenize strings before interpreting identifiers inside them; skip comments without losing line offsets.
const codeTokens = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\x60(?:\\[\s\S]|[^\x60\\])*\x60|[\w$]+|[^\s]/gu;
function codeString(token) {
  if (!/^['"\x60]/u.test(token ?? '') || token.length < 2 || token[0] !== token.at(-1)) return undefined;
  const delimiter = token.slice(0, 3) === token[0].repeat(3) && token.length >= 6 ? 3 : 1;
  return token.slice(delimiter, -delimiter);
}

const expressionOnly = /^\$\{[\s\S]*\}$/u;
const xmlLiteral = (value) => value?.trim() && !/^(?:@\+?[\w.:/-]+|\?[\w.:/-]+)$/u.test(value.trim());

function* codeFindings(content, gradle, checkDependencies) {
  const tokens = [...content.matchAll(codeTokens)].filter(([token]) => !/^\/[/*]/u.test(token));
  const blocks = [];
  for (let index = 0; index < tokens.length; index++) {
    const [token] = tokens[index];
    const { index: offset } = tokens[index];
    const next = tokens[index + 1]?.[0];
    const literal = codeString(token);
    if (checkDependencies && literal && forbiddenAndroidDependency.test(literal)) {
      yield [offset, 'forbidden Android dependency'];
    }
    if (token === '{') blocks.push(tokens[index - 1]?.[0]);
    if (token === '}') blocks.pop();
    // A JSX data-* attribute is not a JS credential key.
    if (!gradle && tokens[index - 1]?.[0] === '-') continue;
    const name = literal ?? token;
    const key = gradle
      ? signingName.test(name) || (/^password$/iu.test(name) && blocks.includes('signingConfigs'))
      : jsCredential.test(name) || (/^[A-Z][A-Z0-9_]+$/u.test(name) && sensitive.test(name));
    if (!key) continue;
    let operator = index + 1;
    if (!gradle && next === ']' && literal !== undefined && tokens[index - 1]?.[0] === '[') operator++;
    if (!gradle && next === ':' && ['const', 'let', 'var'].includes(tokens[index - 1]?.[0])) {
      // Skip a simple TypeScript annotation, including literal and union types.
      operator++;
      while (/^[\w$]+$|^[|&]$/u.test(tokens[operator]?.[0] ?? '') || codeString(tokens[operator]?.[0]) !== undefined) operator++;
    }
    const assignmentOperator = tokens[operator]?.[0];
    const assigned = ['=', ':'].includes(assignmentOperator) || (gradle && assignmentOperator === '(');
    const sourceValue = assigned ? tokens[operator + 1]?.[0] : gradle ? next : undefined;
    const value = codeString(sourceValue);
    if (!value?.trim()) continue;
    if (sourceValue.startsWith(gradle ? '"' : '\x60') && expressionOnly.test(value)) continue;
    if (!gradle) {
      if (['|', '&'].includes(tokens[operator + 2]?.[0])) continue; // TS literal union/intersection.
      // Labeled CSS custom properties are design tokens, not credentials.
      if (name === 'token' && /^--[a-z][\w-]*$/u.test(value) &&
        tokens[operator + 2]?.[0] === ',' && tokens[operator + 3]?.[0] === 'label') continue;
    }
    yield [offset, 'credential assignment'];
  }
}

function* xmlFindings(content) {
  const tags = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<([\w:.-]+)\b((?:"[^"]*"|'[^']*'|[^'">])*)>/gu;
  for (const tag of content.matchAll(tags)) {
    const [, element, text] = tag;
    if (!element) continue;
    const attrs = new Map([...text.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu)]
      .map(([, name, double, single]) => [name.split(':').at(-1).toLowerCase(), double ?? single]));
    for (const [name, value] of attrs) {
      if (sensitive.test(name) && xmlLiteral(value)) yield [tag.index, 'XML credential attribute'];
    }
    const name = attrs.get('name') ?? '';
    if (sensitive.test(name) && xmlLiteral(attrs.get('value'))) yield [tag.index, 'XML credential value'];
    if (element === 'string' && /password/iu.test(name) && !text.trimEnd().endsWith('/')) {
      const body = /^\s*([\s\S]*?)<\/string\s*>/u.exec(content.slice(tag.index + tag[0].length))?.[1]
        ?.replace(/<!--[\s\S]*?-->/gu, '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gu, '$1');
      if (xmlLiteral(body)) yield [tag.index, 'XML password resource'];
    }
  }
}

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
  ['src/components/run-insights/__tests__/run-insights-model.test.ts', [
    '35f1c6fcf35f65c11f099506018e692508bed22dd7641950caaaf18909d45fa4',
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

  // Keep offsets intact when removing assignment-looking comments.
  const spaces = (comment) => comment.replace(/[^\r\n]/gu, ' ');
  const assignments = jsSource.test(path) ? '' : gradleScript.test(path)
    ? content.replace(codeTokens, (token) => /^\/[/*]/u.test(token) ? spaces(token) : token)
    : /\.properties$/iu.test(path) ? content.replace(/^[ \t]*[#!][^\r\n]*/gmu, spaces) : content;
  for (const match of assignments.matchAll(assignment)) {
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
  if (gradleScript.test(path)) {
    for (const [offset, label] of codeFindings(content, true, path.startsWith(shell))) report(path, content, offset, label);
  } else if (androidXml.test(path)) {
    for (const [offset, label] of xmlFindings(content)) report(path, content, offset, label);
  } else if (jsSource.test(path)) {
    for (const [offset, label] of codeFindings(content, false, false)) report(path, content, offset, label);
  } else if (posix.basename(path) === 'gradle.properties') {
    for (const match of content.matchAll(/^[ \t]*([\w.-]+)[ \t]*[=:][ \t]*([^\r\n]*)/gmu)) {
      const [, name, value] = match;
      const raw = value.trim();
      if (signingName.test(name) && (codeString(raw) ?? raw).trim() && !expressionOnly.test(raw)) {
        report(path, content, match.index, 'Gradle signing credential');
      }
    }
  }
}

function main() {
  const { values } = parseArgs({ options: { root: { type: 'string', default: fileURLToPath(new URL('..', import.meta.url)) } } });
  const root = realpathSync(resolve(values.root));
  const list = (...args) => {
    const result = spawnSync('git', ['ls-files', '-z', ...args], {
      cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    });
    if (result.error || result.status !== 0) throw new Error('Could not enumerate the Git worktree.');
    return result.stdout.split('\0').filter(Boolean);
  };
  const tracked = list('--cached');
  for (const path of new Set(tracked)) {
    if (forbiddenTrackedFile(path)) report(path, '', 0, 'forbidden tracked Android file');
  }
  let scanned = 0;
  for (const path of new Set([...tracked, ...list('--others', '--exclude-standard')])) {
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

if (import.meta.main) {
  try { main(); }
  catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
