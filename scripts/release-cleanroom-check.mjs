#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, relative, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { load } from 'js-yaml';
import { scanText } from './check-oss-hygiene.mjs';
import { parseBadging } from './companion-apk.mjs';
import { manifestRules } from './license-boundary.mjs';

const internal = /v1\.2\.0/;
const excluded = /^docs\/V1\.[^/]+\//;
const workflow = '.github/workflows/release.yml';
const read = (root, path) => readFileSync(join(root, path), 'utf8');
const json = (root, path) => JSON.parse(read(root, path));

function temporary(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'release-'));
  try { return fn(dir); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

// Some Windows sandboxes allow child processes but deny anonymous pipes.
export function run(cwd, command, args) {
  const options = { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true };
  let result = spawnSync(command, args, options);
  if (result.error?.code === 'EPERM' && process.platform === 'win32') {
    result = temporary((dir) => {
      const out = openSync(join(dir, 'stdout'), 'w');
      const err = openSync(join(dir, 'stderr'), 'w');
      let child;
      try { child = spawnSync(command, args, { ...options, stdio: ['ignore', out, err] }); }
      finally { closeSync(out); closeSync(err); }
      return { ...child, stdout: read(dir, 'stdout'), stderr: read(dir, 'stderr') };
    });
  }
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(command + ' ' + args[0] + ': ' +
      (result.stderr || result.stdout || 'exit ' + result.status).trim().slice(0, 600));
  }
  return result.stdout;
}

// Materialize the exact commit without modifying the user's index or borrowing
// untracked source files. Only installed npm dependencies are shared.
function snapshot(root, commit, dir) {
  const tree = join(dir, 'tree');
  const objects = run(root, 'git', ['rev-parse', '--path-format=absolute', '--git-path', 'objects']).trim();
  run(dir, 'git', ['init', '-q', tree]);
  writeFileSync(join(tree, '.git/objects/info/alternates'), objects + '\n');
  run(tree, 'git', ['-c', 'core.longpaths=true', 'checkout', '-q', '--detach', commit]);
  const modules = join(root, 'node_modules');
  if (existsSync(modules)) symlinkSync(modules, join(dir, 'node_modules'), 'junction');
  return tree;
}

function checkCargo(root, version) {
  const manifest = manifestRules(read(root, 'Cargo.toml'));
  assert.equal(manifest.get('workspace', 'package', 'version'), version, 'Cargo.toml workspace version');
  const declared = manifest.get('workspace', 'members');
  const data = JSON.parse(run(root, 'cargo', ['metadata', '--no-deps', '--format-version', '1']));
  const packages = new Map(data.packages.map((pkg) => [pkg.id, pkg]));
  const members = data.workspace_members.map((id) => packages.get(id));
  const paths = members.map((pkg) => relative(data.workspace_root, pkg.manifest_path).split(sep).join('/'));
  assert(declared?.length && members.length, 'empty workspace');
  assert.deepEqual(paths.sort(), declared.map((dir) => posix.join(dir, 'Cargo.toml')).sort(),
    'Cargo.toml workspace.members differ from cargo metadata');

  // Keep array-of-table boundaries: a registry package with the same name
  // must never satisfy a workspace member's lock entry.
  const lock = read(root, 'Cargo.lock').split(/^(?=[ \t]*\[\[package\]\])/m).slice(1)
    .map(manifestRules).filter((pkg) => pkg.get('package', 'source') === undefined);
  for (const pkg of members) {
    assert.equal(pkg.version, version, pkg.name + ' metadata version');
    const entries = lock.filter((entry) => entry.get('package', 'name') === pkg.name);
    assert.deepEqual(entries.map((entry) => entry.get('package', 'version')), [version],
      'Cargo.lock: ' + pkg.name);
  }
  return members.length;
}

