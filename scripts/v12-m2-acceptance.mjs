#!/usr/bin/env node
// M2-Q01: run the mechanical acceptance gates and, in strict mode, verify device evidence.
// See --help for usage. Exit codes: 0 pass, 1 check failed, 2 usage/environment, 3 device evidence pending/failed.

import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as nodeFs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const TAG = '[v12-m2-acceptance]';
export const WL_BASE = '8ee88ccc505ec1b31df00c46812dcb0135091f0f';
export const USAGE = `Usage: node scripts/v12-m2-acceptance.mjs [--ac 1|2|3|4]... [--strict --media-dir <dir>]
       [--out target/v12-m2-acceptance.json] [--no-pregates] [--help]

Default: run CI checks; real-device acceptance remains pending.
--strict        Verify all four ACs and their device evidence on a clean checkout.
--media-dir     Existing evidence directory outside the repo or strictly under target/.
--out           Write a JSON result under target/ (relative paths are repo-relative).
--no-pregates   Local debugging only; incompatible with --strict and CI.
Exit codes (in precedence order): 2 usage/environment, 1 check failure, 3 strict device evidence, 0 success.`;

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TARGET = 'target';
const WORK = 'target/v12-m2-input';
const LOGS = 'target/v12-m2-acceptance/logs';
const LOCK = 'target/v12-m2-acceptance/.publish.lock';
const OUT = 'target/v12-m2-acceptance.json';
const OSS_RULES = 'scripts/check-oss-hygiene.mjs';
const ALLOWLIST = 'scripts/oss-hygiene.allowlist.json';
const SECRET_SCAN = 'scripts/secret-scan.mjs';
const FE_BASELINE = 'scripts/fe-bundle-baseline.m1.json';
const DDL = 'crates/arr-kernel/migrations/0012_v12_m2_companion.sql';
const MANIFEST = 'docs/V1.2/m2/device-matrix/manifest.json';
const REPORT = 'docs/V1.2/m2/acceptance-report.md';
const SPIKE = 'docs/V1.2/m2/spike-report.md';
const BENCH = 'companion/bench/hello-shell';
const RESULTS = `${BENCH}/results.json`;
const BENCH_README = `${BENCH}/README.md`;
const P02 = 'target/companion-e2e/metrics';
const COMPANION_DIST = 'target/companion-dist';
const DEVICES = ['ios17-pwa', 'ios18-pwa', 'android-chrome'];
const FROZEN = [
  'crates', 'src-tauri', 'companion', 'relay', 'tools', 'src', 'config', 'catalog', 'assets',
  'Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml', 'package.json', 'package-lock.json',
  'index.html', 'vite.config.ts', 'tsconfig*.json',
];
const Q01 = new Set([
  'scripts/v12-m2-acceptance.mjs', 'scripts/v12-m2-acceptance.test.mjs', '.github/workflows/v12-m2-acceptance.yml',
  REPORT, MANIFEST, RESULTS, BENCH_README,
]);
const RAW = { bigint: true };
const MAX_JSON = 32 * 1024 * 1024;
const MAX_LOG = 256 * 1024;
const TIMEOUT = 60 * 60 * 1000;
const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const textOf = (bytes) => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const slash = (value) => value.split(path.sep).join('/');
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = (value) => typeof value === 'string' && value.trim() !== '';
const natural = (value) => Number.isSafeInteger(value) && value >= 0;
const millis = (value) => Number.isFinite(value) && value >= 0;
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);
const keysAre = (value, keys) => isObject(value) && Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));

export class UsageError extends Error {}
class EnvironmentError extends Error {}
class MissingInput extends Error {}

function requireThat(condition, message, ErrorType = Error) {
  if (!condition) throw new ErrorType(message);
}

export function parseOptions(argv, env = process.env) {
  const options = { strict: false, noPregates: false, help: false, out: OUT, mediaDir: null };
  const selected = new Set();
  const seen = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    requireThat(!seen.has(arg) || arg === '--ac', `Repeated argument: ${arg}`, UsageError);
    seen.add(arg);
    switch (arg) {
      case '--help': options.help = true; break;
      case '--strict': options.strict = true; break;
      case '--no-pregates': options.noPregates = true; break;
      case '--ac':
      case '--out':
      case '--media-dir': {
        const value = argv[++i];
        requireThat(nonempty(value) && !value.startsWith('--'), `Missing value for ${arg}`, UsageError);
        if (arg === '--ac') {
          requireThat(/^[1-4]$/.test(value), '--ac accepts only 1, 2, 3 or 4', UsageError);
          selected.add(Number(value));
        } else {
          options[arg === '--out' ? 'out' : 'mediaDir'] = value;
        }
        break;
      }
      default: throw new UsageError(`Unknown argument: ${arg}`);
    }
  }
  requireThat(options.strict === Boolean(options.mediaDir), '--strict and --media-dir must be used together', UsageError);
  const ci = env.GITHUB_ACTIONS === 'true' || !/^(?:|0|false|no|off)$/i.test((env.CI ?? '').trim());
  requireThat(!(options.noPregates && (options.strict || ci)), '--no-pregates is local and non-strict only', UsageError);
  requireThat(!(options.strict && selected.size), '--strict cannot be used with --ac', UsageError);
  options.ac = [1, 2, 3, 4].filter((id) => !selected.size || selected.has(id));
  return options;
}

export function evaluateVerdict({ strict, environmentFailed = false, gates, ac }) {
  const e1 = gates.some((gate) => gate.verdict === 'fail') ||
    ac.some(({ ci, device }) => ci.verdict === 'fail' || (!strict && device.verdict === 'fail'));
  const deviceFailed = strict && ac.some(({ device }) => device.verdict === 'fail');
  const pending = strict && (ac.some(({ device }) => device.verdict === 'pending') ||
    gates.some(({ id, verdict }) => id === 'V-10.cold-start' && verdict === 'pending'));
  return {
    exitCode: environmentFailed ? 2 : e1 ? 1 : deviceFailed || pending ? 3 : 0,
    verdict: environmentFailed || e1 || deviceFailed ? 'fail' : !strict || pending ? 'pending-device' : 'pass',
  };
}

// JSON.parse supplies the grammar; inspect the original keys before they can be collapsed.
export function parseJson(bytes, label, checkKey = () => {}) {
  let source;
  let value;
  try {
    source = typeof bytes === 'string' ? bytes : textOf(bytes);
    value = JSON.parse(source);
  } catch {
    throw new Error(`${label}: invalid UTF-8 or JSON`);
  }
  const stack = [];
  const tokens = /"(?:[^"\\]|\\[\s\S])*"|[[\]{}]/g;
  for (const { 0: token, index } of source.matchAll(tokens)) {
    if (token === '{') stack.push(new Set());
    else if (token === '[') stack.push(null);
    else if (token === '}' || token === ']') stack.pop();
    else if (stack.at(-1) && /^\s*:/.test(source.slice(index + token.length))) {
      const key = JSON.parse(token);
      requireThat(!stack.at(-1).has(key), `${label}: duplicate object key`);
      checkKey(key);
      stack.at(-1).add(key);
    }
  }
  return value;
}

