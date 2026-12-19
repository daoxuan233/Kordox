import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { run } from './release-cleanroom-check.mjs';
import { version } from './version-consistency.mjs';

const script = fileURLToPath(new URL('./release-cleanroom-check.mjs', import.meta.url));
const tag = 'v' + version;
const internal = 'v' + '1.2.0';
const forbidden = 'sync' + '-console';
const notes = '.github/release-notes/' + tag + '.md';
const workflow = '.github/workflows/release.yml';
const spec = ['--public-docs', 'exclude'];
const historical = 'docs/' + 'V1.2/m2/file.md';
const sidecar = 'crates/arr-kernel/tests/v12_m3_transport_sidecar.rs';
const security = 'crates/arr-kernel/tests/v12_m5_security.rs';

function fixture(t, size = 1) {
  const root = mkdtempSync(join(tmpdir(), 'cleanroom-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => run(root, 'git', args);
  const write = (path, data) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof data === 'string' ? data : JSON.stringify(data));
  };
  const read = (path) => readFileSync(join(root, path), 'utf8');
  const copy = (path) => write(path, readFileSync(new URL('../' + path, import.meta.url), 'utf8'));
  const commit = (message = 'preview') => {
    git('add', '-A');
    git('commit', '-qm', message);
  };
  function check(code, args = spec, ...failed) {
    const out = join(root, '.git/check.json');
    const fd = openSync(out, 'w');
    let result;
    try {
      result = spawnSync(process.execPath, [script, '--tag', tag, ...args], {
        cwd: root, stdio: ['ignore', fd, 'inherit'],
      });
    } finally { closeSync(fd); }
    if (result.error) throw result.error;
    const report = JSON.parse(readFileSync(out, 'utf8'));
    assert.equal(result.status, code, JSON.stringify(report));
    assert.equal(report.code, code);
    assert.equal(report.level, 'pending-remote');
    for (const id of failed) assert.equal(report.checks?.[id]?.status, 'fail', JSON.stringify(report));
    return report;
  }

  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  const crates = Array.from({ length: size }, (_, i) => 'crate' + i);
  write('Cargo.toml', '[workspace]\nresolver = "2"\nmembers = ' + JSON.stringify(crates) +
    '\n[workspace.package]\nversion = "' + version + '"\n');
  for (const name of crates) {
    write(name + '/Cargo.toml', '[package]\nname = "' + name + '"\nversion.workspace = true\nedition = "2021"\n');
    write(name + '/src/lib.rs', '');
  }
  run(root, 'cargo', ['generate-lockfile', '--offline']);
  for (const dir of ['', 'companion/', 'companion-shell/']) {
    write(dir + 'package.json', { version });
    write(dir + 'package-lock.json', { version, packages: { '': { version }, dep: { version: internal } } });
  }
  for (const path of [workflow, 'README.md', 'README.zh-CN.md', sidecar, security,
    'src-tauri/tauri.conf.json', 'src-tauri/tauri.release.conf.json', 'src-tauri/sidecars/ast-grep.lock.json',
    'src-tauri/src/ipc/commands/app.rs', 'src/components/developer/DeveloperPanel.tsx',
    'companion-shell/android/app/build.gradle']) copy(path);
  // Small stand-ins isolate the four subprocess contracts from unrelated repo requirements.
  write('scripts/version-consistency.mjs', "const version = '" + version + "';\n");
  for (const name of ['secret-scan', 'check-oss-hygiene', 'license-boundary']) write('scripts/' + name + '.mjs', '');
  write(notes, 'Public preview');
  write(historical, 'Public specification');
  commit();
  return { root, git, write, read, commit, check };
}

test('RC-01 allows only public or explicitly accepted tags; RC-02 overrides acceptance', (t) => {
  const { git, check } = fixture(t);
  git('tag', 'v1.1.0');
  git('tag', 'v0.2.0');
  check(1, spec, 'RC-01');
  const accepted = [...spec, '--accept-tag', 'v1.1.0'];
  check(0, accepted);
  for (const name of [internal, internal.slice(1)]) {
    git('tag', name);
    check(1, [...accepted, '--accept-tag', name], 'RC-02');
    git('tag', '-d', name);
  }
});

