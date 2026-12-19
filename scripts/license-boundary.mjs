#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs, TextDecoder } from 'node:util';

const RULES = ['LB-1', 'LB-2', 'LB-3', 'LB-4', 'LB-5'];
const APACHE = 'Apache-2.0';
const FSL = 'FSL-1.1-ALv2';
const SKIP = new Set(['.git', 'node_modules', 'target']);
const SELF = new Set(['scripts/license-boundary.mjs', 'scripts/license-boundary.test.mjs']);
const JS_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']);
const UTF8 = new TextDecoder('utf-8', { fatal: true });
const slash = (path) => path.split(sep).join('/');
const area = (path, dir) => path === dir || path.startsWith(`${dir}/`);
const cross = (from, to) => area(from, 'relay') !== area(to, 'relay');
const issue = (rule, path, message) => ({ rule, path, message });
const file = (path) => lstatSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
const read = (path) => UTF8.decode(readFileSync(path));
const nameOf = (root, path) => slash(relative(root, path));

function* files(root, path = root) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info?.isFile()) yield nameOf(root, path);
  if (!info?.isDirectory()) return;
  for (const name of readdirSync(path).sort()) {
    if (!SKIP.has(name)) yield* files(root, join(path, name));
  }
}

function resolvedName(root, path) {
  const lexical = nameOf(root, path);
  if (area(lexical, 'relay') || area(lexical, 'crates') || area(lexical, 'companion')) return lexical;
  try { return nameOf(root, realpathSync.native(path)); }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return lexical;
    throw error;
  }
}

// Cargo owns full TOML validation. This reader only projects section names, keys,
// strings and collections needed for rules Cargo metadata cannot represent.
// eslint-disable-next-line no-control-regex -- C0 controls must not be grouped into bare tokens.
const TOML = /"""(?:\\[\s\S]|"{1,2}(?!")|[^"\\])*"""|'''[\s\S]*?'''|"(?:\\[^\r\n]|[^"\\\r\n])*"|'[^'\r\n]*'|#[^\r\n]*|\r?\n|[^\S\r\n]+|[[\]{},.=]|[^\s#[\]{},.='"\x00-\x1f]+|./gy;
const tomlString = (token) => token?.[0] === '"' || token?.[0] === "'";

function quotedToml(token) {
  if (token.startsWith("'''")) return token.slice(3, -3).replace(/^\r?\n/, '');
  if (token.startsWith("'")) return token.slice(1, -1);
  if (!token.startsWith('"""')) {
    return JSON.parse(token.replace(/\\U([\da-fA-F]{8})/g, (_, hex) => JSON.stringify(String.fromCodePoint(parseInt(hex, 16))).slice(1, -1)));
  }
  return token.slice(3, -3).replace(/^\r?\n/, '').replace(/\\\s*\r?\n\s*/g, '')
    .replace(/\\(?:[btnfr"\\]|u[\da-fA-F]{4}|U[\da-fA-F]{8})/g, (escape) =>
      escape.startsWith('\\U') ? String.fromCodePoint(parseInt(escape.slice(2), 16)) : JSON.parse(`"${escape}"`));
}

export function manifestRules(text) {
  const tokens = [...text.matchAll(TOML)].map(([token]) => token)
    .filter((token) => !token.startsWith('#') && (/^\r?\n$/.test(token) || token.trim()));
  const entries = [];
  const sections = [];
  let table = [];
  let i = 0;
  const skipLines = () => { while (/^\r?\n$/.test(tokens[i])) i++; };
  const fail = () => { throw new Error('invalid TOML structure'); };
  function need(token) { if (tokens[i++] !== token) fail(); }
  function key() {
    const parts = [];
    for (;;) {
      const token = tokens[i++];
      if (tomlString(token)) parts.push(quotedToml(token));
      else if (/^[\w-]+$/.test(token ?? '')) parts.push(token);
      else fail();
      if (tokens[i] !== '.') break;
      i++;
    }
    return parts;
  }
  function value() {
    const token = tokens[i];
    if (tomlString(token)) { i++; return quotedToml(token); }
    if (token === '[' || token === '{') {
      i++;
      const array = token === '[';
      const end = array ? ']' : '}';
      const items = [];
      skipLines();
      while (tokens[i] !== end) {
        if (array) items.push(value());
        else {
          const name = key();
          need('=');
          items.push([name, value()]);
        }
        skipLines();
        if (tokens[i] === end) break;
        need(',');
        skipLines();
      }
      i++;
      return array ? items : { inline: items };
    }
    const start = i;
    while (tokens[i] !== undefined && !/^(?:\r?\n|[,}\]])$/.test(tokens[i])) {
      if (!/^[\w+:-]+$|^\.$/.test(tokens[i])) fail();
      i++;
    }
    if (start === i) fail();
    return null;
  }
  function record(path, item) {
    entries.push([path, item]);
    for (const [key, child] of item?.inline ?? []) record([...path, ...key], child);
  }
  skipLines();
  while (i < tokens.length) {
    if (tokens[i] === '[') {
      i++;
      const arrayTable = tokens[i] === '[';
      if (arrayTable) i++;
      table = key();
      need(']');
      if (arrayTable) need(']');
      else sections.push(table);
    } else {
      const name = key();
      need('=');
      record([...table, ...name], value());
    }
    if (i < tokens.length && !/^\r?\n$/.test(tokens[i])) fail();
    skipLines();
  }
  const equals = (left, right) => left.length === right.length && left.every((key, index) => key === right[index]);
  return {
    has: (section) => sections.some((parts) => equals(parts, [section])),
    get: (...path) => entries.find(([parts]) => equals(parts, path))?.[1],
    patches: entries.filter(([parts, value]) =>
      typeof value === 'string' && parts.at(-1) === 'path' &&
      ((parts[0] === 'patch' && parts.length === 4) || (parts[0] === 'replace' && parts.length === 3)))
      .map(([, value]) => value),
    paths: entries.filter(([parts, value]) => {
      const offset = parts[0] === 'target' ? 2 : parts[0] === 'workspace' ? 1 : 0;
      return typeof value === 'string' && parts.at(-1) === 'path' && parts.length === offset + 3 &&
        ['dependencies', 'dev-dependencies', 'build-dependencies', 'dev_dependencies', 'build_dependencies'].includes(parts[offset]);
    }).map(([, value]) => value),
  };
}