const samePath = (a, b) => path.relative(a, b) === '';
function inside(root, file) {
  const rel = path.relative(root, file);
  return Boolean(rel) && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`);
}
const overlaps = (a, b) => samePath(a, b) || inside(a, b) || inside(b, a);
const hasControl = (value) => [...value].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
const safePart = (part) => part && part !== '.' && part !== '..' && !/[\\/:*?"<>|]/.test(part) &&
  !hasControl(part) && !/[ .]$/.test(part) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part);
const safeRelative = (value) => typeof value === 'string' && value.split('/').every(safePart);
const fileAt = (root, name) => {
  requireThat(safeRelative(name), 'Unsafe relative file path');
  return path.join(root, name);
};

function lstat(fs, file) {
  try {
    return fs.lstatSync(file, RAW);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

const sameNode = (a, b) => Boolean(a && b) && a.dev === b.dev && a.ino === b.ino;
function sameFile(a, b) {
  return sameNode(a, b) && ['mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs'].every((key) => a[key] === b[key]);
}

function plainFile(info, file) {
  requireThat(info && !info.isSymbolicLink() && info.isFile() && info.nlink === 1n, `Not a plain single-link file: ${file}`);
}

function directory(fs, file, expected) {
  const st = lstat(fs, file);
  requireThat(st && !st.isSymbolicLink() && st.isDirectory(), `Not a plain directory: ${file}`);
  requireThat(samePath(fs.realpathSync.native(file), file), `Directory resolves outside its expected path: ${file}`);
  requireThat(!expected || sameNode(st, expected), `Directory identity changed: ${file}`);
  return st;
}

function parentChain(fs, root, parent, allowMissing = false) {
  requireThat(samePath(root, parent) || inside(root, parent), 'Parent is outside its allowed root');
  const dirs = new Map([[root, directory(fs, root)]]);
  const missing = [];
  const rel = path.relative(root, parent);
  let cursor = root;
  for (const segment of rel ? rel.split(path.sep) : []) {
    requireThat(safePart(segment), 'Unsafe directory segment');
    cursor = path.join(cursor, segment);
    if (missing.length || (allowMissing && !lstat(fs, cursor))) missing.push(cursor);
    else dirs.set(cursor, directory(fs, cursor));
  }
  return { dirs, missing };
}

function recheckDirs(fs, dirs) {
  for (const [dir, info] of dirs) directory(fs, dir, info);
}

function readStable(fs, root, file, { collect = true, nonemptyFile = false, platform = process.platform, dirs } = {}) {
  const parents = parentChain(fs, root, path.dirname(file)).dirs;
  if (dirs) recheckDirs(fs, dirs);
  const before = lstat(fs, file);
  if (!before) throw new MissingInput(`Missing file: ${path.basename(file)}`);
  plainFile(before, file);
  requireThat(!nonemptyFile || before.size > 0n, 'Empty evidence file');
  requireThat(!collect || before.size <= BigInt(MAX_JSON), `Input exceeds ${MAX_JSON} bytes`);
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = nodeFs.constants;
  const fd = fs.openSync(file, platform === 'win32' ? O_RDONLY : O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd, RAW);
    plainFile(opened, file);
    requireThat(sameFile(before, opened), 'File replaced during open');
    const buffer = Buffer.allocUnsafe(256 * 1024);
    const hash = createHash('sha256');
    const chunks = [];
    let size = 0n;
    for (let n; (n = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0;) {
      size += BigInt(n);
      requireThat(size <= opened.size, 'File grew while being read');
      hash.update(buffer.subarray(0, n));
      if (collect) chunks.push(Buffer.from(buffer.subarray(0, n)));
    }
    requireThat(size === opened.size && sameFile(opened, fs.fstatSync(fd, RAW)) && sameFile(opened, lstat(fs, file)),
      'File changed while being read');
    recheckDirs(fs, parents);
    if (dirs) recheckDirs(fs, dirs);
    return { file, parents, info: opened, size, digest: hash.digest('hex'), bytes: collect ? Buffer.concat(chunks) : null };
  } finally {
    fs.closeSync(fd);
  }
}

function mediaDirectory(fs, root, value) {
  const media = path.resolve(root, value);
  const target = path.join(root, TARGET);
  requireThat(!samePath(root, media) && (!inside(root, media) || inside(target, media)),
    '--media-dir must be outside the repository or strictly below target/', UsageError);
  const chain = parentChain(fs, path.parse(media).root, media).dirs;
  if (inside(root, media)) directory(fs, target, chain.get(target));
  return { path: media, chain };
}

const RESERVED = [
  WORK, 'target/v12-m2-acceptance', 'target/companion-e2e', COMPANION_DIST, 'target/companion-vite-cache',
  'target/companion-vite-cache-e2e', 'target/companion-bench-dist', 'target/companion-hello-shell',
  'target/debug', 'target/release',
];

function outputPath(fs, root, file) {
  requireThat(inside(path.join(root, TARGET), file), 'Output must be strictly under target/');
  requireThat(safePart(path.basename(file)), 'Invalid output file name');
  const chain = parentChain(fs, root, path.dirname(file), true);
  const original = chain.missing.length ? null : lstat(fs, file);
  if (original) {
    plainFile(original, file);
    requireThat(samePath(fs.realpathSync.native(file), file), 'Output resolves outside its expected path');
  }
  return { file, ...chain, original };
}

function preflight(fs, root, options, outputs) {
  const out = path.resolve(root, options.out);
  requireThat(path.extname(out) === '.json', '--out must end in .json', UsageError);
  const reserved = RESERVED.map((item) => path.join(root, item));
  requireThat(reserved.every((item) => !overlaps(item, out)), '--out intersects another acceptance artifact', UsageError);
  const media = options.mediaDir ? mediaDirectory(fs, root, options.mediaDir) : null;
  requireThat(!media || [out, ...reserved].every((item) => !overlaps(media.path, item)),
    '--media-dir intersects another acceptance artifact', UsageError);
  const paths = new Map([out, ...outputs.map((item) => path.join(root, item))].map((file) => [file, outputPath(fs, root, file)]));
  return { out, media, paths };
}

function recheckOutput(fs, root, plan) {
  recheckDirs(fs, plan.dirs);
  const current = outputPath(fs, root, plan.file);
  requireThat(plan.original ? sameFile(plan.original, current.original) : !current.original, 'Output file changed before publishing');
  return current;
}

// Publish the result last, after rechecking all destinations and the identities of files we wrote.
function publish(fs, root, plan, contents) {
  let plans = new Map([...plan.paths].map(([file, before]) => [file, recheckOutput(fs, root, before)]));
  const needed = new Set([...contents.keys(), path.join(root, LOCK)]);
  const added = new Map();
  const temps = new Map();
  const published = new Map();
  const lock = path.join(root, LOCK);
  const unlinkWritten = (file, dirs, info) => {
    recheckDirs(fs, dirs);
    if (!sameNode(lstat(fs, file), info)) return;
    recheckDirs(fs, dirs);
    const current = lstat(fs, file);
    if (sameNode(current, info) && current.isFile() && !current.isSymbolicLink()) fs.unlinkSync(file);
  };
  const clean = (file, dirs, info) => {
    try {
      unlinkWritten(file, dirs, info);
    } catch {
      if (file !== plan.out) return;
      // Revalidate the current chain: a replaced plain parent may still contain our result.
      try {
        unlinkWritten(file, parentChain(fs, root, path.dirname(file)).dirs, info);
      } catch {
        // Do not unlink through an unsafe path or remove someone else's file.
      }
    }
  };
  const writeTemp = (file, bytes, dirs) => {
    recheckDirs(fs, dirs);
    const fd = fs.openSync(file, 'wx', 0o600);
    try {
      const info = fs.fstatSync(fd, RAW);
      plainFile(info, file);
      temps.set(file, { dirs, info });
      recheckDirs(fs, dirs);
      requireThat(sameNode(info, lstat(fs, file)), 'Temporary output changed during open');
      fs.writeFileSync(fd, bytes);
      recheckDirs(fs, dirs);
      requireThat(sameNode(info, fs.fstatSync(fd, RAW)) && sameNode(info, lstat(fs, file)), 'Temporary output was replaced');
      return info;
    } finally {
      fs.closeSync(fd);
    }
  };
  const verifyPublished = (file, { dirs, info }) => {
    const after = outputPath(fs, root, file);
    recheckDirs(fs, dirs);
    const current = lstat(fs, file);
    plainFile(current, file);
    requireThat(sameNode(after.original, info) && sameNode(current, info), 'Published output identity changed');
  };
  const verifyAllPublished = () => {
    for (const [file, written] of published) verifyPublished(file, written);
  };
  const renameOutput = (file, bytes) => {
    const before = plans.get(file);
    const temp = path.join(path.dirname(file), `.v12-m2-${randomUUID()}.tmp`);
    const info = writeTemp(temp, bytes, before.dirs);
    recheckOutput(fs, root, before);
    requireThat(sameNode(info, lstat(fs, temp)), 'Temporary output changed before rename');
    fs.renameSync(temp, file);
    const written = { dirs: before.dirs, info };
    published.set(file, written);
    temps.delete(temp);
    verifyPublished(file, written);
  };
  try {
    for (const file of needed) {
      const before = plans.get(file);
      requireThat(before, 'Missing output path preflight');
      recheckDirs(fs, before.dirs);
      for (const dir of before.missing) {
        const parent = path.dirname(dir);
        directory(fs, parent, added.get(parent) ?? before.dirs.get(parent));
        if (!added.has(dir)) {
          fs.mkdirSync(dir);
          added.set(dir, directory(fs, dir));
        } else directory(fs, dir, added.get(dir));
      }
    }
    recheckDirs(fs, added);
    plans = new Map([...plans].map(([file, before]) => [file, recheckOutput(fs, root, before)]));
    writeTemp(lock, '', plans.get(lock).dirs);
    for (const [file, bytes] of contents) {
      if (file !== plan.out) renameOutput(file, bytes);
    }
    verifyAllPublished();
    renameOutput(plan.out, contents.get(plan.out));
    verifyAllPublished();
  } catch (error) {
    const result = published.get(plan.out);
    if (result) clean(plan.out, result.dirs, result.info);
    throw error;
  } finally {
    for (const [file, { dirs, info }] of temps) {
      clean(file, dirs, info);
    }
  }
}

const PWA_BUILD = ['--prefix', 'companion', 'run', 'build'];
const PWA_UNIT = ['--prefix', 'companion', 'run', 'test', '--', '--reporter=json',
  '--outputFile=../target/v12-m2-input/V-11.pwa.vitest.json'];
const STALE_SPEC = 'src/modules/companion/DecisionCompanionSection.stale.test.tsx';
const STALE_ARGS = ['vitest', 'run', STALE_SPEC, '--reporter=json', '--outputFile=target/v12-m2-input/AC-3.2.vitest.json'];
const BENCH_INSTALL = ['ci', '--ignore-scripts', '--no-audit', '--no-fund'];
const WINDOWS_NPM = [
  'npm --version',
  'npm run build',
  'npm --prefix companion run build',
  'npm --prefix companion run test -- --reporter=json --outputFile=../target/v12-m2-input/V-11.pwa.vitest.json',
  'npx eslint .',
  'npx vitest run src/modules/companion/DecisionCompanionSection.stale.test.tsx --reporter=json --outputFile=target/v12-m2-input/AC-3.2.vitest.json',
  'npm --prefix companion run e2e -- tests/e2e/ac1.spec.ts --reporter=list,json',
  'npm --prefix companion run e2e -- tests/e2e/ac2.spec.ts --reporter=list,json',
  'npm --prefix companion run e2e -- tests/e2e/ac3.spec.ts --reporter=list,json',
  'npm --prefix companion run e2e -- tests/e2e/ac4.spec.ts --reporter=list,json',
  'npm ci --ignore-scripts --no-audit --no-fund',
];

function spawnCommand(program, args, { platform, ...options }) {
  if (platform === 'win32' && (program === 'npm' || program === 'npx')) {
    const line = WINDOWS_NPM.find((item) => item === [program, ...args].join(' '));
    requireThat(line, 'Refusing a non-literal npm command on Windows', EnvironmentError);
    return spawnSync('cmd.exe', ['/d', '/s', '/c', line], { ...options, windowsVerbatimArguments: true });
  }
  return spawnSync(program === 'node' ? process.execPath : program, args, options);
}

export function cleanBuildEnv(env, controlled = null) {
  const clean = Object.fromEntries(Object.entries(env).filter(([name]) =>
    !/^(?:VITE_|KORDOX_|GIT_|NPM_CONFIG_|PLAYWRIGHT_JSON_OUTPUT_|NODE_ENV$|NODE_OPTIONS$|NODE_PATH$|VITEST$|TEST_GATEWAY_BIN$|CARGO_TARGET_DIR$)/i.test(name)));
  if (controlled) {
    clean.KORDOX_COMPANION_BASE = controlled.KORDOX_COMPANION_BASE;
    clean.VITE_COMPANION_RP_ID = controlled.VITE_COMPANION_RP_ID;
  }
  return clean;
}

function createHost(options, root) {
  const {
    fs = nodeFs, run = spawnCommand, env = process.env, platform = process.platform,
    node = process.version, arch = process.arch, now = Date.now, temp = tmpdir(),
    warn = (message) => console.error(`${TAG} ${message}`),
  } = options;
  const childEnv = {
    ...cleanBuildEnv(env), CARGO_TERM_COLOR: 'never', GIT_OPTIONAL_LOCKS: '0',
  };
  const invoke = (program, args, settings = {}) => {
    const { cwd = root, env = childEnv, input, maxBuffer = 64 * 1024 * 1024 } = settings;
    const started = now();
    const result = run(program, args, { cwd, env, input, maxBuffer, platform, timeout: TIMEOUT, windowsHide: true });
    return {
      exitCode: result.error ? -1 : (result.status ?? -1), durationMs: now() - started,
      stdout: Buffer.from(result.stdout ?? ''), stderr: Buffer.from(result.stderr ?? ''),
      error: result.error,
    };
  };
  const git = (args, settings) => invoke('git', args, settings);
  const gitOK = (args, settings) => {
    const result = git(args, settings);
    requireThat(result.exitCode === 0, `git ${args[0]} failed (${result.exitCode})`);
    return result.stdout;
  };
  const gitText = (args, settings) => textOf(gitOK(args, settings));
  const commit = (ref) => {
    const id = gitText(['rev-parse', '--verify', `${ref}^{commit}`]).trim();
    requireThat(HEX40.test(id), 'Git did not resolve a full commit ID');
    return id;
  };
  return { fs, root, env, platform, arch, node, now, temp, warn, childEnv, invoke, git, gitOK, gitText, commit };
}

function treeEntry(line) {
  const match = /^(100644|100755) blob ([0-9a-f]{40})\t([\s\S]+)$/.exec(line);
  requireThat(match && safeRelative(match[3]), 'Git tree entry is not an ordinary blob at a safe path');
  const [, mode, oid, file] = match;
  return { mode, oid, file };
}

function treeBlob(host, ref, file, { optional = false, mode } = {}) {
  const line = host.gitText(['ls-tree', '-z', ref, '--', file]);
  if (!line) {
    if (optional) return null;
    throw new MissingInput(`${file}: missing from ${ref}`);
  }
  const rows = line.split('\0');
  requireThat(rows.length === 2 && rows[1] === '', `${file}: expected exactly one Git tree entry`);
  const entry = treeEntry(rows[0]);
  requireThat(entry.file === file && (!mode || entry.mode === mode), `${file}: incorrect tree path or mode`);
  return { ...entry, bytes: host.gitOK(['cat-file', 'blob', entry.oid]) };
}

function workspaceBlob(host, file, entry, previous) {
  const { fs, root, platform } = host;
  const pathname = fileAt(root, file);
  if (!entry) {
    const chain = parentChain(fs, root, path.dirname(pathname), true);
    requireThat(chain.missing.length || !lstat(fs, pathname), `${file}: absent from HEAD but exists in the workspace`);
    return null;
  }
  const actual = readStable(fs, root, pathname, { collect: false, platform });
  requireThat(actual.digest === sha(entry.bytes), `${file}: workspace bytes differ from the Git blob`);
  if (previous) {
    recheckDirs(fs, previous.parents);
    requireThat(sameFile(actual.info, previous.info), `${file}: workspace identity changed`);
  }
  return actual;
}

function headInputs(host, ref) {
  const bound = new Map();
  const get = (file, options) => {
    if (!bound.has(file)) {
      const blob = treeBlob(host, ref, file, options);
      bound.set(file, { blob, snapshot: workspaceBlob(host, file, blob) });
    }
    const { blob } = bound.get(file);
    if (!blob && !options?.optional) throw new MissingInput(`${file}: absent from HEAD`);
    requireThat(!blob || !options?.mode || blob.mode === options.mode, `${file}: incorrect blob mode`);
    return blob;
  };
  const verify = (files = bound.keys()) => {
    for (const file of files) {
      const item = bound.get(file);
      if (item) workspaceBlob(host, file, item.blob, item.snapshot);
    }
  };
  return { get, verify };
}

export function auditBase(host, head, base) {
  requireThat(HEX40.test(base) && host.commit(base) === base, 'Invalid signed WL_BASE commit');
  requireThat(host.git(['merge-base', '--is-ancestor', base, head]).exitCode === 0, 'WL_BASE is not an ancestor of HEAD');
}

function auditBlob(host, inputs, file) {
  const before = treeBlob(host, WL_BASE, file);
  const after = inputs.get(file);
  requireThat(before.mode === after.mode && before.bytes.equals(after.bytes), `${file}: full blob differs from WL_BASE`);
}

const CHECKOUT_EXCLUDES = new Set(['.git', 'target', 'node_modules', 'dist']);
const isEnvLocal = (name) => /^\.env(?:\..*)?\.local$/i.test(name);

function readBatch(host, entries) {
  const input = entries.map(({ oid }) => oid).join('\n') + '\n';
  const raw = host.gitOK(['cat-file', '--batch'], { input, maxBuffer: 256 * 1024 * 1024 });
  let cursor = 0;
  const blobs = entries.map(({ oid }) => {
    const end = raw.indexOf(10, cursor);
    requireThat(end > cursor, 'Incomplete git cat-file batch header');
    const header = /^([0-9a-f]{40}) blob (\d+)$/.exec(raw.toString('ascii', cursor, end));
    const size = Number(header?.[2]);
    cursor = end + 1;
    requireThat(header?.[1] === oid && natural(size) && raw[cursor + size] === 10, 'Invalid git cat-file batch object');
    const data = raw.subarray(cursor, cursor + size);
    cursor += size + 1;
    return data;
  });
  requireThat(cursor === raw.length, 'Unexpected git cat-file batch data');
  return blobs;
}

function materialize(host, root, ref, sanitizeBuild) {
  const tree = host.gitText(['ls-tree', '-r', '-z', ref]);
  const entries = tree.split('\0').filter(Boolean).map(treeEntry).filter(({ file }) =>
    !file.split('/').some((name) => CHECKOUT_EXCLUDES.has(name) || (sanitizeBuild && isEnvLocal(name))));
  const names = entries.map(({ file }) => host.platform === 'win32' ? file.toLowerCase() : file);
  requireThat(entries.length && new Set(names).size === entries.length, 'Empty or ambiguous checkout tree');
  for (let i = 0; i < entries.length; i += 64) {
    const batch = entries.slice(i, i + 64);
    const blobs = readBatch(host, batch);
    for (const [index, { file, mode }] of batch.entries()) {
      // Vite can silently expose values from tracked dotenv files. Allow only inert files.
      if (sanitizeBuild && /^\.env(?:\.(?:production|development|test))?$/i.test(path.posix.basename(file))) {
        requireThat(textOf(blobs[index]).split(/\r?\n/).every((line) => /^\s*(?:#.*)?$/.test(line)),
          `Active dotenv input is outside the build environment contract: ${file}`);
      }
      const dest = fileAt(root, file);
      host.fs.mkdirSync(path.dirname(dest), { recursive: true });
      host.fs.writeFileSync(dest, blobs[index], { flag: 'wx', mode: mode === '100755' ? 0o755 : 0o644 });
    }
  }
}

function openWorktree(host, ref, { prefix = 'v12m2-drift-', sanitizeBuild = false } = {}) {
  const { fs, root } = host;
  let temp;
  let info;
  let created = false;
  let registration;
  let closed = false;
  const cleanup = () => {
    if (!temp || closed) return;
    closed = true;
    try {
      if (created) {
        if (lstat(fs, temp)) directory(fs, temp, info);
        const removal = host.git(['worktree', 'remove', '--force', temp]);
        if (removal.exitCode !== 0) host.warn('Git could not remove the isolated worktree; checking its exact registration.');
      }
      if (registration && lstat(fs, registration.file)) {
        recheckDirs(fs, registration.parents);
        directory(fs, registration.file, registration.info);
        const link = path.join(registration.file, 'gitdir');
        const bytes = readStable(fs, registration.file, link).bytes;
        requireThat(path.isAbsolute(textOf(bytes).trim()) && samePath(textOf(bytes).trim(), path.join(temp, '.git')),
          'Worktree registration no longer identifies this checkout');
        fs.rmSync(registration.file, { recursive: true, force: true });
      }
      if (lstat(fs, temp)) {
        directory(fs, temp, info);
        fs.rmSync(temp, { recursive: true, force: true });
      }
    } catch (error) {
      host.warn(`Could not clean the isolated worktree safely: ${error.message}`);
    }
  };
  try {
    const tmp = fs.realpathSync.native(host.temp);
    requireThat(!samePath(root, tmp) && !inside(root, tmp), 'Isolated worktree must be outside the repository');
    directory(fs, tmp);
    const fresh = fs.mkdtempSync(path.join(tmp, prefix));
    requireThat(samePath(path.dirname(fresh), tmp) && path.basename(fresh).startsWith(prefix), 'Unexpected temporary directory');
    info = directory(fs, fresh);
    temp = fresh;
    const common = host.gitText(['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
    const expected = path.join(common, 'worktrees', path.basename(temp));
    const add = host.git(['worktree', 'add', '--detach', '--no-checkout', temp, ref]);
    created = add.exitCode === 0;
    const located = created || lstat(fs, path.join(temp, '.git'))
      ? host.git(['rev-parse', '--absolute-git-dir'], { cwd: temp }) : null;
    const file = located?.exitCode === 0 ? textOf(located.stdout).trim() : null;
    if (file && path.isAbsolute(common) && path.isAbsolute(file) && samePath(file, expected)) {
      const { dirs } = parentChain(fs, fs.realpathSync.native(common), file);
      registration = { file, parents: dirs, info: dirs.get(file) ?? directory(fs, file) };
    }
    requireThat(created && located?.exitCode === 0, 'Git could not register or identify the new worktree');
    host.gitOK(['read-tree', ref], { cwd: temp });
  } catch (error) {
    cleanup();
    throw new EnvironmentError(`Could not create isolated worktree: ${error.message}`);
  }
  try {
    materialize(host, temp, ref, sanitizeBuild);
    return { root: temp, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

const STATUS = ['status', '--porcelain', '--untracked-files=all'];
const BINDINGS = ['src/ipc/bindings', 'companion/src/ccp/bindings'];
const FE_STATUS = ['status', '--porcelain', '--', FE_BASELINE];
const LOCKFILES = ['package-lock.json', 'companion/package-lock.json'];

function ensureDeps(host, inputs, project) {
  const prefix = project ? `${project}/` : '';
  const name = `${prefix}node_modules`;
  const dir = fileAt(host.root, name);
  parentChain(host.fs, host.root, dir);
  const lock = parseJson(inputs.get(`${prefix}package-lock.json`).bytes, 'package-lock.json');
  const installed = parseJson(readStable(host.fs, host.root, path.join(dir, '.package-lock.json')).bytes, 'installed lockfile');
  requireThat(lock.lockfileVersion === installed.lockfileVersion && isObject(installed.packages) && isObject(lock.packages),
    `${name}: npm ci lock data is missing`);
  requireThat(Object.keys(installed.packages).length > 0 &&
    Object.entries(installed.packages).every(([key, entry]) => safeRelative(key) && Object.hasOwn(lock.packages, key) &&
      ['version', 'integrity', 'resolved', 'link'].every((field) => entry[field] === lock.packages[key][field])),
  `${name}: installed dependencies do not match the bound lockfile`);
  for (const dep of project ? ['vite', 'vitest', '@playwright/test'] : ['vite', 'vitest', 'eslint']) {
    requireThat(installed.packages[`node_modules/${dep}`], `${name}: missing ${dep}; run npm ci`);
    const installedPkg = readStable(host.fs, host.root, path.join(dir, dep, 'package.json')).bytes;
    requireThat(parseJson(installedPkg, dep).version === installed.packages[`node_modules/${dep}`].version, `${name}: ${dep} version mismatch`);
  }
  return dir;
}

function copyDeps(host, source, iso, project) {
  const { fs } = host;
  const dest = path.join(iso, project, 'node_modules');
  const exclude = new Set(['.cache', '.vite', '.vite-temp', '.npmrc', '.env', '.env.production', '.env.development', '.env.test']);
  fs.cpSync(source, dest, {
    recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true,
    filter(file) {
      const name = path.basename(file);
      if (exclude.has(name) || isEnvLocal(name)) return false;
      const info = lstat(fs, file);
      requireThat(info, 'Dependency disappeared during copy');
      if (info.isSymbolicLink()) {
        const target = fs.readlinkSync(file);
        requireThat(!path.isAbsolute(target) && inside(source, path.resolve(path.dirname(file), target)) &&
          inside(source, fs.realpathSync.native(file)), 'Dependency symlink is not private to node_modules');
      } else requireThat(info.isFile() || info.isDirectory(), 'Unexpected dependency file type');
      return true;
    },
  });
}

const BLOB_CHECKS = [
  ['companion_devices', 'sign_pub_spki', 'sign_pub_spki IS NULL OR length(CAST(sign_pub_spki AS BLOB)) BETWEEN 64 AND 256', 624],
  ['companion_devices', 'webauthn_pub_spki', 'webauthn_pub_spki IS NULL OR length(CAST(webauthn_pub_spki AS BLOB)) BETWEEN 64 AND 256', 626],
  ['companion_settings', 'relay_url', "relay_url IS NULL OR (relay_url LIKE 'wss://%' AND length(CAST(relay_url AS BLOB)) <= 512)", 665],
  ['companion_settings', 'gateway_static_pub', 'gateway_static_pub IS NULL OR length(CAST(gateway_static_pub AS BLOB)) = 64', 671],
  ['companion_settings', 'dtls_cert_fp', 'dtls_cert_fp IS NULL OR length(CAST(dtls_cert_fp AS BLOB)) = 64', 672],
  ['companion_settings', 'vapid_public_key', 'vapid_public_key IS NULL OR length(CAST(vapid_public_key AS BLOB)) BETWEEN 86 AND 88', 673],
  ['companion_pairings', 'id', 'length(CAST(id AS BLOB)) = 22', 685],
  ['companion_pairings', 'psk_sha256', 'length(CAST(psk_sha256 AS BLOB)) = 64', 686],
  ['companion_outbox', 'summary_json', 'json_valid(summary_json) AND length(CAST(summary_json AS BLOB)) <= 2048', 707],
  ['companion_sessions', 'id', 'length(CAST(id AS BLOB)) = 32', 716],
  ['companion_push_subscriptions', 'endpoint', "endpoint LIKE 'https://%' AND length(CAST(endpoint AS BLOB)) <= 2048", 733],
  ['companion_push_subscriptions', 'p256dh', 'length(CAST(p256dh AS BLOB)) BETWEEN 86 AND 88', 735],
  ['companion_push_subscriptions', 'auth_secret', 'length(CAST(auth_secret AS BLOB)) BETWEEN 22 AND 24', 736],
  ['orchestration_runs', 'budget_json', "budget_json IS NULL OR (json_valid(budget_json) AND json_extract(budget_json, '$.v') = 1 AND json_extract(budget_json, '$.maxTokens') >= 0 AND length(CAST(budget_json AS BLOB)) <= 4096)", 744],
  ['orchestration_runs', 'origin_json', 'origin_json IS NULL OR (json_valid(origin_json) AND length(CAST(origin_json AS BLOB)) <= 1024)', 749],
  ['sandbox_merges', 'shadow_sha', 'shadow_sha IS NULL OR length(CAST(shadow_sha AS BLOB)) IN (40, 64)', 751],
  ['sandbox_merges', 'post_merge_state', 'post_merge_state IS NULL OR length(CAST(post_merge_state AS BLOB)) = 64', 753],
  ['sandbox_merges', 'rollback_request_id', 'rollback_request_id IS NULL OR length(CAST(rollback_request_id AS BLOB)) BETWEEN 16 AND 128', 756],
];
const DECISION_SHAPE = [
  ['note', 'note TEXT CHECK (note IS NULL OR length(note) <= 2000)', 786, 'verbatimNote'],
  ['request_id', 'request_id TEXT CHECK (request_id IS NULL OR length(request_id) BETWEEN 1 AND 128)', 794, 'verbatimRequestId'],
];
const VERBATIM = '-- shape kept verbatim';

function lexDdl(sql) {
  const tokens = [];
  const markers = new Map();
  const scanner = /\s+|--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[\p{L}_][\p{L}\p{N}_$]*|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|<=|>=|<>|!=|==|\|\||<<|>>|[-+*%&~|/=<>.,();]/iuy;
  let line = 1;
  let previousEnd = 0;
  while (previousEnd < sql.length) {
    scanner.lastIndex = previousEnd;
    requireThat(!sql.startsWith('/*', previousEnd) || sql.indexOf('*/', previousEnd + 2) >= 0, `Unclosed SQL comment at line ${line}`);
    const match = scanner.exec(sql);
    requireThat(match, `Invalid or unclosed SQL token at line ${line}`);
    const [raw] = match;
    const start = raw[0];
    if (raw.startsWith('--')) {
      if (raw.trimEnd() === VERBATIM) markers.set(line, tokens.at(-1));
    } else if (!/^\s/.test(raw) && !raw.startsWith('/*')) {
      const kind = start === "'" ? 'string' : ['"', '`', '['].includes(start) ? 'quoted'
        : /^[\p{L}_]/u.test(raw) ? 'word' : 'literal';
      const value = kind === 'quoted'
        ? raw.slice(1, -1).replaceAll(start + start, start).toLowerCase()
        : kind === 'word' ? raw.toLowerCase() : raw;
      tokens.push({ value, kind, line, index: tokens.length });
    }
    line += (raw.match(/\r\n?|\n/g) ?? []).length;
    previousEnd = scanner.lastIndex;
  }
  return { tokens, markers };
}