test('RC-03 scans bodies in earlier commits, not just HEAD', (t) => {
  const { write, commit, check } = fixture(t);
  write('a.txt', 'first');
  commit('first\n\n' + internal);
  write('a.txt', 'second');
  commit();
  check(1, spec, 'RC-03');
});

for (const size of [19, 21]) {
  test('RC-04 validates every lock entry for ' + size + ' metadata members', (t) => {
    const { read, write, commit, check } = fixture(t, size);
    assert.equal(check(0).checks['RC-04'].members, size);
    const entry = 'name = "crate' + (size - 1) + '"\nversion = "';
    write('Cargo.lock', read('Cargo.lock').replace(entry + version, entry + '9.0.0'));
    commit();
    const report = check(1, spec, 'RC-04');
    assert.match(report.checks['RC-04'].reason, /Cargo\.lock/);
  });
}

test('RC-04 catches lock root drift, non-neutral fixtures and non-document text separately', (t) => {
  const { read, write, commit, check } = fixture(t);
  for (const [path, bad] of [
    ['companion/package-lock.json', { version, packages: { '': { version: '0.0.1' } } }],
    [sidecar, read(sidecar).replace('9.9.0', internal.slice(1))],
    [security, read(security).replaceAll('9.9.0', internal.slice(1))],
    ['crate0/src/lib.rs', '// ' + internal],
  ]) {
    const good = read(path);
    write(path, bad);
    commit();
    check(1, spec, 'RC-04');
    write(path, good);
  }
});

test('RC-05 and RC-06 reject internal MSI and release overrides', (t) => {
  const { read, write, commit, check } = fixture(t);
  write('README.zh-CN.md', read('README.zh-CN.md') + '\n1.2.0.0');
  write('src-tauri/tauri.release.conf.json', { version: '1.0.0' });
  commit();
  check(1, spec, 'RC-05', 'RC-06');
});

test('RC-07 clean scans without exemptions, exclude checks HEAD links only', (t) => {
  const { write, commit, check } = fixture(t);
  const clean = ['--public-docs', 'clean'];
  check(0, clean);
  write(historical, forbidden);
  write('src/demo.rs', '// ../' + historical + '\ninclude_str!("../' + historical + '");');
  commit();
  check(1, clean, 'RC-07');
  const path = 'src/demo.txt';
  const links = ['[spec](../' + historical + ')', '[id]: <../' + historical + '>',
    '<a href="/' + historical + '">', "<img src='../" + historical + "'>"];
  write(path, links[0]);
  assert.equal(check(0).checks['RC-07'].excluded, 1);
  for (const link of links) {
    write(path, link);
    commit();
    write(path, 'not a link');
    check(1, spec, 'RC-07');
  }
});

test('RC-08 rejects a placeholder digest or a failing subprocess', (t) => {
  const { write, read, commit, check } = fixture(t);
  const path = 'src-tauri/sidecars/ast-grep.lock.json';
  const lock = read(path);
  write(path, lock.replace(/[a-f0-9]{64}/, '<pending>'));
  commit();
  check(1, spec, 'RC-08');
  write(path, lock);
  write('scripts/secret-scan.mjs', 'process.exitCode = 1;');
  commit();
  check(1, spec, 'RC-08');
});

test('RC-09 requires reviewed, tracked notes at the exact configured path', (t) => {
  const { write, read, commit, check } = fixture(t);
  const original = read(workflow);
  write(workflow, original.replace('generate_release_notes: false', 'generate_release_notes: true'));
  commit();
  check(1, spec, 'RC-09');
  write(workflow, original.replace(notes, 'other.md'));
  write('other.md', 'Preview');
  commit();
  check(1, spec, 'RC-09');
  const custom = [...spec, '--notes', 'other.md'];
  check(0, custom);
  write('other.md', forbidden);
  commit();
  check(1, custom, 'RC-09');
});

test('remote evidence is mandatory, and public-docs has no default', (t) => {
  const { check } = fixture(t);
  assert.match(check(1, []).error, /public-docs/);
  for (const args of [[], ['--remote', 'origin']]) {
    const report = check(3, [...spec, '--mode', 'remote', ...args]);
    assert(report.unverified.includes('RC-10'));
  }
});