function versions(root, tag, release, textFiles) {
  const version = tag.slice(1);
  const constant = read(root, 'scripts/version-consistency.mjs').match(/^const version = ['"]([^'"]+)['"];/m);
  assert.equal(constant?.[1], version, 'version-consistency constant');
  for (const dir of ['', 'companion/', 'companion-shell/']) {
    const lock = json(root, dir + 'package-lock.json');
    assert.equal(json(root, dir + 'package.json').version, version, dir + 'package.json');
    assert.equal(lock.version, version, dir + 'package-lock.json');
    assert.equal(lock.packages?.['']?.version, version, dir + 'package-lock.json root package');
  }
  const tauri = json(root, 'src-tauri/tauri.conf.json');
  assert.equal(tauri.version, version, 'Tauri version');
  assert.equal(tauri.bundle.windows.wix.version, version.split('-')[0] + '.0', 'WiX version');
  const gradle = read(root, 'companion-shell/android/app/build.gradle');
  assert.match(gradle, /^\s*versionName\s+shellVersion\s*$/m);
  assert.match(gradle, /^\s*versionCode\s+kordoxVersionCode\s*$/m);
  assert.match(gradle, /^def kordoxVersionCode = versionMajor \* 1000000 \+ versionMinor \* 10000 \+ versionPatch \* 100 \+ /m);
  assert.deepEqual(release.on.push.tags, [tag], 'release push tag');
  assert.equal(release.jobs.release.if, "github.ref == 'refs/tags/" + tag + "'", 'release job tag');
  for (const file of ['README.md', 'README.zh-CN.md']) {
    const body = read(root, file);
    const links = body.match(/\/releases\/(?:tag\/[^\s")]+|latest)/g) ?? [];
    assert(body.includes('\x60' + tag + '\x60') && body.includes('alt="Version ' + tag + '"') &&
      body.includes('/badge/Version-' + tag.replaceAll('-', '--') + '-') &&
      links.length && links.every((path) => path === '/releases/tag/' + tag), file + ' preview version');
  }
  for (const [file, lines] of [['v12_m3_transport_sidecar.rs', [73]], ['v12_m5_security.rs', [87, 90]]]) {
    const source = read(root, 'crates/arr-kernel/tests/' + file).split(/\r?\n/);
    for (const n of lines) assert.match(source[n - 1] ?? '', /:\s*"9\.9\.0"/, file + ':' + n);
  }
  for (const [path, content] of textFiles) {
    if (/^(?:docs|guides)\/|\.mdx?$|(?:^|\/)(?:package-lock\.json|Cargo\.lock)$/i.test(path)) continue;
    assert(!internal.test(content), path + ': internal version');
  }
  return { members: checkCargo(root, version) };
}

function installerNotice(root) {
  for (const file of ['README.md', 'README.zh-CN.md']) {
    const body = read(root, file);
    assert.doesNotMatch(body, /1\.2\.0\.0/, file + ': internal MSI version');
    const notice = body.split(/\r?\n/).find((line) => line.startsWith('**Windows MSI'));
    assert.match(notice ?? '', file === 'README.md'
      ? /higher than .*0\.2\.0\.0.*uninstall.*downgrade/i
      : /高于 .*0\.2\.0\.0.*须先卸载.*降级/, file + ': missing MSI downgrade notice');
  }
}

function artifactVersions(root, tag) {
  assert.match(tag, /^v0\.2\.\d+-public$/);
  const config = json(root, 'src-tauri/tauri.release.conf.json');
  assert(!('version' in config) && config.bundle?.windows?.wix?.version === undefined, 'release version override');
  const app = read(root, 'src-tauri/src/ipc/commands/app.rs');
  assert.match(app, /let version = env!\("CARGO_PKG_VERSION"\);[\s\S]*version: version\.into\(\)/);
  assert.match(read(root, 'src/components/developer/DeveloperPanel.tsx'), /boot\.info\.version/);
  assert.equal(json(root, 'companion-shell/package.json').version, tag.slice(1), 'APK versionName');
  assert.equal(json(root, 'src-tauri/tauri.conf.json').version, tag.slice(1), 'installer version');
}

function* linkTargets(body) {
  const markdown = /\[[^\]\r\n]*\]\(\s*<?([^\s)>]+)|^[ \t]*\[[^\]\r\n]+\]:\s*<?([^\s>]+)/gm;
  for (const [, inline, reference] of body.matchAll(markdown)) yield inline ?? reference;
  for (const [tag] of body.matchAll(/<[a-z][\w:-]*\s[^<>]*>/gi)) {
    const attrs = /\s(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
    for (const [, double, single, bare] of tag.matchAll(attrs)) yield double ?? single ?? bare;
  }
}

function linksToExcluded(file, body) {
  for (const url of linkTargets(body)) {
    let path = url.trim().split(/[?#]/)[0];
    if (!path) continue;
    try { path = decodeURIComponent(path); } catch { /* literal percent in URL */ }
    path = path.replaceAll('\\', '/');
    const target = posix.normalize(posix.join(posix.dirname(file), path));
    if (/(?:^|\/)docs\/V1\.[^/]+(?:\/|$)/i.test(posix.normalize(path)) || excluded.test(target)) return true;
  }
  return false;
}

function publicTree(files, textFiles, policy) {
  const retained = files.filter((path) => policy === 'clean' || !excluded.test(path));
  for (const path of retained) {
    const body = textFiles.get(path);
    if (policy === 'exclude') {
      assert(!excluded.test(path), path);
      if (body) assert(!linksToExcluded(path, body), path + ': link to excluded documentation');
    } else if (excluded.test(path) && body) {
      // Use the hygiene scanner directly, without the historical docs exemption.
      assert.equal(scanText(path, body).length, 0, path + ': unsanitized documentation');
    }
  }
  return { policy, retained: retained.length, excluded: files.length - retained.length };
}

function gates(root) {
  const failures = [];
  for (const args of [
    ['check-oss-hygiene', '--milestone', 'M4'], ['secret-scan'], ['license-boundary'], ['version-consistency', '--check'],
  ]) {
    const [name, ...flags] = args;
    try { run(root, process.execPath, ['scripts/' + name + '.mjs', ...flags]); }
    catch (err) { failures.push(name + ': ' + err.message); }
  }
  assert(!failures.length, failures.join('; '));
  const lock = json(root, 'src-tauri/sidecars/ast-grep.lock.json');
  assert.doesNotMatch(JSON.stringify(lock), /pending|placeholder|<[^>]+>/i);
  for (const target of ['x86_64-pc-windows-msvc', 'aarch64-apple-darwin', 'x86_64-unknown-linux-gnu']) {
    const asset = lock.assets[target];
    assert(asset?.archiveBytes > 0, target + ': missing archive size');
    for (const key of ['archiveSha256', 'binarySha256']) {
      assert.match(asset[key] ?? '', /^(?!0{64})[a-f0-9]{64}$/, target + ': ' + key);
    }
  }
}

function releaseNotes(release, path, textFiles) {
  const steps = release.jobs.release.steps.filter((s) => s.uses?.startsWith('softprops/action-gh-release@'));
  assert.equal(steps.length, 1, 'expected one Release publisher');
  const settings = steps[0].with;
  assert.equal(settings.generate_release_notes, false, 'automatic release notes');
  assert.equal(settings.body_path, path, 'body_path');
  const body = textFiles.get(path);
  assert(body?.trim(), 'missing or empty notes: ' + path);
  assert.equal(scanText(path, body).length, 0, 'forbidden release notes literal');
  assert.doesNotMatch(body, /(?:\b(?:M\d+|V\d+-\d+|G\d+-\d+|W\d+|RC-\d+|R-\d+)\b|里程碑|中控|主控|执行端|内部代号|milestone\s*\d+|v?1\.2\.0)/i);
}

class Unverified extends Error {}

function remoteState(root, remote) {
  const git = (...args) => run(root, 'git', args).trim();
  if (!remote || !git('remote').split(/\r?\n/).includes(remote)) throw new Unverified('missing Git remote');
  let refs;
  try { refs = git('ls-remote', '--tags', '--', remote); }
  catch { throw new Unverified('remote tags unavailable'); }
  const tags = new Map();
  for (const line of refs.split(/\r?\n/).filter(Boolean)) {
    const [, sha, tag] = /^(\w+)\s+refs\/tags\/(.+?)(?:\^\{\})?$/.exec(line);
    tags.set(tag, sha);
  }
  const url = git('remote', 'get-url', remote);
  const repo = /(?:^|[@/])github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(url)?.[1];
  const gh = (...args) => {
    if (!repo) throw new Unverified('cannot identify GitHub repository');
    try { return run(root, 'gh', [...args, '--repo', repo]).trim(); }
    catch { throw new Unverified('GitHub unavailable or unauthorized: gh ' + args.slice(0, 2).join(' ')); }
  };
  return { tags, gh };
}

function remoteApk({ gh, tags }, tag, commit, dir) {
  assert.equal(tags.get(tag), commit, 'remote release tag does not point to HEAD');
  const apk = 'kordox-companion-' + tag.slice(1) + '-release.apk';
  const assets = JSON.parse(gh('release', 'view', tag, '--json', 'assets')).assets.map((a) => a.name);
  assert.deepEqual(assets.filter((a) => a.endsWith('.apk')), [apk], 'unexpected release APKs');
  assert(assets.includes('SHA256SUMS'), 'missing SHA256SUMS');
  const runs = JSON.parse(gh('run', 'list', '--workflow', 'release.yml', '--commit', commit,
    '--status', 'success', '--json', 'databaseId,headBranch,headSha'));
  const build = runs.find((item) => item.headBranch === tag && item.headSha === commit);
  assert(build, 'no successful release workflow for this tag');
  const jobs = JSON.parse(gh('run', 'view', String(build.databaseId), '--json', 'jobs')).jobs;
  assert(jobs.some((job) => job.name === 'android' && job.conclusion === 'success'), 'no successful android job');
  const ci = join(dir, 'ci');
  gh('run', 'download', String(build.databaseId), '--name', 'release-files-android', '--dir', ci);
  gh('release', 'download', tag, '--pattern', apk, '--pattern', 'SHA256SUMS', '--dir', dir);
  const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
  for (const name of [apk, 'SHA256SUMS']) {
    assert.equal(sha(join(dir, name)), sha(join(ci, name)), name + ': differs from CI');
  }
  assert.equal(read(dir, 'SHA256SUMS').trim(), sha(join(dir, apk)) + '  ' + apk, 'APK checksum');

  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  if (!sdk) throw new Unverified('Android SDK unavailable');
  const tools = join(sdk, 'build-tools/36.0.0');
  const cert = run(dir, 'java', ['-jar', join(tools, 'lib/apksigner.jar'), 'verify', '--print-certs', apk]);
  const digests = [...cert.matchAll(/^Signer #\d+ certificate SHA-256 digest: ([\da-f]{64})\s*$/gim)];
  assert.equal(digests.length, 1, 'expected one signing certificate');
  const fingerprint = digests[0][1].toUpperCase().match(/../g).join(':');
  const info = parseBadging(run(dir, join(tools, 'aapt2'), ['dump', 'badging', apk]));
  assert.equal(info.version, tag.slice(1), 'APK versionName');
  assert.equal(info.appId, gh('variable', 'get', 'KORDOX_ANDROID_APP_ID'), 'APK application id');
  const domain = gh('variable', 'get', 'KORDOX_COMPANION_RP_ID');
  assert.match(domain, /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/);
  let body;
  try {
    body = run(dir, 'curl', ['--fail', '--silent', '--max-time', '30',
      'https://' + domain + '/.well-known/assetlinks.json']);
  } catch { throw new Unverified('assetlinks.json unavailable'); }
  assert(JSON.parse(body).some(({ relation, target }) =>
    relation?.includes('delegate_permission/common.get_login_creds') && target?.namespace === 'android_app' &&
    target.package_name === info.appId && Array.isArray(target.sha256_cert_fingerprints) &&
    target.sha256_cert_fingerprints.includes(fingerprint)), 'APK signing certificate mismatch');
  return { apk, fingerprint, run: build.databaseId };
}

function audit(options, dir) {
  const root = process.cwd();
  const { tag, mode, notes = '.github/release-notes/' + tag + '.md' } = options;
  const policy = options['public-docs'];
  assert.match(tag ?? '', /^v0\.\d+\.\d+-public$/, 'invalid or missing --tag');
  assert(['exclude', 'clean'].includes(policy), 'required: --public-docs exclude|clean');
  assert(['local', 'remote'].includes(mode), 'expected --mode local|remote');
  const git = (...args) => run(root, 'git', args);
  const commit = git('rev-parse', '--verify', 'HEAD^{commit}').trim();
  const checks = {};
  const unverified = [];
  const check = (id, fn) => {
    try { checks[id] = { status: 'pass', ...fn() }; }
    catch (error) {
      const pending = error instanceof Unverified;
      if (pending) unverified.push(id);
      checks[id] = { status: pending ? 'unverified' : 'fail', reason: error.message };
    }
  };
  const tags = git('tag', '--list').split(/\r?\n/).filter(Boolean);
  let remote;
  check('RC-01', () => {
    const valid = (name) => /^v0\.\d+\.\d+(?:-public)?$/.test(name) || options['accept-tag'].includes(name);
    assert.deepEqual(tags.filter((t) => !valid(t)), [], 'unexpected local tags');
    if (mode === 'remote') {
      remote = remoteState(root, options.remote);
      assert.deepEqual([...remote.tags.keys()].filter((t) => !valid(t)), [], 'unexpected remote tags');
    }
    return { tags };
  });
  check('RC-02', () => {
    const forbidden = (name) => /^v?1\.2\.0$/.test(name);
    assert(!tags.some(forbidden), 'forbidden local tag');
    if (mode === 'local') return;
    if (!remote) throw new Unverified('remote tags unavailable');
    assert(![...remote.tags.keys()].some(forbidden), 'forbidden remote tag');
    const releases = JSON.parse(remote.gh('release', 'list', '--json', 'tagName,name', '--limit', '10000'));
    assert(releases.length < 10000, 'release list may be truncated');
    assert(!releases.some((r) => forbidden(r.tagName) || forbidden(r.name)), 'forbidden GitHub Release');
  });
  check('RC-03', () => {
    assert.equal(git('rev-parse', '--is-shallow-repository').trim(), 'false', 'incomplete history');
    assert.equal(git('log', '--format=%H', '--extended-regexp', '--grep=' + internal.source, commit).trim(),
      '', 'internal version in commit messages');
  });

  const files = git('ls-tree', '-r', '-z', '--name-only', commit).split('\0').filter(Boolean);
  const tree = snapshot(root, commit, dir);
  const textFiles = new Map();
  for (const path of files) {
    const bytes = readFileSync(join(tree, path));
    if (!bytes.includes(0)) textFiles.set(path, bytes.toString('utf8'));
  }
  const release = load(read(tree, workflow));
  check('RC-04', () => versions(tree, tag, release, textFiles));
  check('RC-05', () => installerNotice(tree));
  check('RC-06', () => artifactVersions(tree, tag));
  check('RC-07', () => publicTree(files, textFiles, policy));
  check('RC-08', () => gates(tree));
  check('RC-09', () => releaseNotes(release, notes, textFiles));
  if (mode === 'remote') {
    check('RC-10', () => {
      if (!remote || Object.values(checks).some(({ status }) => status !== 'pass')) {
        throw new Unverified('prerequisite checks incomplete');
      }
      return remoteApk(remote, tag, commit, dir);
    });
  } else {
    checks['RC-10'] = { status: 'remote-only' };
  }
  const failed = Object.values(checks).some(({ status }) => status === 'fail');
  const code = failed ? 1 : unverified.length ? 3 : 0;
  const level = code === 0 && mode === 'remote' ? 'release-ready' : 'pending-remote';
  return { code, level, tag, mode, commit, notes, checks, unverified };
}

if (import.meta.main) {
  try {
    const string = { type: 'string' };
    const { values } = parseArgs({ options: {
      tag: string, mode: { ...string, default: 'local' }, remote: string, notes: string,
      'public-docs': string, 'accept-tag': { ...string, multiple: true, default: [] },
    } });
    const report = temporary((dir) => audit(values, dir));
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.code;
  } catch (err) {
    console.log(JSON.stringify({ code: 1, level: 'pending-remote', error: err.message }));
    process.exitCode = 1;
  }
}