const keyword = (token, word) => token?.kind === 'word' && token.value === word;
const symbol = (token, value) => token?.kind === 'literal' && token.value === value;
const identifier = (token) => ['word', 'quoted'].includes(token?.kind);
const DDL_KEYWORDS = new Set('null is or and not in like between check cast as blob text integer json_valid json_extract strict without rowid'.split(' '));
const ddlNorm = (tokens) => tokens.map(({ kind, value }) => kind === 'quoted' &&
  (DDL_KEYWORDS.has(value) || !/^[\p{L}_][\p{L}\p{N}_$]*$/u.test(value)) ? `"${value.replaceAll('"', '""')}"` : value);
const ddlAnchor = (line) => `unified-plan.md:${line}`;
const lengthAt = (tokens, i) => identifier(tokens[i]) && tokens[i].value === 'length' && symbol(tokens[i + 1], '(');

function groupEnd(tokens, at) {
  requireThat(symbol(tokens[at], '('), 'Expected SQL group');
  let depth = 0;
  for (let i = at; i < tokens.length; i += 1) {
    if (symbol(tokens[i], '(')) depth += 1;
    if (symbol(tokens[i], ')') && --depth === 0) return i;
  }
  throw new Error(`Unclosed SQL group at line ${tokens[at].line}`);
}

function* statements(tokens) {
  let start = 0;
  let inTrigger = false;
  let depth = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (symbol(token, '(')) depth += 1;
    if (symbol(token, ')')) depth -= 1;
    requireThat(depth >= 0, `Unbalanced SQL group at line ${token.line}`);
    if (depth !== 0) continue;
    if (keyword(token, 'begin') && keyword(tokens[start], 'create')) {
      const kind = ['temp', 'temporary'].some((word) => keyword(tokens[start + 1], word)) ? start + 2 : start + 1;
      if (keyword(tokens[kind], 'trigger')) inTrigger = true;
    }
    if (inTrigger && keyword(token, 'end') && symbol(tokens[i - 1], ';') && symbol(tokens[i + 1], ';')) inTrigger = false;
    if (!inTrigger && symbol(token, ';')) {
      if (i > start) yield tokens.slice(start, i);
      start = i + 1;
    }
  }
  requireThat(!inTrigger && depth === 0, 'Unclosed SQL statement or trigger');
  if (start < tokens.length) yield tokens.slice(start);
}

function sqlName(tokens, i) {
  requireThat(identifier(tokens[i]), 'Expected SQL identifier');
  if (symbol(tokens[i + 1], '.')) {
    requireThat(identifier(tokens[i + 2]), 'Expected qualified SQL identifier');
    return { name: tokens[i + 2].value, end: i + 3 };
  }
  return { name: tokens[i].value, end: i + 1 };
}

function* definitions(tokens) {
  for (const stmt of statements(tokens)) {
    if (keyword(stmt[0], 'create')) {
      let i = ['temp', 'temporary'].some((word) => keyword(stmt[1], word)) ? 2 : 1;
      if (!keyword(stmt[i++], 'table')) continue;
      if (keyword(stmt[i], 'if') && keyword(stmt[i + 1], 'not') && keyword(stmt[i + 2], 'exists')) i += 3;
      const { name, end } = sqlName(stmt, i);
      const last = groupEnd(stmt, end);
      const suffix = ddlNorm(stmt.slice(last + 1)).join(' ');
      requireThat(['', 'strict', 'without rowid', 'strict , without rowid', 'without rowid , strict'].includes(suffix),
        `${name}: unexpected tokens after CREATE TABLE`);
      const items = [];
      let start = end + 1;
      for (let at = start; at <= last; at += 1) {
        if (at === last || symbol(stmt[at], ',')) {
          requireThat(at > start, `${name}: empty table definition`);
          items.push(stmt.slice(start, at));
          start = at + 1;
        } else if (symbol(stmt[at], '(')) at = groupEnd(stmt, at);
      }
      yield { name, items, create: true };
    } else if (keyword(stmt[0], 'alter') && keyword(stmt[1], 'table')) {
      const { name, end } = sqlName(stmt, 2);
      if (keyword(stmt[end], 'add')) {
        const start = end + (keyword(stmt[end + 1], 'column') ? 2 : 1);
        requireThat(identifier(stmt[start]), `${name}: missing ALTER TABLE column`);
        yield { name, items: [stmt.slice(start)], create: false };
      } else requireThat(keyword(stmt[end], 'rename'), `${name}: unrecognized ALTER TABLE statement`);
    }
  }
}

export function checkDdl(bytes) {
  const metrics = { lengthCalls: 0, castBlob: 0, matchedChecks: 0, verbatimExceptions: 0, verbatimNote: 0, verbatimRequestId: 0, violations: 0 };
  const issues = [];
  try {
    requireThat(bytes != null, `Missing ${DDL}`);
    const { tokens, markers } = lexDdl(typeof bytes === 'string' ? bytes : textOf(bytes));
    const checked = new Set();
    const consumedMarkers = new Set();
    const calls = new Map();
    const declarationCount = new Map();
    const declarations = new Map();
    const checks = new Map();
    for (const { name, items, create } of definitions(tokens)) {
      if (create) declarationCount.set(name, 1 + (declarationCount.get(name) ?? 0));
      for (const item of items) {
        const tableCheck = ['constraint', 'check', 'foreign', 'primary', 'unique'].some((word) => keyword(item[0], word));
        requireThat(identifier(item[0]), `${name}: invalid column or constraint at line ${item[0].line}`);
        const col = tableCheck ? '<table>' : item[0].value;
        const key = `${name}.${col}`;
        const prior = declarations.get(key) ?? [];
        prior.push({ item, create });
        declarations.set(key, prior);
        for (const token of item) if (lengthAt(tokens, token.index)) calls.set(token.index, key);
        for (let i = tableCheck ? 0 : 1; i < item.length; i += 1) {
          if (keyword(item[i], 'constraint')) {
            requireThat(identifier(item[++i]), `${key}: missing named constraint identifier`);
          } else if (keyword(item[i], 'check')) {
            const close = groupEnd(item, i + 1);
            const matches = checks.get(key) ?? [];
            matches.push({ expr: item.slice(i + 2, close), line: item[i].line });
            checks.set(key, matches);
            i = close;
          } else if (symbol(item[i], '(')) i = groupEnd(item, i);
        }
      }
    }
    for (const [table, column, expected, anchor] of BLOB_CHECKS) {
      const key = `${table}.${column}`;
      const options = checks.get(key) ?? [];
      const expectedTokens = ddlNorm(lexDdl(expected).tokens);
      const exact = options.filter(({ expr }) => isDeepStrictEqual(ddlNorm(expr), expectedTokens));
      if (exact.length === 1 && declarations.get(key)?.length === 1 && (declarationCount.get(table) ?? 0) <= 1) {
        metrics.matchedChecks += 1;
        for (const token of exact[0].expr) if (lengthAt(tokens, token.index)) checked.add(token.index);
      } else {
        const actual = options.map(({ line, expr }) => `line ${line}: ${ddlNorm(expr).join(' ')}`).join(' / ') || ddlAnchor(anchor);
        issues.push(`${key} [${actual}]: expected exactly one CHECK (${expected})`);
      }
    }
    for (const [col, expected, anchor, metric] of DECISION_SHAPE) {
      const key = `decisions_v12.${col}`;
      const defs = declarations.get(key) ?? [];
      const item = defs[0]?.item;
      const call = item?.find(({ index }) => lengthAt(tokens, index));
      const marker = markers.get(call?.line);
      const last = item?.at(-1);
      const markerBelongs = marker && (marker === last || (marker.index === last.index + 1 && symbol(marker, ',')));
      if (declarationCount.get('decisions_v12') === 1 && defs.length === 1 && defs[0].create && call &&
          markerBelongs && !consumedMarkers.has(call.line) && isDeepStrictEqual(ddlNorm(item), ddlNorm(lexDdl(expected).tokens))) {
        metrics[metric] = 1;
        metrics.verbatimExceptions += 1;
        checked.add(call.index);
        consumedMarkers.add(call.line);
      } else {
        issues.push(`${key} [${call ? `line ${call.line}: ${ddlNorm(item).join(' ')}` : ddlAnchor(anchor)}]: expected ${expected} and same-line ${VERBATIM}`);
      }
    }
    for (const line of markers.keys()) if (!consumedMarkers.has(line)) issues.push(`Unexpected verbatim marker at line ${line}`);
    for (const token of tokens) {
      const i = token.index;
      if (!lengthAt(tokens, i)) continue;
      metrics.lengthCalls += 1;
      if (keyword(tokens[i + 2], 'cast') && symbol(tokens[i + 3], '(') && identifier(tokens[i + 4]) &&
          keyword(tokens[i + 5], 'as') && keyword(tokens[i + 6], 'blob') &&
          symbol(tokens[i + 7], ')') && symbol(tokens[i + 8], ')')) metrics.castBlob += 1;
      if (!checked.has(i)) issues.push(`${calls.get(i) ?? 'outside a column constraint'}: unexpected length call at line ${token.line}`);
    }
  } catch (error) {
    issues.push(error.message);
  }
  metrics.violations = issues.length;
  return { pass: !issues.length && metrics.matchedChecks === 18 && metrics.castBlob === 18 && metrics.verbatimExceptions === 2, metrics, issues };
}

const zeroCounts = () => ({ passed: 0, failed: 0, ignored: 0, skipped: 0, flaky: 0 });

function cargoTargetHeaders(stderr) {
  return [...stderr.toString().replaceAll('\\', '/').matchAll(
    /^[ \t]*(?:Running (?:unittests )?([^\r\n]+?) \([^\r\n]+\)|(Doc-tests [^\r\n]+))\r?$/gm)]
    .map(([, binary, doctest]) => binary ?? doctest);
}