function metadata(root, manifest) {
  const { error, status, stderr, stdout } = spawnSync('cargo', [
    'metadata', '--no-deps', '--format-version', '1', '--manifest-path', join(root, manifest),
  ], { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (error || status !== 0) {
    const message = error?.message ?? (stderr.trim() || 'cargo metadata failed');
    throw new Error(`${manifest}: ${message}`, { cause: error });
  }
  const data = JSON.parse(stdout);
  if (!Array.isArray(data.packages) || !Array.isArray(data.workspace_members)) {
    throw new Error(`${manifest}: invalid cargo metadata output`);
  }
  return data;
}

export function checkMetadata(root, manifests, workspaces, complete = true) {
  const issues = [];
  const covered = new Set();
  for (const [workspace, data] of workspaces) {
    const members = new Set(data.workspace_members);
    for (const pkg of data.packages) {
      const path = nameOf(root, pkg.manifest_path);
      if (members.has(pkg.id)) covered.add(path);
      if (workspace === 'Cargo.toml' && members.has(pkg.id) && area(path, 'relay')) {
        issues.push(issue('LB-2', path, 'root workspace includes relay'));
      }
      if (!area(path, 'relay') && pkg.license !== APACHE) {
        issues.push(issue('LB-1', path, `expected ${APACHE}, got ${pkg.license ?? 'null'}`));
      }
      for (const dep of pkg.dependencies) {
        if (!dep.path) continue;
        const target = resolvedName(root, dep.path);
        if (cross(path, target)) issues.push(issue('LB-3', path, `path dependency crosses boundary: ${target}`));
      }
    }
  }
  for (const [path, manifest] of manifests) {
    if (complete && !area(path, 'relay') && manifest.has('package') && !covered.has(path)) {
      issues.push(issue('LB-1', path, 'package is not covered by any workspace'));
    }
  }
  return issues;
}

// Lex only what the supported loading constructs need. Comments and string
// contents are never inspected as source tokens.
const CODE = /(?:\/\/[^\r\n]*|\/\*[^]*?\*\/)|r(#+)"[^]*?"\1|r"[^"]*"|"(?:\\[^]|[^"\\])*"|'(?:\\[^]|[^'\\\r\n])*'|`(?:\\[^]|[^`\\])*`|[\w$]+|\?\.|[^\s]/g;

function stringValue(token, rust = false) {
  if (rust && /^r#*"/.test(token ?? '')) {
    const [, body] = /^r(#*)"/.exec(token);
    return token.slice(body.length + 2, -body.length - 1);
  }
  if (!token || !(rust ? /^"/ : /^["'`]/).test(token) || token.length < 2 || token[0] !== token.at(-1)) return;
  const body = token.slice(1, -1);
  if (token[0] === '`' && body.includes('${')) return;
  return body.replace(/\\(?:u\{[\da-fA-F]+\}|u[\da-fA-F]{4}|x[\da-fA-F]{2}|\r?\n|.)/gs, (escape) => {
    const code = /^\\[ux]\{?([\da-fA-F]+)\}?$/.exec(escape);
    if (code) {
      const number = parseInt(code[1], 16);
      return number <= 0x10ffff ? String.fromCodePoint(number) : escape;
    }
    return ({ n: '\n', r: '\r', t: '\t', '0': '\0' })[escape[1]] ?? escape.slice(1).replace(/^\r?\n$/, '');
  });
}

function* codeReferences(source, rust) {
  const tokens = (source.match(CODE) ?? []).filter((token) => !/^\/[/*]/.test(token));
  const matches = (index, ...expected) => expected.every((token, offset) => tokens[index + offset] === token);
  const quoted = (index) => stringValue(tokens[index], rust);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (rust) {
      let start;
      if (['include_str', 'include_bytes', 'include'].includes(token) && tokens[i + 1] === '!' &&
          ['(', '[', '{'].includes(tokens[i + 2])) start = i + 3;
      if (matches(i, '#', '[', 'path', '=')) start = i + 4;
      if (start === undefined) continue;
      if (matches(start, 'concat', '!', '(', 'env', '!', '(', '"CARGO_MANIFEST_DIR"', ')', ',')) {
        let end = start + 9;
        let suffix = '';
        while (quoted(end) !== undefined) {
          suffix += quoted(end++);
          if (tokens[end] !== ',') break;
          end++;
        }
        if (tokens[end] === ')') yield { specifier: suffix, manifest: true };
      } else if (quoted(start) !== undefined) yield { specifier: quoted(start) };
      continue;
    }
    if (token === 'new' && matches(i + 1, 'URL', '(') && quoted(i + 3) !== undefined &&
        matches(i + 4, ',', 'import', '.', 'meta', '.', 'url', ')')) yield { specifier: quoted(i + 3) };
    if (['.', '?.'].includes(tokens[i - 1])) continue;
    if ((token === 'require' || token === 'import') && matches(i + 1, '(') && quoted(i + 2) !== undefined &&
        [')', ','].includes(tokens[i + 3])) yield { specifier: quoted(i + 2) };
    if (token !== 'import' && token !== 'export') continue;
    if (token === 'import' && quoted(i + 1) !== undefined) {
      yield { specifier: quoted(i + 1) };
      continue;
    }
    let end = i + 1;
    if (tokens[end] === 'type' && tokens[end + 1] !== 'from') end++;
    if (token === 'import' && /^[\w$]+$/.test(tokens[end] ?? '')) {
      end++;
      if (tokens[end] === ',') end++;
    }
    if (tokens[end] === '*') {
      end++;
      if (tokens[end] === 'as') end += 2;
    } else if (tokens[end] === '{') {
      end = tokens.indexOf('}', end + 1);
      if (end === -1) continue;
      end++;
    }
    if (tokens[end] === 'from' && quoted(end + 1) !== undefined) yield { specifier: quoted(end + 1) };
  }
}

function* cssReferences(source) {
  const rules = /\/\*[^]*?\*\/|@import\s+(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s)]+))\s*\)|"([^"]*)"|'([^']*)')|"(?:\\[^]|[^"\\])*"|'(?:\\[^]|[^'\\])*'/gi;
  for (const [, ...groups] of source.matchAll(rules)) {
    const specifier = groups.find((group) => group !== undefined);
    if (specifier !== undefined) yield { specifier };
  }
}

function* htmlReferences(source) {
  const tags = /<!--[\s\S]*?-->|<([a-z][\w:-]*)(\s(?:"[^"]*"|'[^']*'|[^>"'])*|\/?)>/gi;
  const attribute = /([^\s/=<>'"]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let match;
  while ((match = tags.exec(source))) {
    const [, tag, attrs] = match;
    const name = tag?.toLowerCase();
    if (name === 'script' || name === 'style') {
      const end = new RegExp(`</${name}\\s*>`, 'ig');
      end.lastIndex = tags.lastIndex;
      tags.lastIndex = end.exec(source) ? end.lastIndex : source.length;
    }
    const attr = name === 'script' ? 'src' : name === 'link' ? 'href' : undefined;
    if (!attr) continue;
    for (const [, key, double, single, bare] of attrs.matchAll(attribute)) {
      const value = double ?? single ?? bare;
      if (key.toLowerCase() === attr && value !== undefined) {
        const specifier = value.replace(/&(?:#(x[\da-f]+|\d+)|sol|period|bsol|amp);/gi, (entity, code) => {
          if (!code) return ({ '&sol;': '/', '&period;': '.', '&bsol;': '\\', '&amp;': '&' })[entity.toLowerCase()];
          const number = code[0].toLowerCase() === 'x' ? parseInt(code.slice(1), 16) : Number(code);
          return number <= 0x10ffff ? String.fromCodePoint(number) : entity;
        });
        yield { specifier };
      }
    }
  }
}

export function sourceReferences(path, contents) {
  const ext = extname(path);
  if (area(path, 'relay') && ext === '.rs') return codeReferences(contents, true);
  if (JS_EXT.has(ext)) return codeReferences(contents, false);
  if (ext === '.css') return cssReferences(contents);
  if (ext === '.html') return htmlReferences(contents);
  return [];
}

function targets(root, path, reference, manifests) {
  const fromRelay = area(path, 'relay');
  let { specifier } = reference;
  if (!fromRelay) {
    if (specifier.startsWith('file:')) {
      try { return [resolvedName(root, fileURLToPath(specifier))]; } catch { return []; }
    }
    if (specifier.startsWith('//') || (/^[a-z][\w+.-]*:/i.test(specifier) && !isAbsolute(specifier))) return [];
    try { specifier = decodeURIComponent(specifier.split(/[?#]/, 1)[0]); } catch { return []; }
  }
  specifier = specifier.replaceAll('\\', '/');
  if (reference.manifest) {
    const dir = manifests.find((manifest) => area(path, dirname(manifest))) ?? 'relay/Cargo.toml';
    return [resolvedName(root, resolve(join(root, dirname(dir)) + specifier))];
  }
  const result = [resolvedName(root, resolve(root, dirname(path), specifier))];
  if (!fromRelay && specifier.startsWith('/')) result.push(nameOf(root, resolve(root, `.${specifier}`)));
  return result;
}

function shellIssues(root) {
  const path = 'companion-shell/package.json';
  const issues = [];
  if (!file(join(root, path))) {
    issues.push(issue('LB-5', path, 'missing shell package manifest'));
  } else {
    const pkg = JSON.parse(read(join(root, path)));
    if (pkg.license !== APACHE) issues.push(issue('LB-5', path, `expected ${APACHE}, got ${pkg.license ?? 'null'}`));
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const [name, value] of Object.entries(pkg[field] ?? {})) {
        if (typeof value !== 'string') {
          issues.push(issue('LB-5', path, `invalid dependency specifier: ${field}.${name}`));
          continue;
        }
        const specifier = value.replace(/^(?:file|link):(?!(?:\/\/))/i, '');
        const inRelay = targets(root, path, { specifier }, []).some((target) => area(target, 'relay'));
        if (inRelay) issues.push(issue('LB-5', path, `dependency points to relay: ${field}.${name}`));
      }
    }
  }
  for (const path of files(root, join(root, 'companion-shell'))) {
    if (!/\.gradle(?:\.kts)?$/.test(path)) continue;
    const code = read(join(root, path));
    if ((code.match(CODE) ?? []).some((token) => {
      const value = stringValue(token);
      return value !== undefined &&
        (/(?:^|[\\/])relay(?:[\\/]|$)|^:relay(?::|$)/.test(value) ||
          targets(root, path, { specifier: value }, []).some((target) => area(target, 'relay')));
    })) {
      issues.push(issue('LB-5', path, 'Gradle script references relay'));
    }
  }
  return issues;
}

function audit(root) {
  const issues = [];
  const manifests = new Map();
  for (const path of files(root)) {
    if (posix.basename(path) !== 'Cargo.toml') continue;
    try { manifests.set(path, manifestRules(read(join(root, path)))); }
    catch (error) { throw new Error(`${path}: ${error.message}`, { cause: error }); }
  }
  const top = manifests.get('Cargo.toml');
  if (!top?.has('workspace')) throw new Error('Cargo.toml: missing root workspace');
  const relay = manifests.get('relay/Cargo.toml');
  if (!relay?.has('workspace')) issues.push(issue('LB-2', 'relay/Cargo.toml', 'missing independent workspace'));
  for (const [field, expected] of [['name', 'kordox-relay'], ['license', FSL]]) {
    if (relay?.get('package', field) !== expected) issues.push(issue('LB-2', 'relay/Cargo.toml', `expected package.${field} = ${expected}`));
  }
  if (!file(join(root, 'relay/Cargo.lock'))) issues.push(issue('LB-2', 'relay/Cargo.lock', 'missing independent lockfile'));
  const license = join(root, 'relay/LICENSE.md');
  if (!file(license) || !read(license).includes(FSL)) issues.push(issue('LB-2', 'relay/LICENSE.md', `missing ${FSL} license text`));

  let includesRelay = false;
  const excluded = (top.get('workspace', 'exclude') ?? []).some((entry) =>
    typeof entry === 'string' && posix.matchesGlob('relay', nameOf(root, resolve(root, entry))));
  for (const field of ['members', 'default-members']) {
    const entries = top.get('workspace', field) ?? [];
    if (!Array.isArray(entries) || entries.some((entry) => typeof entry !== 'string')) {
      throw new Error(`Cargo.toml: workspace.${field} must be an array of strings`);
    }
    for (const entry of entries) {
      const path = nameOf(root, resolve(root, entry));
      if (area(path, 'relay') || (relay && !excluded && posix.matchesGlob('relay', path))) {
        includesRelay = true;
        issues.push(issue('LB-2', 'Cargo.toml', `workspace.${field} includes relay: ${entry}`));
      }
    }
  }
  const declaredCrossings = [];
  for (const [path, manifest] of manifests) {
    if (path !== 'Cargo.toml' && !area(path, 'relay') && manifest.has('workspace') &&
        manifest.get('package', 'license', 'workspace') === null) {
      throw new Error(`${path}: an independent workspace package must use a literal license`);
    }
    for (const [paths, label, output] of [
      [manifest.patches, 'patch or replacement', issues],
      [manifest.paths, 'path dependency', declaredCrossings],
    ]) {
      for (const value of paths) {
        const target = resolvedName(root, resolve(root, dirname(path), value));
        if (cross(path, target)) output.push(issue('LB-3', path, `${label} crosses boundary: ${target}`));
      }
    }
  }
  const workspaces = [];
  let complete = !includesRelay;
  for (const [path, manifest] of manifests) {
    if (!manifest.has('workspace') || (path === 'Cargo.toml' && includesRelay)) continue;
    try { workspaces.push([path, metadata(root, path)]); }
    catch (error) {
      // Cargo can auto-enroll a local dependency before emitting metadata.
      // Preserve the boundary violation when that creates two workspace roots.
      if (!declaredCrossings.length || !error.message.includes('multiple workspace roots found')) throw error;
      complete = false;
      issues.push(...declaredCrossings);
    }
  }
  issues.push(...checkMetadata(root, manifests, workspaces, complete));

  const relayManifests = [...manifests.keys()].filter((path) => area(path, 'relay')).sort((a, b) => b.length - a.length);
  for (const dir of ['companion', 'companion-shell', 'src', 'scripts', 'relay']) {
    for (const path of files(root, join(root, dir))) {
      if (SELF.has(path)) continue;
      const ext = extname(path);
      if (dir === 'relay' ? ext !== '.rs' : !(JS_EXT.has(ext) || ext === '.css' || ext === '.html')) continue;
      for (const ref of sourceReferences(path, read(join(root, path)))) {
        const target = targets(root, path, ref, relayManifests).find((item) => dir === 'relay'
          ? area(item, 'crates') || area(item, 'companion') : area(item, 'relay'));
        if (target) issues.push(issue('LB-4', path, `source reference crosses boundary: ${target}`));
      }
    }
  }
  return [...issues, ...shellIssues(root)];
}

function main() {
  const { values } = parseArgs({ options: {
    root: { type: 'string', default: fileURLToPath(new URL('..', import.meta.url)) },
    json: { type: 'boolean' },
  } });
  const issues = audit(realpathSync.native(values.root));
  const rules = Object.fromEntries(RULES.map((rule) => [rule, !issues.some((item) => item.rule === rule)]));
  if (values.json) console.log(JSON.stringify({ rules, issues }));
  else {
    for (const { rule, path, message } of issues) console.log(`${rule} ${path}: ${message}`);
    console.log(`License boundary: ${RULES.map((rule) => `${rule} ${rules[rule] ? 'ok' : 'failed'}`).join(', ')}`);
  }
  process.exitCode = issues.length ? 1 : 0;
}

if (import.meta.main) {
  try { main(); }
  catch (error) {
    console.error(`License boundary: ${error.message}`);
    process.exitCode = 2;
  }
}