export function checkCargo(result, targets = []) {
  const lines = result.stdout.toString().match(/^test result:[^\r\n]*/gm) ?? [];
  const rows = lines.map((line) => line.match(
    /^test result: (ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored; \d+ measured; (\d+) filtered out(?:;[^\r\n]*)?$/));
  const complete = rows.length > 0 && rows.every(Boolean);
  const metrics = zeroCounts();
  let filtered = 0;
  for (const row of rows) {
    if (!row) continue;
    const [, , passed, failed, ignored, filteredOut] = row;
    metrics.passed += Number(passed);
    metrics.failed += Number(failed);
    metrics.ignored += Number(ignored);
    filtered += Number(filteredOut);
  }
  const headers = cargoTargetHeaders(result.stderr);
  const filteredByTarget = complete && headers.length === rows.length && new Set(headers).size === headers.length
    ? Object.fromEntries(headers.map((name, i) => [name, Number(rows[i][5])])) : null;
  const binaries = headers.map((name) => /\/([^/()\s]+)\.rs$/.exec(name)?.[1]);
  const byTarget = !targets.length || (filteredByTarget !== null && targets.length === binaries.length &&
    targets.every((target) => binaries.filter((name) => name === target).length === 1 && Number(rows[binaries.indexOf(target)]?.[2]) > 0));
  return {
    pass: result.exitCode === 0 && complete && metrics.passed > 0 && rows.every((row) => row[1] === 'ok') &&
      metrics.failed === 0 && metrics.ignored === 0 && byTarget,
    metrics, filtered, filteredByTarget,
  };
}

const CCP_IGNORED_TESTS = {
  'src/lib.rs': ['noise::tests::regenerate_vectors'],
  'tests/crypto_vectors.rs': ['regenerate_vectors'],
  'tests/frame_jcs_wire.rs': ['regenerate_vectors'],
};

export function checkCcpIgnoredList(result) {
  const headers = cargoTargetHeaders(result.stderr);
  const sections = [];
  let tests = [];
  for (const line of result.stdout.toString().split(/\r?\n/)) {
    if (!line.trim()) continue;
    const summary = /^(\d+) tests?, (\d+) benchmarks?$/.exec(line);
    if (summary) {
      requireThat(Number(summary[1]) === tests.length && Number(summary[2]) === 0,
        `Unexpected arr-ccp ignored test list counts for ${headers[sections.length] ?? '(unheaded target)'}: ${line}`);
      sections.push(tests);
      tests = [];
    } else {
      const entry = /^(.+): test$/.exec(line);
      requireThat(entry, `Unexpected arr-ccp ignored test list line: ${line}`);
      tests.push(entry[1]);
    }
  }
  requireThat(!tests.length, 'Unterminated arr-ccp ignored test list section');
  requireThat(headers.length === sections.length && new Set(headers).size === headers.length,
    `Expected one arr-ccp ignored list section per unique Cargo target; got ${sections.length} sections for ${JSON.stringify(headers)}`);
  const entries = headers.map((target, i) => [target, sections[i]]);
  const nonemptyLists = Object.fromEntries(entries.filter(([, names]) => names.length > 0));
  requireThat(isDeepStrictEqual(nonemptyLists, CCP_IGNORED_TESTS),
    `Unexpected arr-ccp ignored test list by target: expected ${JSON.stringify(CCP_IGNORED_TESTS)}; got ${JSON.stringify(nonemptyLists)}`);
  return Object.fromEntries(entries);
}

export function checkVitest(doc, targets = []) {
  requireThat(doc?.success === true && natural(doc.numPassedTests) && doc.numPassedTests > 0 &&
    ['numFailedTests', 'numPendingTests', 'numTodoTests'].every((field) => doc[field] === 0) &&
    Array.isArray(doc.testResults), 'Vitest result is unsuccessful, empty or contains non-passing tests');
  const files = new Set();
  let count = 0;
  for (const suite of doc.testResults) {
    requireThat(nonempty(suite?.name) && suite.status === 'passed' && Array.isArray(suite.assertionResults) &&
      suite.assertionResults.length > 0 && suite.assertionResults.every((item) => item?.status === 'passed'), 'Invalid Vitest suite');
    const name = suite.name.replaceAll('\\', '/');
    requireThat(!files.has(name), 'Duplicate Vitest suite');
    files.add(name);
    count += suite.assertionResults.length;
  }
  requireThat(count === doc.numPassedTests && count === doc.numTotalTests &&
    targets.every((target) => [...files].filter((file) => file === target || file.endsWith(`/${target}`)).length === 1),
  'Vitest assertions or required files do not match the summary');
  return { ...zeroCounts(), passed: count };
}

// Each P02 scenario must supply a metric file and the same-attempt Playwright attachment.
const P02_TITLES = [
  [
    "relay disabled: Tailnet WSS only, zero relay traffic, unreachable hint within 10 s, Cache Storage holds only the app shell",
    "(a) controllable close: 20 rounds, P95 \u2264 3 s, 0 lost / 0 duplicated, per-round relay evidence",
    "(b) silent blackhole: 20 rounds, P95 \u2264 3 s, 0 lost / 0 duplicated, per-round relay evidence",
  ],
  [
    "@ references come only from project.files.search of an authorised project; foreign project, traversal and unsearched refs are refused with zero writes",
    "MC tiles: quick ask / plan-only are T1 slide confirms, sandbox / race are T2 biometrics; direct and advanced are hidden without direct_write_dispatch; notBefore \u2192 -32602; budget cap enforced; zero writes",
    "quick ask (run.start) and plan-only (orch.start plan_only) really dispatch after a T1 slide confirm",
    "T2 modes (sandbox delivery / race) enter the WYSIWYS screen with a registered passkey",
    "dispatch switch off on the computer greys out the whole composer and the gateway refuses dispatch; switching it back on restores both",
    "budget.warn (80 %) and budget.exceeded come from real span_usage; M4 renders the exceeded card; raise_budget is a T2 signature \u2014 over the device cap refused, within the cap committed once",
  ],
  [
    "desktop first \u2192 the phone submission hits DECISION_STALE with the complete winner detail; zero writes for the loser",
    "phone first \u2192 the desktop resolution is refused as stale; the phone is the only committed winner",
    "gap: true on the first hello \u2192 full inbox refresh; events produced while disconnected are replayed as \u201c\u5df2\u8865\u9f50 N \u6761\u201d after reconnecting",
    "the phone submits on M3 after the desktop already resolved \u2192 M9 shows \u201c\u5df2\u5728 \u7535\u8111 \u4e8e HH:mm \u5904\u7406\u201d with state / rev / channel / time / choice",
  ],
  [
    "revocation reaches the phone in < 1 s per round: wipe IndexedDB keys, back to M1, first T1 afterwards refused",
    "no WebAuthn off switch anywhere; source and build never mention requireWebauthnT2 / notBefore; the gateway reports the lock",
    "without a registered passkey every T2 action is refused by the gateway (TierExceeded): no WYSIWYS prompt, no challenge, zero business writes",
    "a valid \u2264 64 B count shows only \u201cKordox\uff1aN \u9879\u5f85\u4f60\u5904\u7406\u201d; every malformed payload shows no notification",
    "T2 orch.start{sandbox_write} through the real M7 screen: field-by-field view, local digests equal the gateway challenge, one business write",
    "negative matrix: nonce replay over a new outer session, TTL at 119/120/121 s, \u2265 8 concurrent same-nonce submissions, UV = 0, wrong RP ID, changed digest, missing assertion \u2014 each refused on its real branch with zero business writes",
    "partial-T3: merge.apply with > 50 out-of-scope paths (truncated summary restored from merge.preview pages, pathsDigest bound) and worktree.discard{snapshot} complete with WebAuthn + the 4-digit code",
    "merge.rollback succeeds inside the 15 min window and is refused (RollbackWindowClosed \u2192 pc_only) after it; a counter rollback auto-revokes on the same path",
  ],
];
const P02_METRICS = [
  [['v02', 0], ['v01-close', 1], ['v01-blackhole', 2]],
  [['v03-search', 0], ['v05-modes', 1], ['v05-t1-dispatch', 2], ['v05-t2-entry', 3],
    ['v05-dispatch-switch', 4], ['v05-budget-cards', 5]],
  [['v06-desktop-first', 0], ['v06-phone-first', 1], ['v06-resume-gap', 2], ['v06-m9-receipt', 3]],
  [['v04-revocation', 0], ['v07-hard-lock', 1], ['v07-no-passkey-refused', 2], ['v07-sw-push-privacy', 3],
    ['v07-orch-sandbox-t2', 4], ['v07-negative-matrix', 5], ['v07-partial-t3', 6], ['v07-rollback-and-counter', 7]],
];

// A shape requires exactly its registered keys; values are exact literals or predicates.
function matchesShape(doc, shape) {
  return keysAre(doc, Object.keys(shape)) && Object.entries(shape).every(([key, expected]) =>
    typeof expected === 'function' ? expected(doc[key]) : isDeepStrictEqual(doc[key], expected));
}

const metricList = (field, names, shape) => (items) => Array.isArray(items) && items.length === names.length &&
  names.every((name) => items.some((item) => matchesShape(item, { [field]: name, ...shape })));
const raceRounds = (shape) => (rounds) => Array.isArray(rounds) && rounds.length === 3 &&
  rounds.every((sample, index) => matchesShape(sample, { round: index + 1, ...shape }));
const sortedMatches = (expected) => (value) => Array.isArray(value) && value.every(nonempty) &&
  isDeepStrictEqual([...value].sort(), expected);
const positiveMillis = (value) => millis(value) && value > 0;
const clock24 = (value) => matches(value, /^(?:[01]\d|2[0-3]):[0-5]\d$/);

const P02_SHAPES = {
  'v03-search': {
    authorizedProjectCount: 1, ownPaths: (paths) => Array.isArray(paths) && paths.length > 0 && paths.every(nonempty),
    foreignCode: 'GUARD_FORBIDDEN', foreignReason: 'OutsideProjectScope', traversalRefused: true,
    unsearchedRefused: true, escapingRefused: true, foreignRunCode: 'GUARD_FORBIDDEN',
    foreignRunReason: 'OutsideProjectScope', zeroWritesConfirmed: true,
  },
  'v05-modes': {
    tiles: { quickAsk: 'slide', planOnly: 'slide', sandbox: 'biometric', race: 'biometric' },
    hiddenWithoutGrant: ['direct_write_dispatch', 'advanced'], budgetCapMax: 200_000, notBeforeRpcCode: -32602,
    notBeforeData: { field: 'notBefore', reason: 'reserved' }, budgetCapCode: 'GUARD_FORBIDDEN',
    budgetCapReason: 'BudgetCapExceeded', zeroWritesConfirmed: true,
  },
  'v05-t1-dispatch': {
    rawRunStartOk: true, rawOrchPlanOnlyOk: true,
    uiDispatches: metricList('action', ['run.start', 'run.dispatch'], {
      title: nonempty, requestId: nonempty, webauthnUsed: false, businessWrites: 1,
    }),
  },
  'v05-t2-entry': { mode: 'sandbox_write', action: 'orch.start', wysiwysEntered: true },
  'v05-dispatch-switch': {
    disabledDeviceFlag: 0, helloAllowTaskDispatchWhenOff: false, gatewayRefusalCode: 'GUARD_FORBIDDEN',
    gatewayRefusalReason: 'TaskDispatchDisabled', zeroWritesWhenOff: true, restoredDeviceFlag: 1, uiRestoredEnabled: true,
  },
  'v05-budget-cards': {
    warn: { consumedTokens: 80_000, maxTokens: 100_000, opens: 'budget', hasDecisionId: false, spanUsageDelta: 1, decisionsDelta: 0 },
    exceeded: { consumedTokens: 100_000, maxTokens: 100_000, opens: 'budget', tier: 't2', rev: 0,
      raisesRaiseBudgetOption: true, spanUsageDelta: 2, decisionsDelta: 1 },
    overCapRaise: { requestedMaxTokens: 200_001, rpcCode: 'GUARD_FORBIDDEN', rpcReason: 'MissingCapability', businessWrites: 0 },
    withinCapRaise: { committedMaxTokens: 110_000, webauthnUsed: true, businessWrites: 1,
      state: 'resolved', actorChannel: 'companion_direct', choice: 'raise_budget' },
  },
  'v06-desktop-first': {
    direction: 'desktop_first',
    rounds: raceRounds({ desktopState: 'resolved', phoneRpcCode: 'DECISION_STALE', loserBusinessWrites: 0,
      winnerCount: 1, winnerChannel: 'desktop', detail: (detail) => matchesShape(detail, {
        state: 'resolved', actorChannel: 'desktop', choice: 'stop', currentRev: natural, resolvedAt: positiveMillis,
      }) }),
  },
  'v06-phone-first': {
    direction: 'phone_first',
    rounds: raceRounds({ phoneOk: true, phoneBusinessWrites: 1, desktopStatus: 400, desktopBusinessWritesAdded: 0,
      winnerState: 'resolved', winnerChannel: 'companion_direct', winnerCount: 1 }),
  },
  'v06-resume-gap': {
    gapInitialInboxCount: 3, outboxStart: natural, outboxTotal: natural, replayedCount: 4,
    resumedFrom: natural, afterSeq: natural, listedSeqs: Array.isArray,
  },
  'v06-m9-receipt': {
    pendingSummaryType: 'decision.pending', pendingRev: natural, typedOptionIds: sortedMatches(['resume', 'stop']),
    recommendedIds: ['stop'], optionKeys: ['id', 'recommended', 'title'], desktopResolvedAt: positiveMillis,
    staleState: 'resolved', shownClock: clock24, expectedClock: clock24,
    staleReason: 'DECISION_STALE', staleBusinessWrites: 0, zeroWritesConfirmed: true,
  },
  'v07-hard-lock': { sourceHits: 0, distHits: 0, routeHits: 0, gatewayLocked: true },
  'v07-no-passkey-refused': {
    uiRefused: true, wysiwysCount: 0, zeroWritesConfirmed: true,
    transports: metricList('method', ['merge.apply', 'orch.start'], {
      rpcCode: 'GUARD_FORBIDDEN', rpcReason: 'TierExceeded', challengeIssued: false, businessWrites: 0,
    }),
  },
  'v07-sw-push-privacy': {
    validTitles: ['Kordox\uff1a3 \u9879\u5f85\u4f60\u5904\u7406', 'Kordox\uff1a99+ \u9879\u5f85\u4f60\u5904\u7406'],
    malformedCount: (value) => natural(value) && value >= 10, malformedNotificationsShown: 0,
  },
  'v07-orch-sandbox-t2': { mode: 'sandbox_write', m7Entered: true, webauthnUsed: true, outcome: 'succeeded', businessWrites: 1 },
  'v07-negative-matrix': {
    noncesTested: true, replayRefused: true, boundary119Accepted: true, boundary120Accepted: false, boundary121Expired: true,
    concurrentSameNonceCount: (value) => natural(value) && value >= 8, concurrentSucceededCount: 1,
    uv0Refused: true, wrongRpIdRefused: true, changedDigestRefused: true, missingAssertionRefused: true, zeroExtraWritesConfirmed: true,
  },
  'v07-partial-t3': {
    mergeOutOfScopePathsCount: (value) => natural(value) && value > 50, mergeSucceeded: true, mergeBusinessWrites: 1,
    pathsDigestBound: true, pagesRestored: true, webauthnUsed: true, confirmCodeUsed: true,
    discardSnapshotSucceeded: true, discardBusinessWrites: 1,
  },
  'v07-rollback-and-counter': {
    inWindowSucceeded: true, inWindowBusinessWrites: 1, outOfWindowReason: 'RollbackWindowClosed', counterRegressClosed: true,
    closingReason: 'DEVICE_REVOKED', auditForbiddenReason: 'WebAuthnCounterRegressed', counterBusinessWrites: 0,
    deviceRevokeReason: 'counter_regressed',
  },
};

function checkSummary(summary, values) {
  const sorted = [...values].sort((a, b) => a - b);
  const n = values.length;
  const expected = { n, min: sorted[0], p50: sorted[Math.ceil(n * 0.5) - 1], p95: sorted[Math.ceil(n * 0.95) - 1], max: sorted.at(-1) };
  requireThat(isDeepStrictEqual(summary, expected), 'Metric summary does not match nearest-rank samples');
}

function checkP02Metric(name, doc) {
  if (Object.hasOwn(P02_SHAPES, name)) {
    requireThat(matchesShape(doc, P02_SHAPES[name]), `${name}: missing or invalid scenario evidence`);
    if (name === 'v05-t1-dispatch') {
      requireThat(doc.uiDispatches[0].requestId !== doc.uiDispatches[1].requestId, `${name}: dispatch request IDs must differ`);
    }
    if (name === 'v06-resume-gap') {
      const { outboxStart, outboxTotal, resumedFrom, afterSeq, listedSeqs } = doc;
      requireThat(outboxTotal === outboxStart + 4 && resumedFrom === outboxStart && afterSeq === outboxTotal &&
        isDeepStrictEqual(listedSeqs, [1, 2, 3, 4].map((offset) => outboxStart + offset)), `${name}: inconsistent outbox replay sequence`);
    }
    if (name === 'v06-m9-receipt') requireThat(doc.shownClock === doc.expectedClock, `${name}: receipt clock mismatch`);
    return;
  }
  if (name === 'v02') {
    requireThat(keysAre(doc, ['unreachableHintMs', 'budgetMs', 'relayRound', 'relayConnections', 'relayForwardedFrames',
      'shellCache', 'cachedEntries', 'nonShellRequests']) && millis(doc.unreachableHintMs) &&
      doc.budgetMs === 10_000 && doc.unreachableHintMs <= doc.budgetMs &&
      natural(doc.relayRound) && doc.relayConnections === 0 && doc.relayForwardedFrames === 0 &&
      matches(doc.shellCache, /^kordox-shell-[0-9a-f]{16}$/) && natural(doc.cachedEntries) && doc.cachedEntries > 0 &&
      natural(doc.nonShellRequests) && doc.nonShellRequests > 0, 'V-02: invalid relay-off, cache or offline evidence');
    return;
  }
  if (name === 'v04-revocation') {
    requireThat(keysAre(doc, ['budgetMs', 'summary', 'rounds']) && doc.budgetMs === 1_000 &&
      Array.isArray(doc.rounds) && doc.rounds.length === 5, 'V-04: missing revocation rounds');
    for (const [index, sample] of doc.rounds.entries()) {
      requireThat(keysAre(sample, ['round', 'latencyMs', 'ackMs', 't1Refused']) && sample.round === index + 1 &&
        millis(sample.latencyMs) && sample.latencyMs < 1_000 && millis(sample.ackMs) && sample.ackMs <= sample.latencyMs &&
        matches(sample.t1Refused, /^(?:handshake:\S[\s\S]*|rpc:(?!null$|undefined$)\S+)$/),
      `V-04: invalid revocation sample ${index + 1}`);
    }
    checkSummary(doc.summary, doc.rounds.map(({ latencyMs }) => latencyMs));
    return;
  }
  requireThat(keysAre(doc, ['mode', 'rounds', 'clock', 'p95BudgetMs', 'summary', 'samples']) &&
    doc.mode === name.slice('v01-'.length) && doc.rounds === 20 && doc.p95BudgetMs === 3_000 && nonempty(doc.clock) &&
    Array.isArray(doc.samples) && doc.samples.length === 20, 'V-01: missing or invalid failover rounds');
  const counts = ['firstMissingSeq', 'finalSeq', 'resumedFrom', 'replayed', 'events', 'relayRound', 'gwFrames', 'appFrames'];
  for (const [index, sample] of doc.samples.entries()) {
    requireThat(keysAre(sample, ['round', 'latencyMs', 'ackMs', 'eventsPerSecond', 'mailboxHash', ...counts]) &&
      sample.round === index + 1 && counts.every((field) => natural(sample[field])) &&
      millis(sample.latencyMs) && millis(sample.ackMs) && sample.ackMs <= sample.latencyMs &&
      sample.resumedFrom < sample.firstMissingSeq && sample.firstMissingSeq <= sample.finalSeq &&
      sample.replayed === sample.finalSeq - sample.resumedFrom &&
      sample.events > 0 && millis(sample.eventsPerSecond) && sample.gwFrames > 0 && sample.appFrames > 0 &&
      matches(sample.mailboxHash, /^[0-9a-f]{12}\u2026$/), `V-01: invalid failover sample ${index + 1}`);
  }
  checkSummary(doc.summary, doc.samples.map(({ latencyMs }) => latencyMs));
  requireThat(doc.summary.p95 <= 3_000, 'V-01: failover P95 exceeds 3000 ms');
}

export function checkE2e(ac, report, readMetric, statusFile) {
  const stats = report?.stats;
  requireThat(natural(stats?.expected) && stats.expected > 0 && stats.unexpected === 0 && stats.skipped === 0 &&
    stats.flaky === 0 && Array.isArray(report.errors) && report.errors.length === 0 && Array.isArray(report.suites),
  'Playwright summary is unsuccessful, empty or contains non-passing tests');
  const spec = `ac${ac}.spec.ts`;
  const titles = P02_TITLES[ac - 1];
  const registered = P02_METRICS[ac - 1];
  const status = new Map();
  const ids = new Set();
  const validFile = (file) => file === spec;
  const noAnnotations = (items) => Array.isArray(items) &&
    items.every((item) => nonempty(item?.type) && !['skip', 'fixme', 'fail', 'slow'].includes(item.type));
  const visit = (suites) => {
    for (const suite of suites) {
      requireThat(validFile(suite?.file) && Array.isArray(suite.specs) &&
        (suite.suites === undefined || Array.isArray(suite.suites)), 'Unexpected Playwright test suite');
      for (const item of suite.specs) {
        requireThat(validFile(item?.file) && item.ok === true && nonempty(item.id) && !ids.has(item.id) &&
          nonempty(item.title) && !status.has(item.title) && Array.isArray(item.tests) && item.tests.length === 1,
        'Playwright spec identity is missing, duplicated or from another spec');
        const [test] = item.tests;
        requireThat(test?.status === 'expected' && test.expectedStatus === 'passed' && noAnnotations(test.annotations) &&
          Array.isArray(test.results) && test.results.length === 1, 'Playwright test is not an unannotated first-attempt pass');
        const [result] = test.results;
        requireThat(result?.retry === 0 && result.status === 'passed' && noAnnotations(result.annotations ?? []) &&
          Array.isArray(result.attachments) && Array.isArray(result.errors) && result.errors.length === 0,
        'Playwright test result failed, was skipped or retried');
        const attachments = result.attachments.filter((item) => item?.contentType === 'application/json');
        const expected = registered.filter(([, index]) => titles[index] === item.title);
        requireThat(attachments.length === expected.length && expected.every(([name]) =>
          attachments.some((attachment) => attachment.name === `${name}.json`)), 'Wrong Playwright metric attachment for this test');
        ids.add(item.id);
        status.set(item.title, { id: item.id, title: item.title, attachments });
      }
      visit(suite.suites ?? []);
    }
  };
  visit(report.suites);
  requireThat(status.size === stats.expected && status.size === titles.length && titles.every((title) => status.has(title)),
    'Playwright counts or required P02 scenario coverage do not match');
  const metrics = [];
  const archives = new Map();
  for (const [name, index] of registered) {
    const { id, title, attachments: [attachment] } = status.get(titles[index]);
    const file = `${P02}/${name}.json`;
    const bytes = readMetric(file);
    requireThat(Buffer.isBuffer(bytes) && nonempty(attachment.body) && attachment.path === undefined &&
      bytes.toString('base64') === attachment.body, `${file}: file and same-attempt attachment differ`);
    const data = parseJson(bytes, file);
    checkP02Metric(name, data);
    metrics.push({ file, spec, id, title, scenario: name, data });
    archives.set(`${name}.json`, bytes);
  }
  return {
    counts: { ...zeroCounts(), passed: status.size },
    p02: {
      missing: 0, skipped: 0, failed: 0, metrics, statusReport: statusFile,
      assertions: [...status.values()].map(({ id, title }) => ({ id, title, spec })),
    },
    archives,
  };
}

const MANIFEST_SCHEMA = 'kordox.v12-m2-device-matrix/1';
const BUILD_ENV_SCHEMA = 'kordox.v12-m2-pwa-build-env/1';
const RUNTIME_SCHEMA = 'kordox.v12-m2-pwa-runtime/1';
const BUILD_ENV_FILE = 'pwa-build-env.json';
const RUNTIME_FILE = 'pwa-runtime.json';
const DEVICE_LOG = `${LOGS}/device.log`;
const DEVICE_CLASSES = {
  'ios17-pwa': ['ios17', /^iOS 17\b/, /^Safari \d+/],
  'ios18-pwa': ['ios18', /^iOS 18\b/, /^Safari \d+/],
  'android-chrome': ['android', /^Android \d+/, /^Chrome \d+/],
};
const GATEWAY_OS = ['windows-11', 'macos'];
const AUTHENTICATORS = ['face-id', 'fingerprint'];
const SAFE_DEVICE_K = /(?:keys?|tokens?|secrets?|passwords?|passwd|key[_-]?ids?|database[_-]?urls?|connection[_-]?strings?)$/i;
const stringSet = (values) => Array.isArray(values) && values.every(nonempty) && new Set(values).size === values.length;
const boolean = (value) => typeof value === 'boolean';
const MEASURED = {
  'AC-1': { switchCount: natural, failoverP95Ms: millis, lost: natural, duplicated: natural,
    directOnlyPaths: stringSet, relayConnsWhenOff: natural, offlineHintMs: millis },
  'AC-2': { modesDispatched: stringSet, budgetCap: (value) => natural(value) && value > 0, budgetCardShown: boolean,
    unauthorizedProjectHidden: boolean, directHiddenWithoutGrant: boolean },
  'AC-3': { clicks: natural, bothReceiptsVisible: natural, staleWithActorAndTime: boolean },
  'AC-4': { authenticator: (value) => AUTHENTICATORS.includes(value), t2MergeSigned: boolean,
    t3DiscardWithSnapshotSigned: boolean, revokeToDropMs: millis },
};

export function parseManifest(bytes) {
  return parseJson(bytes, 'device manifest', (key) => {
    requireThat(!SAFE_DEVICE_K.test(key), 'device manifest: forbidden key suffix');
  });
}

function utcTime(value) {
  if (!matches(value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/)) return NaN;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 19) === value.slice(0, 19) ? timestamp : NaN;
}

export function validateManifest(doc, directRoute) {
  requireThat(keysAre(doc, ['schema', 'directRoute', 'entries']) && doc.schema === MANIFEST_SCHEMA &&
    ['A', 'A-prime'].includes(doc.directRoute) && (!directRoute || doc.directRoute === directRoute) &&
    Array.isArray(doc.entries) && doc.entries.length === 12, 'R-6: invalid device matrix, route or entry count');
  const ids = new Set();
  const units = new Set();
  const gatewayCoverage = new Map();
  for (const entry of doc.entries) {
    requireThat(keysAre(entry, ['id', 'ac', 'scenario', 'device', 'gatewayOs', 'gatewayCommit', 'pwaBuildHash', 'media',
      'measured', 'privacyChecked', 'verdict', 'recordedAt', 'operatorRole']), 'R-6: invalid device entry fields');
    const id = /^dm-(ac[1-4])-(ios17|ios18|android)-\d{2}$/.exec(typeof entry.id === 'string' ? entry.id : '');
    const unit = DEVICE_CLASSES[entry.device?.class];
    const number = Number(id?.[1].slice(2));
    requireThat(id && entry.ac === `AC-${number}` && keysAre(entry.device, ['class', 'os', 'browser', 'installMode']) &&
      Array.isArray(unit) && id[2] === unit[0] && matches(entry.device.os, unit[1]) && matches(entry.device.browser, unit[2]) &&
      entry.device.installMode === 'home-screen' && nonempty(entry.scenario) && [...entry.scenario].length <= 120 &&
      GATEWAY_OS.includes(entry.gatewayOs) && matches(entry.gatewayCommit, HEX40) && matches(entry.pwaBuildHash, HEX64) &&
      typeof entry.privacyChecked === 'boolean' &&
      ['pass', 'fail'].includes(entry.verdict) && Number.isFinite(utcTime(entry.recordedAt)) &&
      matches(entry.operatorRole, /^qa-[a-z]$/), 'R-5/R-6: invalid device, build, date, role or matrix fields');
    requireThat(matchesShape(entry.measured, MEASURED[entry.ac]), `R-6: invalid measured fields or value types for ${entry.id}`);
    const cell = `${entry.ac}/${entry.device.class}`;
    requireThat(!ids.has(entry.id) && !units.has(cell), `R-6: repeated device entry or unit: ${cell}`);
    ids.add(entry.id);
    units.add(cell);
    const { media } = entry;
    requireThat(keysAre(media, ['file', 'sha256', 'bytes', 'durationSec']) && typeof media.file === 'string' &&
      safePart(media.file) && media.file.startsWith(entry.id) && !media.file.includes('..') && /\.(mp4|mov|webm)$/i.test(media.file) &&
      matches(media.sha256, HEX64) && natural(media.bytes) && media.bytes > 0 && millis(media.durationSec) && media.durationSec > 0,
    `R-4: invalid media metadata for ${entry.id}`);
    const coverage = gatewayCoverage.get(entry.ac) ?? new Set();
    coverage.add(entry.gatewayOs);
    gatewayCoverage.set(entry.ac, coverage);
  }
  requireThat(gatewayCoverage.size === 4 && [...gatewayCoverage.values()].every((os) => os.size === 2),
    'R-6: each AC requires both gateway systems');
  return doc.entries;
}

export function parseSpike(bytes) {
  const lines = (typeof bytes === 'string' ? bytes : textOf(bytes)).split(/\r?\n/);
  const heading = /^ {0,3}#{1,6}\s+(?:(?:\u00a7?\d+\.?|\u7b2c?\d+)\s*)?(?:\u7ed3\u8bba|Conclusion)\s*[:\uff1a]?\s*#*\s*$/i;
  const at = lines.findIndex((line) => heading.test(line));
  requireThat(at >= 0 && lines.slice(at + 1).every((line) => !heading.test(line)), 'R-1: missing or ambiguous spike conclusion heading');
  const first = lines.findIndex((line, index) => index > at && nonempty(line));
  requireThat(first > at && !/^\s*(?:\||#)/.test(lines[first]), 'R-1: missing spike conclusion paragraph');
  const paragraph = [];
  for (let i = first; i < lines.length && nonempty(lines[i]) && !/^\s*(?:\||#)/.test(lines[i]); i += 1) paragraph.push(lines[i]);
  const text = paragraph.join(' ').replace(/[\x60*]/g, '');
  const markers = [...text.matchAll(/(?<![\w-])(?:NO-GO|GO)(?![\w-])/g)];
  requireThat(markers.length === 1, 'R-1: the spike conclusion must contain exactly one GO or NO-GO marker');
  if (markers[0][0] === 'GO') {
    requireThat(!/\bNO\s*[-\u2010-\u2015]\s*$/.test(text.slice(0, markers[0].index)), 'R-1: malformed NO-GO marker');
    return 'A';
  }
  requireThat(/^NO-GO\s*(?:\u2192|->)\s*A\u2032(?![\w\u2032])/.test(text.slice(markers[0].index)),
    'R-1: NO-GO needs the full A-prime conclusion');
  return 'A-prime';
}

function checkMeasured(entry, directRoute) {
  const measured = entry.measured;
  requireThat(Object.hasOwn(MEASURED, entry.ac) && matchesShape(measured, MEASURED[entry.ac]), 'R-2: invalid measured fields or value types');
  let pass;
  switch (entry.ac) {
    case 'AC-1': {
      const paths = directRoute === 'A' ? ['lan', 'tailnet'] : ['tailnet'];
      pass = measured.switchCount >= 20 && measured.failoverP95Ms <= 3_000 &&
        measured.lost === 0 && measured.duplicated === 0 && measured.relayConnsWhenOff === 0 &&
        isDeepStrictEqual([...measured.directOnlyPaths].sort(), paths) && measured.offlineHintMs <= 10_000;
      break;
    }
    case 'AC-2':
      pass = ['plan_only', 'sandbox_write', 'race'].every((mode) => measured.modesDispatched.includes(mode)) && measured.budgetCardShown === true &&
        measured.unauthorizedProjectHidden === true && measured.directHiddenWithoutGrant === true;
      break;
    case 'AC-3':
      pass = measured.clicks >= 10 && measured.bothReceiptsVisible === measured.clicks &&
        measured.staleWithActorAndTime === true;
      break;
    case 'AC-4':
      pass = measured.t2MergeSigned === true && measured.t3DiscardWithSnapshotSigned === true && measured.revokeToDropMs <= 1_000;
      break;
  }
  requireThat(pass, 'R-2: measured values do not meet the device thresholds');
}

const osFamily = (platform) => ({ win32: 'windows', darwin: 'macos', linux: 'linux' })[platform];

function readMedia(host, media, filename, collect) {
  requireThat(safePart(filename), 'R-4: invalid evidence filename');
  try {
    return readStable(host.fs, media.path, fileAt(media.path, filename), {
      collect, nonemptyFile: true, platform: host.platform, dirs: media.chain,
    });
  } catch {
    throw new Error(`R-4: ${filename} is missing, unsafe, empty or changed during verification`);
  }
}

export function readBuildEnv(host, media) {
  const input = readMedia(host, media, BUILD_ENV_FILE, true);
  const value = parseJson(input.bytes, BUILD_ENV_FILE);
  const envKeys = ['KORDOX_COMPANION_BASE', 'VITE_COMPANION_RP_ID'];
  requireThat(keysAre(value, ['schema', 'osFamily', 'node', 'env']) && value.schema === BUILD_ENV_SCHEMA &&
    ['windows', 'macos', 'linux'].includes(value.osFamily) && matches(value.node, /^v?\d+\.\d+\.\d+$/) &&
    keysAre(value.env, envKeys) && envKeys.every((key) => nonempty(value.env[key]) && !hasControl(value.env[key])),
  'R-1: invalid controlled build environment');
  requireThat(value.osFamily === osFamily(host.platform) && value.node.replace(/^v/, '') === '24.18.0' &&
    value.node.replace(/^v/, '') === host.node.replace(/^v/, ''), 'R-1: controlled build host or Node version differs', EnvironmentError);
  return { env: value.env, digest: input.digest, input };
}

function checkCompanionBudget(result) {
  const doc = parseJson(result.stdout, 'companion budget');
  requireThat(result.exitCode === 0 && doc?.schema === 'kordox.companion-bundle-budget/1' &&
    doc.tier === 'A' && doc.pass === true, 'Companion budget did not pass tier A');
  return doc;
}

export function inspectBuild(fs, dist) {
  const read = (file) => readStable(fs, dist, fileAt(dist, file)).bytes;
  const infoBytes = read('build-info.json');
  const manifestBytes = read('.vite/manifest.json');
  const info = parseJson(infoBytes, 'build-info.json');
  const manifest = parseJson(manifestBytes, 'Vite manifest');
  requireThat(keysAre(info, ['schema', 'buildHash', 'files', 'precache']) &&
    info.schema === 'kordox.companion-build-info/1' && matches(info.buildHash, HEX64) &&
    Array.isArray(info.files) && isObject(manifest) && stringSet(info.precache), 'Invalid PWA build metadata');
  const files = new Map();
  const actual = [];
  const walk = (base = '') => {
    directory(fs, base ? fileAt(dist, base) : dist);
    for (const name of fs.readdirSync(base ? fileAt(dist, base) : dist).sort()) {
      const file = base ? `${base}/${name}` : name;
      if (file === '.vite' || file === 'build-info.json') continue;
      const st = lstat(fs, fileAt(dist, file));
      if (st?.isDirectory() && !st.isSymbolicLink()) walk(file);
      else actual.push(file);
    }
  };
  walk();
  requireThat(actual.length === info.files.length, 'Unexpected deployable file count');
  for (const [i, file] of info.files.entries()) {
    requireThat(keysAre(file, ['path', 'bytes', 'sha256']) && file.path === actual[i] && natural(file.bytes) &&
      matches(file.sha256, HEX64) && !files.has(file.path), 'Invalid or unordered build-info file entry');
    const bytes = read(file.path);
    requireThat(file.bytes === bytes.length && file.sha256 === sha(bytes), `Invalid build artifact digest: ${file.path}`);
    files.set(file.path, file);
  }
  const buildHash = sha(Buffer.from(info.files.map((file) => `${file.path}\t${file.sha256}\n`).join('')));
  requireThat(buildHash === info.buildHash && files.has('index.html') && files.has('sw.js'), 'PWA buildHash or shell is invalid');
  for (const [id, item] of Object.entries(manifest)) {
    requireThat(nonempty(id) && isObject(item) && files.has(item.file) &&
      ['isEntry', 'isDynamicEntry'].every((key) => item[key] === undefined || typeof item[key] === 'boolean') &&
      ['imports', 'dynamicImports'].every((key) => item[key] === undefined ||
        (stringSet(item[key]) && item[key].every((dependency) => Object.hasOwn(manifest, dependency)))) &&
      ['css', 'assets'].every((key) => item[key] === undefined ||
        (stringSet(item[key]) && item[key].every((file) => files.has(file)))), 'Malformed Vite manifest entry');
  }
  const entries = Object.keys(manifest).filter((id) => manifest[id]?.isEntry === true);
  requireThat(entries.length === 1 && entries[0] === 'index.html', 'Expected one PWA navigation entry');
  const entryPath = manifest['index.html'].file;
  const shell = new Set(['index.html']);
  const scripts = new Map();
  const visited = new Set();
  const visit = (id) => {
    if (visited.has(id)) return;
    visited.add(id);
    const item = manifest[id];
    requireThat(Object.hasOwn(manifest, id) && isObject(item) && matches(item.file, /\.(?:m?js|cjs)$/) && files.has(item.file),
      'Vite static JS closure is incomplete');
    const { imports = [], css = [] } = item;
    requireThat(stringSet(imports) && stringSet(css) && css.every((file) => files.has(file)), 'Invalid Vite static import or CSS list');
    shell.add(item.file);
    scripts.set(item.file, files.get(item.file));
    for (const file of css) shell.add(file);
    for (const dependency of imports) visit(dependency);
  };
  visit('index.html');
  for (const file of files.keys()) if (file === 'manifest.webmanifest' || /^icons\/[\w.-]+\.png$/.test(file)) shell.add(file);
  requireThat(isDeepStrictEqual(info.precache, [...shell].sort()), 'build-info precache does not match the shell');
  // G4-D requires the product entry to expose this non-self-referential identifier as its first statement.
  const entryMarker = /^\s*globalThis\.__KORDOX_PWA_ENTRY_ID__\s*=\s*(["'])([0-9a-f]{64})\1;/.exec(textOf(read(entryPath)))?.[2] ?? null;
  return { buildHash, entryPath, entryMarker, scripts, infoBytes, manifestBytes };
}

function runtimeEntries(doc, entries) {
  requireThat(keysAre(doc, ['schema', 'entries']) && doc.schema === RUNTIME_SCHEMA && Array.isArray(doc.entries) &&
    doc.entries.length === entries.length, 'R-1: runtime evidence must cover all 12 entries');
  const known = new Set(entries.map(({ id }) => id));
  const navigation = new Set();
  const result = new Map();
  for (const row of doc.entries) {
    requireThat(keysAre(row, ['id', 'navigationId', 'entryPath', 'entryMarker', 'm10BuildHash', 'debugSha256', 'scripts']) &&
      known.has(row.id) && !result.has(row.id) && nonempty(row.navigationId) && !navigation.has(row.navigationId) &&
      matches(row.debugSha256, HEX64), 'R-1: invalid or duplicate page navigation evidence');
    result.set(row.id, row);
    navigation.add(row.navigationId);
  }
  return result;
}

function verifyRuntime(row, build, entry) {
  requireThat(build?.entryMarker && row.entryMarker === build.entryMarker && row.entryPath === build.entryPath &&
    row.m10BuildHash === build.buildHash && entry.pwaBuildHash === build.buildHash &&
    Array.isArray(row.scripts) && row.scripts.length === build.scripts.size, 'R-1: runtime entry marker, path, M10 or build hash differs');
  const observed = new Set();
  for (const script of row.scripts) {
    requireThat(keysAre(script, ['path', 'bytes', 'sha256']) && !observed.has(script.path) &&
      isDeepStrictEqual(script, build.scripts.get(script.path)), 'R-1: loaded script differs from the reconstructed static closure');
    observed.add(script.path);
  }
}

export function verifyDevice(host, { media, entries, route, build, buildEnv, proveGateway }) {
  const failures = new Map();
  const add = (id, error) => failures.set(id, [...(failures.get(id) ?? []), error.message]);
  let runtime;
  let runtimeInput;
  try {
    requireThat(buildEnv, 'R-1: missing valid controlled build environment');
    const current = readMedia(host, media, BUILD_ENV_FILE, true);
    requireThat(sameFile(current.info, buildEnv.input.info) && current.digest === buildEnv.digest, 'R-1: build environment changed');
    runtimeInput = readMedia(host, media, RUNTIME_FILE, true);
    runtime = runtimeEntries(parseJson(runtimeInput.bytes, RUNTIME_FILE), entries);
  } catch (error) {
    add('*', error);
  }
  const names = new Set();
  const contents = new Set();
  const inodes = new Set();
  const checked = [];
  for (const entry of entries) {
    const check = (fn) => {
      try { fn(); } catch (error) { add(entry.id, error); }
    };
    check(() => {
      proveGateway(entry);
      if (runtime) verifyRuntime(runtime.get(entry.id), build, entry);
    });
    check(() => checkMeasured(entry, route));
    check(() => requireThat(entry.privacyChecked === true, 'R-3: privacy review is not confirmed'));
    check(() => {
      const item = readMedia(host, media, entry.media.file, false);
      checked.push(item);
      const name = entry.media.file.toLowerCase();
      const inode = `${item.info.dev}:${item.info.ino}`;
      requireThat(!names.has(name) && !inodes.has(inode) && !contents.has(item.digest), 'R-4: duplicate media name, inode or digest');
      names.add(name);
      inodes.add(inode);
      contents.add(item.digest);
      requireThat(item.digest === entry.media.sha256 && item.size === BigInt(entry.media.bytes), 'R-4: media byte count or digest differs');
    });
    check(() => requireThat(entry.verdict === 'pass', 'R-6: the recorded verdict is not pass'));
  }
  try {
    recheckDirs(host.fs, media.chain);
    for (const item of [...checked, buildEnv?.input, runtimeInput].filter(Boolean)) {
      recheckDirs(host.fs, item.parents);
      requireThat(sameFile(item.info, lstat(host.fs, item.file)), 'R-4: evidence file changed during matrix verification');
    }
    requireThat(new Set(entries.filter(({ ac }) => ac === 'AC-4').map(({ measured }) => measured.authenticator)).size === 2 &&
      AUTHENTICATORS.every((auth) => entries.some(({ ac, measured }) => ac === 'AC-4' && measured.authenticator === auth)),
    'R-6: AC-4 must cover both authenticator types');
  } catch (error) {
    add('*', error);
  }
  return failures;
}

function introduction(host, head, file) {
  const rows = host.gitText(['log', '--full-history', '--diff-filter=A', '--no-renames', '--format=%H', head, '--', file]).trim().split(/\r?\n/);
  requireThat(rows.length === 1 && HEX40.test(rows[0]), `R-1: ${file} has no unique introduction commit`);
  const commit = rows[0];
  const parents = host.gitText(['rev-list', '--parents', '-n', '1', commit]).trim().split(' ');
  requireThat(parents.length === 2 && parents[0] === commit && HEX40.test(parents[1]), 'R-1: evidence introduction requires one parent');
  const parent = parents[1];
  const added = host.gitText(['diff', '--no-ext-diff', '--no-renames', '--name-status', '-z', parent, commit]);
  requireThat(added === `A\0${file}\0`, `R-1: ${file} introduction must add only that file`);
  requireThat(!treeBlob(host, parent, file, { optional: true }), `R-1: ${file} already existed in the parent`);
  return { commit, parent };
}

export function deviceStage(host, head, evidence) {
  requireThat(evidence.manifest, 'R-6: the HEAD device manifest is missing');
  const { commit: commitA, parent: frozen } = introduction(host, head, MANIFEST);
  requireThat(!treeBlob(host, frozen, REPORT, { optional: true }), 'R-1: the report existed before the manifest');
  requireThat(host.git(['diff', '--no-ext-diff', '--quiet', frozen, head, '--', ...FROZEN]).exitCode === 0,
    'R-1: build inputs changed since the freeze point');
  if (!evidence.report) {
    requireThat(head === commitA, 'R-1: only H5-5a at commit_a can run without the report');
  } else {
    const { commit: commitB, parent } = introduction(host, head, REPORT);
    const initialReport = treeBlob(host, commitB, REPORT, { mode: '100644' });
    requireThat(parent === commitA && evidence.report.bytes.equals(initialReport.bytes), 'R-1: commit_b must follow commit_a and introduce the unchanged report');
    const [header] = textOf(evidence.report.bytes).split(/\r?\n/, 1);
    const recorded = /\bcommit_a\s*=\s*([0-9a-f]{40})\b/.exec(header);
    requireThat(recorded?.[1] === commitA && /\bSHA-256\s*=\s*\x60?[0-9a-f]{64}\b/.test(header),
      'R-1: the report must register commit_a and the H5-5a result digest');
  }
  return frozen;
}

function gatewayProof(host, head, frozen) {
  const dates = new Map();
  return ({ gatewayCommit, recordedAt }) => {
    if (!dates.has(gatewayCommit)) {
      requireThat(host.git(['merge-base', '--is-ancestor', frozen, gatewayCommit]).exitCode === 0 &&
        host.git(['merge-base', '--is-ancestor', gatewayCommit, head]).exitCode === 0 &&
        host.git(['diff', '--no-ext-diff', '--quiet', gatewayCommit, head, '--', ...FROZEN]).exitCode === 0,
      'R-1: gateway commit is outside the freeze interval or its build inputs differ');
      const raw = host.gitText(['show', '-s', '--format=%ct', gatewayCommit]).trim();
      requireThat(/^\d+$/.test(raw) && Number.isSafeInteger(Number(raw) * 1_000), 'R-1: invalid gateway commit time');
      dates.set(gatewayCommit, Number(raw) * 1_000);
    }
    const time = utcTime(recordedAt);
    requireThat(time >= dates.get(gatewayCommit) && time <= host.now(), 'R-1: device recording time is outside the commit interval');
  };
}

const BENCH_BASE = '194f314';
const BENCH_INPUTS = [`${BENCH}/template`, `${BENCH}/run.mjs`, 'companion/src/styles/tokens.css', 'companion/package.json', 'package.json'];
const BENCH_FIELDS = ['size', 'measured_at', 'build'];
const BENCH_VARIANTS = ['a-preact', 'b-react19'];

export function coldStartState(candidate, baseline) {
  requireThat(isObject(candidate) && isObject(baseline) && candidate.schema === 'kordox.companion-hello-shell/1' &&
    candidate.schema === baseline.schema && candidate.purpose === baseline.purpose &&
    isDeepStrictEqual(Object.keys(candidate), Object.keys(baseline)), 'Benchmark schema, purpose or top-level keys changed');
  const changed = BENCH_FIELDS.some((key) => !isDeepStrictEqual(candidate[key], baseline[key]));
  if (candidate.cold_start?.status === 'pending_qa_a') {
    requireThat(!changed && isDeepStrictEqual(candidate.cold_start, { status: 'pending_qa_a' }) &&
      BENCH_VARIANTS.every((id) => ['entry_js', 'total_js', 'css'].every((key) => {
        const bytes = candidate.size?.[id]?.[key]?.gzip_bytes;
        return natural(bytes) && bytes > 0;
      })) && !JSON.stringify(coldStartFields(candidate)).includes('pending_qa_a'),
    'Cold-start pending waiver is not the original placeholder with unchanged size/build/time');
    return { pending: true, changed };
  }
  requireThat(candidate.cold_start?.status === 'measured' && !JSON.stringify(candidate).includes('pending_qa_a'),
    'Cold-start status is not measured');
  return { pending: false, changed };
}

function coldStartFields(candidate) {
  return Object.fromEntries(Object.entries(candidate).filter(([name]) => name !== 'cold_start'));
}

function readBenchEvidence(host, readme, changed) {
  const value = host.env.KORDOX_V12_M2_BENCH_EVIDENCE_DIR;
  requireThat(nonempty(value), 'Benchmark replay requires the two dependency lock snapshots');
  const base = path.resolve(host.root, value);
  const chain = parentChain(host.fs, path.parse(base).root, base).dirs;
  const read = (file) => readStable(host.fs, base, fileAt(base, file), { dirs: chain, nonemptyFile: true });
  const locks = new Map(BENCH_VARIANTS.map((id) => [id, read(`${id}.package-lock.json`)]));
  if (!changed) return { locks };
  // The approved README section pins the original record; a local flag is not approval.
  const section = textOf(readme.bytes).split(/\r?\n/).slice(26, 37).join('\n');
  const declarations = [...section.matchAll(/RQ-18 approval: ([A-Za-z0-9._-]+); record SHA-256: ([0-9a-f]{64})\b/g)];
  const record = read('approval.json');
  requireThat(declarations.length === 1 && record.digest === declarations[0][2], 'The signed RQ-18 approval record is not bound by README section 2');
  const approval = parseJson(record.bytes, 'RQ-18 approval');
  requireThat(keysAre(approval, ['schema', 'approvalId', 'sourceCommit', 'node', 'platform', 'measuredAt', 'originalSha256', 'locks']) &&
    approval.schema === 'kordox.v12-m2-rq18-approval/1' && approval.approvalId === declarations[0][1] &&
    matches(approval.sourceCommit, HEX40) && approval.node === 'v24.18.0' && approval.node === host.node &&
    approval.platform === 'win32-x64' && approval.platform === `${host.platform}-${host.arch}` &&
    Number.isFinite(utcTime(approval.measuredAt)) && keysAre(approval.locks, BENCH_VARIANTS) &&
    BENCH_VARIANTS.every((id) => approval.locks[id] === locks.get(id).digest), 'RQ-18 approval host or lock snapshots do not match');
  const original = read('original.json');
  requireThat(original.digest === approval.originalSha256, 'RQ-18 original output digest differs');
  const output = parseJson(original.bytes, 'RQ-18 original output');
  requireThat(output.measured_at === approval.measuredAt && output.build?.base_commit === approval.sourceCommit &&
    output.build?.worktree_dirty === false && output.build?.node === approval.node && output.build?.platform === approval.platform,
  'RQ-18 original output is not from the approved clean build');
  return { locks, approval, output };
}

function benchmarkSections(host, head, approved) {
  const diff = host.gitText(['diff', '--no-ext-diff', '--unified=0', BENCH_BASE, head, '--', BENCH_README]);
  for (const line of diff.split(/\r?\n/).filter((line) => line.startsWith('@@'))) {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/.exec(line);
    requireThat(hunk, 'Invalid benchmark README hunk');
    const start = Number(hunk[1]);
    const end = start + Math.max(0, Number(hunk[2] ?? 1) - 1);
    requireThat((start >= 137 && end <= 147) || (approved && start >= 27 && end <= 37),
      'Benchmark README changes are outside the approved sections');
  }
}

function replayBenchmark(ctx, gate, candidate, changed) {
  const { host, head, inputs } = ctx;
  const support = readBenchEvidence(host, inputs.get(BENCH_README), changed);
  const source = support.approval?.sourceCommit ?? head;
  const baseline = support.approval?.sourceCommit ?? '7f03455';
  requireThat(host.git(['merge-base', '--is-ancestor', baseline, head]).exitCode === 0 &&
    host.git(['diff', '--no-ext-diff', '--quiet', baseline, head, '--', ...BENCH_INPUTS]).exitCode === 0,
  'Benchmark build inputs differ from the approved source');
  benchmarkSections(host, head, changed);
  const startingStatus = host.gitText(STATUS);
  const worktree = openWorktree(host, source, { prefix: 'v12m2-bench-' });
  const cwd = worktree.root;
  const run = (program, args, workDir = cwd) => gate.command(program, args, { cwd: workDir });
  const clean = () => requireThat(!host.gitText(STATUS, { cwd }), 'Benchmark checkout is not clean');
  const resultFile = fileAt(cwd, RESULTS);
  const original = treeBlob(host, source, RESULTS).bytes;
  try {
    clean();
    gate.ok(run('node', [`${BENCH}/run.mjs`, '--skip-install']));
    for (const [variant, { bytes, digest }] of support.locks) {
      const variantRoot = path.join(cwd, 'target', 'companion-hello-shell', variant);
      parentChain(host.fs, cwd, variantRoot);
      const lockfile = path.join(variantRoot, 'package-lock.json');
      host.fs.writeFileSync(lockfile, bytes, { flag: 'wx' });
      gate.ok(run('npm', BENCH_INSTALL, variantRoot));
      requireThat(readStable(host.fs, cwd, lockfile).digest === digest, 'Benchmark dependency lock changed during npm ci');
    }
    clean();
    gate.ok(run('node', [`${BENCH}/compare.mjs`]));
    const rebuilt = parseJson(readStable(host.fs, cwd, resultFile).bytes, 'rebuilt benchmark');
    requireThat(rebuilt.build?.worktree_dirty === false && rebuilt.build?.base_commit === source &&
      isDeepStrictEqual(rebuilt.size, candidate.size), 'Benchmark full size or source does not match the isolated build');
    if (!changed) return;
    const { approval, output } = support;
    requireThat(isDeepStrictEqual(rebuilt.build, output.build) && isDeepStrictEqual(rebuilt.size, output.size), 'Fresh build differs from RQ-18 approval');
    gate.note(`Isolated real build time: ${rebuilt.measured_at}`);
    host.fs.writeFileSync(resultFile, original);
    requireThat(readStable(host.fs, cwd, resultFile).bytes.equals(original), 'Benchmark source result was not restored byte for byte');
    clean();
    const preload = 'target/v12-m2-clock.cjs';
    const time = utcTime(approval.measuredAt);
    host.fs.writeFileSync(fileAt(cwd, preload),
      `const RealDate = Date; globalThis.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [${time}])); } static now() { return ${time}; } };\n`,
      { flag: 'wx' });
    gate.ok(run('node', ['--require', './' + preload, `${BENCH}/compare.mjs`, '--skip-build']));
    const replayed = parseJson(readStable(host.fs, cwd, resultFile).bytes, 'RQ-18 replay');
    requireThat(replayed.build?.worktree_dirty === false && isDeepStrictEqual(replayed.build, rebuilt.build) &&
      isDeepStrictEqual(replayed.size, rebuilt.size) &&
      BENCH_FIELDS.every((key) => isDeepStrictEqual(replayed[key], output[key]) && isDeepStrictEqual(replayed[key], candidate[key])),
    'RQ-18 size, build or original timestamp does not match the replay and approved output');
  } finally {
    worktree.cleanup();
    requireThat(host.gitText(STATUS) === startingStatus, 'Benchmark replay changed the main workspace status');
  }
}

const GATE_THRESHOLDS = {
  'V-12.oss': 'Signed allowlist blob and HEAD evidence; no global violations or strict raw hits/skips',
  'V-12.secret': 'Signed scanner blob and exit 0',
  'V-12.license': 'LB-1 through LB-4 true',
  'V-12.deps': 'M2 dependency directions',
  'V-12.tree': 'No arr-ccp, arr-kernel or snow in the module dependency tree',
  'V-12.ipc-drift': 'Exactly one passing export and no binding drift',
  'V-12.ccp-drift': 'Exactly one passing export from an empty bindings directory and no drift',
  'V-12.seals': 'Positive test totals with zero failures or ignored tests',
  'V-12.eslint': 'Exit 0',
  'V-12.no-dist': 'No companion/dist',
  'V-12.manifest-keys': 'No invalid or duplicate keys',
  'V-10.fe': 'Existing desktop budgets and at most 2500 bytes delta, frozen baseline',
  'V-10.companion': 'Passing tier A budget and consistent build metadata',
  'V-10.cold-start': 'Original pending waiver or measured samples with verified benchmark replay',
  'V-11.ccp': 'Only the three approved vector generators filtered; at least 26 passed, none failed or ignored',
  'V-11.relay': 'Positive test totals with zero failures or ignored tests',
  'V-11.pwa': 'All assertions pass, including the crypto and vector suites',
  'V-09.mt': 'At least one pass in each migration test target, none ignored',
  'V-09.ddl': '18 exact BLOB checks and both individually marked exceptions',
  'V-08.shadow': 'Positive shadow rollback test total, none ignored',
};
const GATE_IDS = Object.keys(GATE_THRESHOLDS);
const AC_CHECKS = [
  { checks: ['V-01', 'V-02'], pkg: 'companion-test-gateway', tests: ['v12_m2_path_failover', 'v12_m2_direct_only'] },
  { checks: ['V-03', 'V-05'], pkg: 'arr-kernel', tests: ['v12_m2_authz_matrix', 'v12_m2_files_search', 'v12_m2_methods', 'v12_m2_budget_gate'] },
  { checks: ['V-06'], pkg: 'arr-kernel', tests: ['v12_m2_decision_race'] },
  { checks: ['V-07', 'V-04'], pkg: 'arr-kernel', tests: ['v12_m2_webauthn_binding', 'v12_m2_wysiwys_params_digest', 'v12_m2_revoke_latency'] },
];
const AC_IDS = [1, 2, 3, 4].flatMap((ac) => Array.from({ length: ac === 3 ? 3 : 2 }, (_, i) => `AC-${ac}.${i + 1}`));
const e2eId = (ac) => `AC-${ac}.${ac === 3 ? 3 : 2}`;
const archive = (id, name) => `${LOGS}/${id}.${name}`;
const OUTPUT_FILES = [
  LOCK, DEVICE_LOG, `${LOGS}/env.log`, `${LOGS}/input-binding.log`, ...[...GATE_IDS, ...AC_IDS].map((id) => `${LOGS}/${id}.log`),
  archive('V-10.companion', 'build-info.json'), archive('V-10.companion', 'vite-manifest.json'),
  archive('V-11.pwa', 'vitest.json'), archive('AC-3.2', 'vitest.json'),
  ...[1, 2, 3, 4].flatMap((ac) => [archive(e2eId(ac), 'e2e.json'),
    ...P02_METRICS[ac - 1].map(([name]) => archive(e2eId(ac), `${name}.json`))]),
];

function makeAc(ac) {
  return {
    id: `AC-${ac}`, anchor: `docs/V1.2/architecture.html:${835 + ac}`, checks: [...AC_CHECKS[ac - 1].checks],
    ci: { verdict: 'fail', metrics: { notRun: 1 } },
    device: { required: [...DEVICES], evidence: [], verdict: 'pending' }, verdict: 'fail',
  };
}

function reportStatusStop(ctx, phase, error) {
  ctx.artifacts.set(`${LOGS}/${phase}.log`, `${error.message}\n`);
  if (error instanceof EnvironmentError) ctx.envFailed = true;
}

function checkRunner(ctx, id, run) {
  const start = ctx.host.now();
  const lines = [];
  const commands = [];
  const codes = [];
  let verdict = 'fail';
  const gate = {
    metrics: {},
    note: (message) => lines.push(`${message}\n`),
    command(program, args, opts = {}) {
      const cmd = [program, ...args].join(' ');
      commands.push(cmd);
      const result = ctx.host.invoke(program, args, opts);
      codes.push(result.exitCode);
      let output = Buffer.concat([result.stdout, Buffer.from('\n'), result.stderr]).subarray(-MAX_LOG).toString();
      for (const value of Object.values(ctx.buildEnv?.env ?? {})) {
        if (value !== '/') output = output.replaceAll(value, '[controlled value]');
      }
      lines.push(`$ ${cmd}\n${output}\nexit ${result.exitCode}\n`);
      if (result.error) lines.push(`${result.error.code ?? 'spawn error'}\n`);
      return result;
    },
    ok(result) {
      requireThat(result.exitCode === 0, result.error?.code === 'ETIMEDOUT' ? 'Command exceeded 60 minutes' : 'Command did not exit 0');
    },
  };
  try {
    verdict = run(gate) ?? 'pass';
  } catch (error) {
    gate.note(error.message);
    if (error instanceof EnvironmentError) ctx.envFailed = true;
  }
  ctx.artifacts.set(`${LOGS}/${id}.log`, Buffer.from(lines.join('')).subarray(-MAX_LOG));
  const exitCode = codes.includes(-1) ? -1 : (codes.find((code) => code !== 0) ?? (codes.length || verdict !== 'fail' ? 0 : 1));
  return { id, cmd: commands.join(' -> ') || 'static check', exitCode, durationMs: ctx.host.now() - start,
    metrics: gate.metrics, threshold: GATE_THRESHOLDS[id] ?? 'All test evidence passes', verdict };
}

function bindEvidence(inputs) {
  const evidence = { errors: [] };
  for (const [key, file] of [['manifest', MANIFEST], ['report', REPORT]]) {
    try {
      evidence[key] = inputs.get(file, { optional: true, mode: '100644' });
    } catch (error) {
      evidence.errors.push(error.message);
    }
  }
  try {
    const spike = inputs.get(SPIKE, { optional: true });
    evidence.spikePresent = Boolean(spike);
    evidence.route = spike ? parseSpike(spike.bytes) : null;
  } catch (error) {
    evidence.spikePresent = true;
    evidence.routeError = error.message;
  }
  if (!evidence.route && !evidence.routeError) evidence.routeError = 'R-1: signed spike report is missing';
  if (evidence.manifest) {
    try {
      evidence.doc = parseManifest(evidence.manifest.bytes);
    } catch (error) {
      evidence.keyError = error.message;
    }
  }
  return evidence;
}

function attachManagement(ctx, deps) {
  const { host, head, inputs } = ctx;
  const isolated = new Map();
  const copied = new Set();
  const close = [];
  ctx.close = () => { for (const tree of close.reverse()) tree.cleanup(); };
  ctx.worktree = (ref = head, pwaOnly = false) => {
    const key = `${ref}:${pwaOnly}`;
    if (!isolated.has(key)) {
      try {
        const tree = openWorktree(host, ref, { prefix: pwaOnly ? 'v12m2-pwa-' : 'v12m2-drift-', sanitizeBuild: pwaOnly });
        close.push(tree);
        isolated.set(key, tree);
      } catch (error) {
        isolated.set(key, error);
      }
    }
    const tree = isolated.get(key);
    if (tree instanceof Error) throw tree;
    return tree.root;
  };
  ctx.deps = (cwd, project = '') => {
    const key = `${cwd}:${project}`;
    if (!copied.has(key)) {
      const lock = LOCKFILES[project ? 1 : 0];
      requireThat(readStable(host.fs, cwd, fileAt(cwd, lock)).bytes.equals(inputs.get(lock).bytes),
        'Isolated lockfile does not match the installed dependency tree');
      inputs.verify([lock]);
      copyDeps(host, deps[project ? 1 : 0], cwd, project);
      copied.add(key);
    }
  };
  ctx.bound = (cwd, files) => {
    for (const file of files) {
      const blob = inputs.get(file);
      requireThat(readStable(host.fs, cwd, fileAt(cwd, file)).digest === sha(blob.bytes), `${file}: isolated bytes do not match HEAD`);
    }
    inputs.verify(files);
  };
  ctx.cargoEnv = ({ rustTemp = true } = {}) => {
    const cache = path.join(host.root, WORK, 'cargo');
    // Keep Rust's system temp separate from both the isolated worktree and Cargo's test scratch space.
    const temp = path.join(host.root, WORK, 'tmp');
    for (const folder of rustTemp ? [cache, temp] : [cache]) {
      const { dirs, missing } = parentChain(host.fs, host.root, folder, true);
      for (const dir of missing) {
        recheckDirs(host.fs, dirs);
        host.fs.mkdirSync(dir);
        dirs.set(dir, directory(host.fs, dir));
      }
      recheckDirs(host.fs, dirs);
    }
    const env = { ...host.childEnv, CARGO_TARGET_DIR: cache };
    if (rustTemp) {
      for (const name of Object.keys(env)) if (/^(TMP|TEMP|TMPDIR)$/i.test(name)) delete env[name];
      Object.assign(env, { TMP: temp, TEMP: temp, TMPDIR: temp });
    }
    return env;
  };
}

function cargo(ctx, gate, args, names = [], extraEnv = {}) {
  const cwd = ctx.worktree();
  const result = gate.command('cargo', ['test', '--locked', ...args, ...names.flatMap((name) => ['--test', name])],
    { cwd, env: { ...ctx.cargoEnv(), ...extraEnv } });
  const checked = checkCargo(result, names);
  for (const key of Object.keys(checked.metrics)) gate.metrics[key] = (gate.metrics[key] ?? 0) + checked.metrics[key];
  gate.ok(result);
  requireThat(checked.pass, 'Cargo summary does not prove positive, non-ignored test results for the required targets');
  return checked;
}

function bindingDrift(ctx, gate, ccp) {
  const { host } = ctx;
  const before = host.gitText(['status', '--porcelain', '--', ...BINDINGS]);
  const cwd = ctx.worktree();
  const bindings = BINDINGS[ccp ? 1 : 0];
  const args = ccp
    ? ['--manifest-path', 'crates/arr-ccp/Cargo.toml', '--test', 'export_bindings']
    : ['-p', 'arrangement-studio', '--test', 'ipc_contract'];
  try {
    if (ccp) {
      const file = fileAt(cwd, bindings);
      parentChain(host.fs, cwd, file);
      requireThat(inside(cwd, host.fs.realpathSync.native(file)), 'Generated binding directory escapes its worktree');
      host.fs.rmSync(file, { recursive: true, force: true });
    }
    const result = gate.command('cargo', ['test', '--locked', ...args, 'export_bindings', '--', '--exact', '--color', 'never'],
      { cwd, env: ctx.cargoEnv() });
    gate.ok(result);
    const summary = checkCargo(result);
    requireThat(summary.pass && summary.metrics.passed === 1 &&
      [...result.stdout.toString().matchAll(/^test export_bindings \.\.\. ok\r?$/gm)].length === 1, 'Expected the exact binding export test to pass once');
    gate.metrics = summary.metrics;
    gate.ok(gate.command('git', ['diff', '--exit-code', '--', bindings], { cwd }));
    const untracked = gate.command('git', ['ls-files', '--others', '--exclude-standard', '--', bindings], { cwd });
    gate.ok(untracked);
    requireThat(!untracked.stdout.length, 'Binding export added untracked files');
  } finally {
    requireThat(host.gitText(['status', '--porcelain', '--', ...BINDINGS]) === before, 'Main workspace bindings changed');
  }
}

export function checkOss(report) {
  requireThat(isObject(report?.summary) && Array.isArray(report.hits) && Array.isArray(report.skipped) &&
    ['violations', 'expired', 'stale', 'skipped'].every((key) => natural(report.summary[key])) &&
    [...report.hits, ...report.skipped].every((item) => nonempty(item?.path)), 'Malformed OSS audit report');
  const { expired, stale, skipped, violations } = report.summary;
  const relay = ({ path: file }) => file.startsWith('relay/');
  const q01 = ({ path: file }) => Q01.has(file);
  const metrics = {
    violations, relayHits: report.hits.filter(relay).length, relaySkipped: report.skipped.filter(relay).length,
    q01Hits: report.hits.filter(q01).length, q01Skipped: report.skipped.filter(q01).length,
  };
  return { metrics, pass: !expired && !stale && !skipped && report.skipped.length === skipped &&
    Object.values(metrics).every((n) => n === 0) };
}

function feBudget(ctx, gate) {
  const { host } = ctx;
  const cwd = ctx.worktree();
  const verify = () => {
    requireThat(!host.gitOK(FE_STATUS).length && !host.gitOK(FE_STATUS, { cwd }).length, 'Desktop baseline changed');
    ctx.bound(cwd, [FE_BASELINE, 'scripts/fe-bundle-budget.mjs', 'vite.config.ts', 'package.json']);
  };
  verify();
  ctx.deps(cwd);
  try {
    gate.ok(gate.command('npm', ['run', 'build'], { cwd }));
    verify();
    gate.ok(gate.command('node', ['scripts/fe-bundle-budget.mjs', '--attribution', '--baseline', FE_BASELINE, '--max-delta', '2500'], { cwd }));
  } finally {
    verify();
  }
}

function companionBudget(ctx, gate) {
  const controlled = ctx.options.strict && ctx.frozen && ctx.buildEnv;
  const cwd = ctx.worktree(controlled ? ctx.frozen : ctx.head, true);
  const env = { ...ctx.host.childEnv, ...cleanBuildEnv({}, controlled?.env) };
  const inputs = ['scripts/companion-bundle-budget.mjs', 'companion/scripts/build-info.mjs', 'companion/package.json',
    'companion/vite.config.ts', 'companion/vite.sw.config.ts', 'companion/src/app/config.ts'];
  ctx.bound(cwd, inputs);
  ctx.deps(cwd, 'companion');
  gate.metrics = { tier: null, pass: false, buildEnvSha256: controlled ? controlled.digest : null };
  gate.ok(gate.command('npm', PWA_BUILD, { cwd, env }));
  const result = gate.command('node', ['scripts/companion-bundle-budget.mjs', '--json'], { cwd, env });
  gate.ok(result);
  const { tier, pass } = checkCompanionBudget(result);
  gate.metrics = { ...gate.metrics, tier, pass };
  ctx.bound(cwd, inputs);
  const dist = fileAt(cwd, COMPANION_DIST);
  parentChain(ctx.host.fs, cwd, dist);
  ctx.build = inspectBuild(ctx.host.fs, dist);
  ctx.controlledBuild = Boolean(controlled);
  ctx.artifacts.set(archive('V-10.companion', 'build-info.json'), ctx.build.infoBytes);
  ctx.artifacts.set(archive('V-10.companion', 'vite-manifest.json'), ctx.build.manifestBytes);
}

function clearInput(host, cwd, file) {
  const full = fileAt(cwd, file);
  parentChain(host.fs, cwd, path.dirname(full), true);
  const old = lstat(host.fs, full);
  if (old) {
    plainFile(old, full);
    host.fs.unlinkSync(full);
  }
}

function vitest(ctx, gate, id, companion) {
  const cwd = ctx.worktree(ctx.head, companion);
  ctx.deps(cwd, companion ? 'companion' : '');
  const file = `${WORK}/${id}.vitest.json`;
  clearInput(ctx.host, cwd, file);
  const run = gate.command(companion ? 'npm' : 'npx', companion ? PWA_UNIT : STALE_ARGS, { cwd });
  let report;
  try {
    const bytes = readStable(ctx.host.fs, cwd, fileAt(cwd, file)).bytes;
    ctx.artifacts.set(archive(id, 'vitest.json'), bytes);
    report = parseJson(bytes, file);
  } catch (error) {
    if (run.exitCode === 0) throw error;
    gate.note(error.message);
  }
  for (const suite of Array.isArray(report?.testResults) ? report.testResults : []) {
    if (!Array.isArray(suite?.assertionResults)) continue;
    for (const assertion of suite.assertionResults) {
      if (assertion?.status !== 'failed') continue;
      const name = nonempty(assertion.fullName) ? assertion.fullName : assertion.title;
      if (nonempty(name)) gate.note(`Vitest failed: ${JSON.stringify(name)}`);
    }
  }
  gate.ok(run);
  gate.metrics = checkVitest(report, companion ? ['tests/unit/vectors.test.ts', 'tests/unit/crypto.test.ts'] : [STALE_SPEC]);
}

function playwright(ctx, gate, ac) {
  const { host, head } = ctx;
  const cwd = ctx.worktree(head, true);
  ctx.deps(cwd, 'companion');
  const id = e2eId(ac);
  const file = `${WORK}/${id}.e2e.json`;
  const registered = P02_METRICS[ac - 1].map(([name]) => `${P02}/${name}.json`);
  for (const input of [file, ...registered]) clearInput(host, cwd, input);
  const liveSpec = `tests/e2e/ac${ac}.spec.ts`;
  const support = host.gitText(['ls-tree', '-r', '-z', head, '--', 'companion/tests/e2e/support'])
    .split('\0').filter(Boolean).map(treeEntry).map(({ file }) => file);
  const inputs = ['companion/playwright.config.ts', `companion/${liveSpec}`, ...support];
  ctx.bound(cwd, inputs);
  const env = { ...ctx.cargoEnv({ rustTemp: false }), PLAYWRIGHT_JSON_OUTPUT_FILE: fileAt(cwd, file) };
  let run;
  try {
    run = gate.command('npm', ['--prefix', 'companion', 'run', 'e2e', '--', liveSpec, '--reporter=list,json'], { cwd, env });
  } finally {
    ctx.bound(cwd, inputs);
  }
  const bytes = readStable(host.fs, cwd, fileAt(cwd, file)).bytes;
  const report = parseJson(bytes, file);
  const count = (key) => natural(report?.stats?.[key]) ? report.stats[key] : 0;
  const skipped = count('skipped');
  const failed = count('unexpected');
  // Only checkE2e can establish that this AC's full P02 evidence set is present and valid.
  gate.metrics = { ...zeroCounts(), passed: count('expected'), failed, skipped, flaky: count('flaky'),
    p02: { missing: 1, skipped, failed } };
  gate.ok(run);
  const dest = archive(id, 'e2e.json');
  const { counts, p02, archives } = checkE2e(ac, report,
    (metric) => readStable(host.fs, cwd, fileAt(cwd, metric)).bytes, dest);
  for (const metric of p02.metrics) metric.archived = archive(id, `${metric.scenario}.json`);
  gate.metrics = { ...counts, p02 };
  ctx.artifacts.set(dest, bytes);
  for (const [name, data] of archives) ctx.artifacts.set(archive(id, name), data);
}

function runPregates(ctx) {
  const { host, head, inputs, evidence } = ctx;
  const node = (gate, args) => gate.command('node', args, { cwd: ctx.worktree() });
  const audit = (gate, file, action) => {
    auditBase(host, head, WL_BASE);
    auditBlob(host, inputs, file);
    const cwd = ctx.worktree();
    ctx.bound(cwd, [file]);
    try { action(cwd); } finally { ctx.bound(cwd, [file]); }
  };
  const checks = {
    'V-12.oss': (gate) => {
      gate.metrics = { violations: null, relayHits: null, relaySkipped: null, q01Hits: null, q01Skipped: null, allowlistBlobMatch: false };
      requireThat(!evidence.errors.length, evidence.errors.join('; '));
      audit(gate, ALLOWLIST, (cwd) => {
        gate.metrics.allowlistBlobMatch = true;
        const files = [OSS_RULES, MANIFEST, REPORT, RESULTS];
        ctx.bound(cwd, files.filter((file) => ![MANIFEST, REPORT].includes(file) ||
          (file === MANIFEST ? evidence.manifest : evidence.report)));
        try {
          const result = gate.command('node', [OSS_RULES, '--json', '--milestone', 'M2'], { cwd });
          const checked = checkOss(parseJson(result.stdout, 'OSS audit'));
          Object.assign(gate.metrics, checked.metrics);
          gate.ok(result);
          requireThat(checked.pass, 'OSS audit has raw hits, skips or global violations');
        } finally {
          inputs.verify(files);
        }
      });
    },
    'V-12.secret': (gate) => audit(gate, SECRET_SCAN, () => gate.ok(node(gate, [SECRET_SCAN]))),
    'V-12.license': (gate) => {
      ctx.bound(ctx.worktree(), ['scripts/license-boundary.mjs']);
      const result = node(gate, ['scripts/license-boundary.mjs', '--json']);
      gate.ok(result);
      const { rules } = parseJson(result.stdout, 'license boundary');
      requireThat([1, 2, 3, 4].every((n) => rules?.[`LB-${n}`] === true), 'License boundary is not fully green');
      gate.metrics = rules;
    },
    'V-12.deps': (gate) => {
      const cwd = ctx.worktree();
      ctx.bound(cwd, ['scripts/deps-direction.mjs', 'scripts/deps-direction.allowlist.json']);
      gate.ok(node(gate, ['scripts/deps-direction.mjs', '--milestone', 'M2']));
      inputs.verify(['scripts/deps-direction.allowlist.json']);
    },
    'V-12.tree': (gate) => {
      const result = gate.command('cargo', ['tree', '--locked', '-p', 'arr-mod-companion', '--all-features',
        '-e', 'normal,build,dev', '--prefix', 'none'], { cwd: ctx.worktree() });
      gate.ok(result);
      requireThat(/^arr-mod-companion /m.test(result.stdout.toString()) && !/^(?:arr-ccp|arr-kernel|snow) /m.test(result.stdout.toString()),
        'Module dependency tree is empty or contains a forbidden crate');
    },
    'V-12.ipc-drift': (gate) => bindingDrift(ctx, gate, false),
    'V-12.ccp-drift': (gate) => bindingDrift(ctx, gate, true),
    'V-12.seals': (gate) => {
      const failures = [];
      for (const [args, names] of [[['-p', 'arr-kernel-api', '--doc'], []], [['-p', 'arr-kernel'], ['v12_m2_session']]]) {
        try { cargo(ctx, gate, args, names); } catch (error) { failures.push(error); }
      }
      if (failures.length) throw failures.find((error) => error instanceof EnvironmentError) ?? failures[0];
    },
    'V-12.eslint': (gate) => {
      const cwd = ctx.worktree();
      ctx.deps(cwd);
      gate.ok(gate.command('npx', ['eslint', '.'], { cwd }));
    },
    'V-12.no-dist': () => {
      parentChain(host.fs, host.root, path.join(host.root, 'companion'));
      requireThat(!lstat(host.fs, path.join(host.root, 'companion', 'dist')) &&
        !lstat(host.fs, path.join(ctx.worktree(), 'companion', 'dist')), 'companion/dist must not exist');
    },
    'V-12.manifest-keys': (gate) => {
      gate.metrics = { present: Number(Boolean(evidence.manifest)) };
      requireThat(!evidence.keyError, evidence.keyError);
    },
    'V-10.fe': (gate) => feBudget(ctx, gate),
    'V-10.companion': (gate) => companionBudget(ctx, gate),
    'V-10.cold-start': (gate) => {
      const cwd = ctx.worktree();
      ctx.bound(cwd, [RESULTS, `${BENCH}/compare.mjs`, `${BENCH}/run.mjs`]);
      const candidate = parseJson(inputs.get(RESULTS).bytes, RESULTS);
      const initial = parseJson(treeBlob(host, BENCH_BASE, RESULTS).bytes, 'initial benchmark results');
      const state = coldStartState(candidate, initial);
      const compare = gate.command('node', [`${BENCH}/compare.mjs`, '--check'], { cwd });
      gate.metrics = { status: candidate.cold_start.status };
      if (state.pending) {
        requireThat(compare.exitCode === 1, 'Native benchmark check did not report the pending waiver');
        return 'pending';
      }
      gate.ok(compare);
      replayBenchmark(ctx, gate, candidate, state.changed);
    },
    'V-11.ccp': (gate) => {
      const args = ['-p', 'arr-ccp', '--'];
      const list = gate.command('cargo', ['test', '--locked', ...args, '--ignored', '--list'],
        { cwd: ctx.worktree(), env: ctx.cargoEnv() });
      gate.ok(list);
      const ignoredByTarget = checkCcpIgnoredList(list);
      const names = [...new Set(Object.values(CCP_IGNORED_TESTS).flat())];
      const { metrics, filtered, filteredByTarget } = cargo(ctx, gate,
        [...args, '--exact', ...names.flatMap((name) => ['--skip', name])]);
      gate.metrics.filtered = filtered;
      requireThat(filteredByTarget && isDeepStrictEqual(Object.keys(filteredByTarget).sort(), Object.keys(ignoredByTarget).sort()),
        'arr-ccp Cargo summaries do not correspond one-to-one with the targets from the ignored test list');
      requireThat(filtered === 3 && metrics.passed >= 26,
        `Expected exactly 3 filtered CCP tests and at least 26 passes; got ${filtered} filtered and ${metrics.passed} passed`);
      requireThat(Object.entries(ignoredByTarget).every(([target, tests]) => filteredByTarget[target] === tests.length),
        `Unexpected arr-ccp filtered counts by target: got ${JSON.stringify(filteredByTarget)}`);
    },
    'V-11.relay': (gate) => {
      ctx.bound(ctx.worktree(), ['docs/V1.2/m2/vectors/frame-v1.json']);
      cargo(ctx, gate, ['--manifest-path', 'relay/Cargo.toml']);
    },
    'V-11.pwa': (gate) => vitest(ctx, gate, 'V-11.pwa', true),
    'V-09.mt': (gate) => {
      cargo(ctx, gate, ['-p', 'arr-kernel'], ['v12_m2_migration_multigen',
        'v12_m2_decisions_rebuild_preserves_shape', 'v12_m2_outbox_seq_and_bytes', 'v12_m2_pairing_acyclic_single_live', 'v12_m2_companion_constraints']);
    },
    'V-09.ddl': (gate) => {
      let bytes;
      try { bytes = inputs.get(DDL).bytes; } catch (error) { gate.note(error.message); }
      const checked = checkDdl(bytes);
      gate.metrics = checked.metrics;
      for (const issue of checked.issues) gate.note(issue);
      requireThat(checked.pass, 'Migration byte constraints do not match the approved DDL');
    },
    'V-08.shadow': (gate) => {
      cargo(ctx, gate, ['-p', 'arr-kernel'], ['v12_m2_shadow_rollback']);
    },
  };
  return GATE_IDS.map((id) => (ctx.options.noPregates
    ? { id, cmd: null, exitCode: null, durationMs: 0, metrics: {}, threshold: GATE_THRESHOLDS[id], verdict: 'skipped' }
    : checkRunner(ctx, id, checks[id])));
}

function runAc(ctx, ac, item) {
  const setup = AC_CHECKS[ac - 1];
  const runs = [checkRunner(ctx, `AC-${ac}.1`, (gate) => {
    const extraEnv = {};
    if (ac === 1) {
      const { fs, root } = ctx.host;
      const cwd = ctx.worktree();
      const env = ctx.cargoEnv();
      gate.ok(gate.command('cargo', ['build', '--locked', '--manifest-path', 'relay/Cargo.toml'], { cwd, env }));
      const bin = path.join(env.CARGO_TARGET_DIR, 'debug', process.platform === 'win32' ? 'kordox-relay.exe' : 'kordox-relay');
      parentChain(fs, root, path.dirname(bin));
      const info = lstat(fs, bin);
      // Cargo can hard-link the binary into debug/; it must still resolve inside the target directory.
      requireThat(info?.isFile() && !info.isSymbolicLink() && inside(env.CARGO_TARGET_DIR, fs.realpathSync.native(bin)),
        `KORDOX_RELAY_BIN must name a regular file inside CARGO_TARGET_DIR: ${bin}`);
      extraEnv.KORDOX_RELAY_BIN = bin;
    }
    cargo(ctx, gate, ['-p', setup.pkg], setup.tests, extraEnv);
  })];
  if (ac === 3) runs.push(checkRunner(ctx, 'AC-3.2', (gate) => vitest(ctx, gate, 'AC-3.2', false)));
  runs.push(checkRunner(ctx, e2eId(ac), (gate) => playwright(ctx, gate, ac)));
  const counts = zeroCounts();
  for (const run of runs) for (const field of Object.keys(counts)) counts[field] += run.metrics[field] ?? 0;
  const p02 = runs.at(-1).metrics.p02 ?? { missing: 1, skipped: 0, failed: 1 };
  item.ci = { verdict: runs.every(({ verdict }) => verdict === 'pass') ? 'pass' : 'fail', metrics: { ...counts, p02 } };
}

function runDevice(ctx, ac) {
  const { host, head, evidence, options, media } = ctx;
  const notes = [];
  const fail = (messages, verdict = 'fail') => {
    notes.push(...messages);
    for (const item of ac) item.device.verdict = verdict;
  };
  try {
    if (evidence.errors.length || evidence.keyError) fail([...evidence.errors, ...(evidence.keyError ? [evidence.keyError] : [])]);
    else if (!options.strict && !evidence.manifest) notes.push('Device acceptance deferred; no HEAD manifest.');
    else if (options.strict && !evidence.manifest) fail(['R-6: device manifest not yet available'], 'pending');
    else {
      if (options.strict || evidence.spikePresent) requireThat(!evidence.routeError, evidence.routeError);
      const entries = validateManifest(evidence.doc, evidence.route);
      for (const item of ac) item.device.evidence = entries.filter((entry) => entry.ac === item.id).map(({ id }) => id);
      if (options.strict) {
        requireThat(ctx.frozen, ctx.stageError ?? 'R-1: no verified freeze point');
        const failures = verifyDevice(host, {
          media, entries, route: evidence.route, build: ctx.controlledBuild ? ctx.build : null,
          buildEnv: ctx.buildEnv, proveGateway: gatewayProof(host, head, ctx.frozen),
        });
        for (const item of ac) {
          item.device.verdict = failures.has('*') || item.device.evidence.some((id) => failures.has(id)) ? 'fail' : 'pass';
        }
        notes.push(...[...failures].flatMap(([id, errors]) => errors.map((error) => `${id}: ${error}`)));
      } else {
        notes.push('HEAD manifest structure is valid. Real-device evidence is not verified in CI.');
      }
    }
  } catch (error) {
    fail([error.message]);
  }
  ctx.artifacts.set(DEVICE_LOG, notes.length ? notes.join('\n') + '\n' : 'R-1 through R-6 verified.\n');
}

export function runAcceptance(argv, deps = {}) {
  const emit = deps.emit ?? ((message) => console.log(message));
  const warn = deps.warn ?? ((message) => console.error(`${TAG} ${message}`));
  const fs = deps.fs ?? nodeFs;
  let options;
  let root;
  let plan;
  try {
    options = parseOptions(argv, deps.env);
    if (options.help) {
      emit(USAGE);
      return { exitCode: 0, result: null };
    }
    root = fs.realpathSync.native(path.resolve(deps.root ?? ROOT));
    directory(fs, root);
    plan = preflight(fs, root, options, OUTPUT_FILES);
  } catch (error) {
    warn(error.message);
    emit(USAGE);
    return { exitCode: 2, result: null };
  }
  const host = createHost({ ...deps, warn }, root);
  const ctx = { host, options, media: plan.media, artifacts: new Map(), envFailed: false };
  const ac = options.ac.map(makeAc);
  let gates = [];
  const startedAt = new Date(host.now()).toISOString();
  const versions = { os: host.platform, node: host.node, rustc: null };
  const envLog = [`os: ${host.platform}/${host.arch}`];
  try {
    ctx.head = host.commit('HEAD');
    const initialStatus = host.gitOK(STATUS);
    if (options.strict) requireThat(!initialStatus.length, '--strict needs a clean workspace and index');
    ctx.inputs = headInputs(host, ctx.head);
    const failures = [];
    for (const program of ['node', 'git', 'cargo', 'rustc', 'npm']) {
      const result = host.invoke(program, ['--version']);
      const version = result.stdout.toString().trim();
      envLog.push(`${program}: ${result.exitCode === 0 ? version : 'unavailable'}`);
      if (result.exitCode !== 0 || !version) failures.push(program);
      if (program === 'rustc' && result.exitCode === 0) versions.rustc = version;
    }
    requireThat(!failures.length, `Missing or unusable tooling: ${failures.join(', ')}`);
    const installed = ['', 'companion'].map((project) => ensureDeps(host, ctx.inputs, project));
    ctx.evidence = bindEvidence(ctx.inputs);
    if (options.strict) {
      try {
        ctx.buildEnv = readBuildEnv(host, plan.media);
      } catch (error) {
        if (error instanceof EnvironmentError) throw error;
        envLog.push(error.message);
      }
      try {
        ctx.frozen = deviceStage(host, ctx.head, ctx.evidence);
      } catch (error) {
        ctx.stageError = error.message;
      }
    }
    attachManagement(ctx, installed);
    gates = runPregates(ctx);
    if (!gates.some(({ verdict }) => verdict === 'fail')) {
      for (const [index, number] of options.ac.entries()) runAc(ctx, number, ac[index]);
      runDevice(ctx, ac);
    }
    try {
      ctx.inputs.verify();
      requireThat(host.commit('HEAD') === ctx.head, 'HEAD changed during acceptance');
      requireThat(host.gitOK(STATUS).equals(initialStatus), 'Main workspace status changed during acceptance');
    } catch (error) {
      const oss = gates.find(({ id, verdict }) => id === 'V-12.oss' && verdict !== 'skipped');
      if (oss) oss.verdict = 'fail';
      else for (const item of ac) item.ci.verdict = 'fail';
      reportStatusStop(ctx, 'input-binding', error);
    }
  } catch (error) {
    ctx.envFailed = true;
    envLog.push(error.message);
    warn(error.message);
  } finally {
    ctx.close?.();
  }
  for (const item of ac) {
    item.verdict = item.ci.verdict === 'fail' || item.device.verdict === 'fail' ? 'fail' :
      item.device.verdict === 'pass' ? 'pass' : 'pending-device';
  }
  const { exitCode, verdict } = evaluateVerdict({ strict: options.strict, environmentFailed: ctx.envFailed, gates, ac });
  const result = {
    schema: 'kordox.v12-m2-acceptance/1', commit: ctx.head ?? null, pwaBuildHash: ctx.build?.buildHash ?? null,
    mode: options.strict ? 'strict' : 'ci', startedAt, finishedAt: new Date(host.now()).toISOString(), env: versions, gates, ac, verdict,
  };
  ctx.artifacts.set(`${LOGS}/env.log`, envLog.join('\n') + '\n');
  const contents = new Map([...ctx.artifacts].map(([file, bytes]) => [fileAt(root, file), bytes]));
  contents.set(plan.out, `${JSON.stringify(result, null, 2)}\n`);
  try {
    publish(fs, root, plan, contents);
  } catch (error) {
    warn(`Could not publish acceptance result: ${error.message}`);
    return { exitCode: 2, result: null };
  }
  const rows = [...gates.map((gate) => [gate.id, gate.verdict]),
    ...ac.map((item) => [item.id, `${item.verdict} (ci: ${item.ci.verdict}, device: ${item.device.verdict})`])];
  for (const [id, status] of rows) emit(`${TAG} ${id.padEnd(24)} ${status}`);
  emit(`${TAG} ${verdict} (exit ${exitCode}): ${slash(path.relative(root, plan.out))}`);
  return { exitCode, result };
}

const entry = process.argv[1];
const isMain = import.meta.main ?? (entry !== undefined &&
  path.resolve(entry) === fileURLToPath(import.meta.url));
if (isMain) process.exitCode = runAcceptance(process.argv.slice(2)).exitCode;
