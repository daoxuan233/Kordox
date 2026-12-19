import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { scanText } from './check-oss-hygiene.mjs';

const script = fileURLToPath(new URL('./check-oss-hygiene.mjs', import.meta.url));
// Use placeholders so these synthetic fixtures do not themselves require an exception.
const keyword = 'sync~console'.replace('~', '-');
const entry = (path_glob, expires = 'never') => ({ path_glob, reason: 'Test input', expires });

function fixture(t, allowlist = [], files = { 'src/active.txt': keyword }) {
  const root = mkdtempSync(join(tmpdir(), 'oss-hygiene-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const inputs = { 'scripts/oss-hygiene.allowlist.json': JSON.stringify(allowlist), ...files };
  for (const [path, content] of Object.entries(inputs)) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  const run = (...args) => {
    // Use ordinary files: restricted Windows test hosts may disallow named pipes.
    const stdout = join(root, 'stdout');
    const stderr = join(root, 'stderr');
    const fds = [openSync(stdout, 'w'), openSync(stderr, 'w')];
    try {
      const result = spawnSync(process.execPath, [script, '--root', root, ...args], {
        stdio: ['ignore', ...fds],
      });
      assert.ifError(result.error);
      assert.equal(readFileSync(stderr, 'utf8'), '');
      return { status: result.status, stdout: readFileSync(stdout, 'utf8') };
    } finally {
      fds.forEach((fd) => closeSync(fd));
    }
  };
  return {
    json(...args) {
      const { status, stdout } = run('--json', ...args);
      return { status, ...JSON.parse(stdout) };
    },
    text: run,
  };
}

test('an unallowlisted hit fails with a source location', (t) => {
  const { status, hits, summary } = fixture(t).json();
  assert.equal(status, 1);
  assert.deepEqual(hits, [{ path: 'src/active.txt', line: 1, column: 1, match: keyword, allowed: false }]);
  assert.equal(summary.violations, 1);
});

test('a live exception passes, including historical docs and legacy fixtures', (t) => {
  const migration = 'crates/arr-kernel/migrations/0004_policy.sql';
  const docs = 'docs/V1.2/m0/spec.md';
  const legacy = 'crates/arr-kernel/tests/fixtures/legacy/old.json';
  const { status, hits, allowlist, summary } = fixture(t, [
    entry('crates/arr-kernel/migrations/000[1-6]_*.sql'),
    entry('docs/V1.*/**'),
    entry('**/tests/fixtures/legacy/**'),
  ], { [migration]: keyword, [docs]: keyword, [legacy]: keyword }).json();
  assert.equal(status, 0);
  assert.equal(summary.violations, 0);
  assert.equal(hits.length, 3);
  assert.ok(hits.every((hit) => hit.allowed));
  assert.deepEqual(allowlist.map((item) => item.hits), [1, 1, 1]);
});

test('an expired entry fails even when another entry covers the hit', (t) => {
  const { status, summary } = fixture(t, [entry('src/**', '2000-01-01'), entry('src/*.txt')]).json();
  assert.equal(status, 1);
  assert.equal(summary.violations, 0);
  assert.equal(summary.expired, 1);
  assert.equal(summary.stale, 0);
});

test('a milestone entry expires upon entry into that milestone', (t) => {
  const { json } = fixture(t, [entry('src/**', 'M3')]);
  assert.equal(json('--milestone', 'M2').status, 0);
  const { status, summary } = json('--milestone', 'M3');
  assert.equal(status, 1);
  assert.equal(summary.expired, 1);
  assert.equal(summary.violations, 1);
});

test('an existing but zero-hit allowlist entry is stale', (t) => {
  const { status, summary } = fixture(t, [entry('src/**')], { 'src/clean.txt': 'clean' }).json();
  assert.equal(status, 1);
  assert.equal(summary.violations, 0);
  assert.equal(summary.stale, 1);
});

test('UTF-8 BOM, CRLF, both Windows path separators and backslash globs work', (t) => {
  const home = (separator, initial = 'U') => `C:${separator}${initial}sers${separator}123`;
  const plain = home('\\');
  const escaped = home('\\\\');
  const forward = home('/', 'u');
  const { status, hits } = fixture(t, [entry('src\\nested\\*.txt')], {
    'src/nested/input.txt': `\uFEFF${plain}\r\n ${escaped}\r\n ${forward}\r\n`,
    'scripts/oss-hygiene.allowlist.json': `\uFEFF${JSON.stringify([entry('src\\nested\\*.txt')])}\r\n`,
  }).json();
  assert.equal(status, 0);
  assert.deepEqual(hits, [
    { path: 'src/nested/input.txt', line: 1, column: 1, match: plain, allowed: true },
    { path: 'src/nested/input.txt', line: 2, column: 2, match: escaped, allowed: true },
    { path: 'src/nested/input.txt', line: 3, column: 2, match: forward, allowed: true },
  ]);
});

test('versioned doc archives are tracked by the exception, but top-level docs and new roots are blocking', (t) => {
  const blockingPaths = [
    '.github/workflows/example.yml', 'CLA.md', 'CONTRIBUTING.md', 'LICENSE', 'NOTICE',
    'README.zh-CN.md', 'TRADEMARK.md', 'catalog/item.json', 'companion/example.txt',
    'docs/index.html', 'guides/example.md', 'relay/example.txt', 'sidecars/example.txt',
  ];
  const docs = ['docs/V1.0/old.md', 'docs/V1.1/old.md', 'docs/V1.2/spec.md'];
  const { status, hits, summary } = fixture(t, [entry('docs/V1.*/**')], {
    ...Object.fromEntries([...blockingPaths, ...docs].map((path) => [path, keyword])),
    'src/target/output.txt': keyword,
    'src/node_modules/package.txt': keyword,
    'src/dist/output.txt': keyword,
  }).json();
  assert.equal(status, 1);
  assert.equal(summary.stale, 0);
  assert.deepEqual(hits.filter((hit) => hit.allowed).map((hit) => hit.path), docs);
  assert.deepEqual(hits.filter((hit) => !hit.allowed).map((hit) => hit.path), blockingPaths);
});

test('a lowercase Windows drive is blocked without an exception', (t) => {
  const home = ['c:', 'Users', '12345'].join('/');
  const { status, hits } = fixture(t, [], { 'src/path.txt': home }).json();
  assert.equal(status, 1);
  assert.deepEqual(hits, [{ path: 'src/path.txt', line: 1, column: 1, match: home, allowed: false }]);
});

test('unexpected encoding skips fail in JSON and text, but known binary assets pass', (t) => {
  const binary = Buffer.from([0, 1]);
  const { json, text } = fixture(t, [], {
    'scripts/legacy.ps1': Buffer.from(`\uFEFF${keyword}`, 'utf16le'),
    'src/invalid.ts': Buffer.from([0xff]),
    'src/unknown': Buffer.from([0, 1]),
    'src/binary.PNG': binary,
  });
  const { status, skipped, summary } = json();
  assert.equal(status, 1);
  assert.equal(summary.violations, 0);
  assert.equal(summary.skipped, 3);
  assert.deepEqual(skipped, [
    { path: 'scripts/legacy.ps1', reason: 'NUL byte' },
    { path: 'src/invalid.ts', reason: 'invalid UTF-8' },
    { path: 'src/unknown', reason: 'NUL byte' },
  ]);
  const { status: textStatus, stdout } = text();
  assert.equal(textStatus, 1);
  for (const { path, reason } of skipped) assert.ok(stdout.includes(`Skipped ${path}: ${reason}`));
  assert.match(stdout, /3 skipped files/);
  assert.doesNotMatch(stdout, /binary\.PNG/);
  assert.equal(fixture(t, [], { 'src/binary.PNG': binary }).json().status, 0);
});

test('only the three release ast-grep sidecars are exempt', (t) => {
  const staged = (name) => ({ [`src-tauri/binaries/${name}`]: Buffer.from([0, 1]) });
  for (const name of ['ast-grep-x86_64-pc-windows-msvc.exe', 'ast-grep-aarch64-apple-darwin', 'ast-grep-x86_64-unknown-linux-gnu']) {
    assert.equal(fixture(t, [], staged(name)).json().status, 0);
  }
  for (const name of ['sg-x86_64-unknown-linux-gnu', 'ast-grep2-aarch64-apple-darwin', 'ast-grep-x86_64-unknown-linux-gnu.exe']) {
    assert.notEqual(fixture(t, [], staged(name)).json().status, 0);
  }
});

test('only staged context sidecar binaries are exempt, not text or other binaries', (t) => {
  const windows = 'src-tauri/binaries/kordox-ctx-mcp-x86_64-pc-windows-msvc.exe';
  const linux = 'src-tauri/binaries/kordox-ctx-mcp-x86_64-unknown-linux-gnu';
  const other = 'src-tauri/binaries/unexpected.exe';
  const binary = Buffer.from([0, 1]);
  assert.equal(fixture(t, [], { [windows]: binary, [linux]: binary }).json().status, 0);
  const { status, hits, skipped } = fixture(t, [], { [windows]: keyword, [other]: binary }).json();
  assert.equal(status, 1);
  assert.equal(hits[0].path, windows);
  assert.deepEqual(skipped, [{ path: other, reason: 'NUL byte' }]);
});

test('all configured token variants are reported by the CLI and fail the gate', (t) => {
  const tokens = [
    'sync~-console', 'Sync~Console', 'sync~Console', 'sync~_console', 'SYNC~_CONSOLE',
    'mac~-bridge', 'Mac~Bridge', 'mac~Bridge', 'mac~_bridge', 'MAC~_BRIDGE',
    'bridge~Node', 'bridge~_node', 'bridge~Agent',
    'Bridge~Confirm', 'Bridge~Confirmation', 'BRIDGE~_CONFIRM',
    'Bridge~ProjectUnmapped', 'BRIDGE~_PROJECT_UNMAPPED', 'Bridge~TaskFailed', 'BRIDGE~_TASK_FAILED',
    'confirm~NewRemoteTask', 'confirm~_new_remote_task', 'Confirm~NewRemoteTask', 'CONFIRM~_NEW_REMOTE_TASK',
    'bridge~_task_', 'bridge~Task', 'legacy~_sync_pause', 'legacy~SyncPause',
    'Legacy~SyncPause', 'LEGACY~_SYNC_PAUSE',
    'U~-01', 'Local~AnthropicForbidden', 'LOCAL~_ANTHROPIC_FORBIDDEN',
    'allow~_local_anthropic', 'allow~LocalAnthropic', 'Allow~LocalAnthropic', 'ALLOW~_LOCAL_ANTHROPIC',
    'mac~-1', 'mac~-2', 'local~-win', 'D~-06', 'P~-13', 'M3~-PROBE-02', 'Q-M3~-01',
    '127.0.0.1~:18765',
  ].map((token) => token.replace('~', ''));
  const { status, hits, summary } = fixture(t, [], { 'src/variants.txt': tokens.join('\n') }).json();
  assert.equal(status, 1);
  assert.equal(summary.violations, tokens.length);
  assert.deepEqual(hits.map((hit) => hit.match), tokens);
});

test('X-30: names retired by the M1 Remote* / RemoteJob* rename are blocked as whole tokens', (t) => {
  // Every token is reported in full (compounds included), so a renamed identifier cannot hide behind a suffix.
  const tokens = [
    'Bridge~ConfirmRequired', 'BRIDGE~_CONFIRM_REQUIRED', 'Bridge~ConfirmDialog', 'BRIDGE~_CONFIRM',
    'Bridge~Unavailable', 'Bridge~AuthFailed', 'Bridge~ResultUnknown', 'Bridge~Recheck', 'Bridge~LinkDialog',
    'BRIDGE~_UNAVAILABLE', 'BRIDGE~_UNAVAILABLE_OLD', 'BRIDGE~_UNAVAILABLE2', 'BRIDGE~_AUTH_FAILED', 'BRIDGE~_RESULT_UNKNOWN',
    'BRIDGE~_AUTH_RECOVERY', 'Bridge~Client',
    'BRIDGE~_TASK_FAILED_2', 'Bridge~ProjectUnmappedSuffix',
    'bridge~ProjectId', 'bridge~FallbackAuto', 'bridge~OfflineDark', 'bridge~IsoRef',
    'bridge~_project_id', 'bridge~_isolation_refs', 'bridge~_iso_gc', 'bridge~-iso', 'bridge~-offline',
    'Remote~Task', 'Remote~TaskPanel', 'remote~TaskId', 'remote~TaskCancel', 'remote~_task', 'remote~_task_cancel',
    'REMOTE~_TASK', 'REMOTE~_TASK_CAPS',
  ].map((token) => token.replace('~', ''));
  const path = 'src/retired.txt';
  const content = tokens.join('\n');
  assert.deepEqual(scanText(path, content).map((hit) => hit.match), tokens);
  const { status, hits, summary } = fixture(t, [], { [path]: content }).json();
  assert.equal(status, 1);
  assert.equal(summary.violations, tokens.length);
  assert.deepEqual(hits.map((hit) => hit.match), tokens);
  // Inside a ref path the retired namespace is still caught.
  assert.deepEqual(scanText(path, 'refs/heads/bridge~-iso/span-1'.replace('~', '')).map((hit) => hit.match), [
    'bridge~-iso'.replace('~', ''),
  ]);
});

test('the exact Android platform error code passes in both milestones', (t) => {
  const code = 'BRIDGE~_UNAVAILABLE'.replace('~', '');
  const paths = ['android-shell', 'common', 'types'].map((name) => 'companion/src/platform/' + name + '.ts');
  const source = `type Code = '${code}';\nthrow new Error('${code}');`;
  const { json } = fixture(t, [], Object.fromEntries(paths.map((path) => [path, source])));
  for (const milestone of ['M3', 'M4']) assert.equal(json('--milestone', milestone).status, 0);
  for (const path of paths) {
    const other = [code + '_OLD', 'BRIDGE~_AUTH_FAILED'.replace('~', ''), 'Bridge~Client'.replace('~', '')];
    assert.deepEqual(scanText(path, other.join(' ')).map((hit) => hit.match), other);
  }
});

test('Android generated directories are excluded only at their exact locations', (t) => {
  const android = 'companion-shell/android';
  const generated = ['build', '.gradle', '.kotlin', '.cxx', 'app/build', 'app/src/main/assets/public',
    'capacitor-cordova-android-plugins'];
  const live = [`${android}/app/src/main/java/MainActivity.java`, `${android}/build.gradle`,
    `${android}/build-tools/input.txt`, `${android}/app/src/main/assets/public-extra/input.txt`, 'src/build/input.txt'];
  const { hits, skipped, status } = fixture(t, [], {
    ...Object.fromEntries(live.map((path) => [path, keyword])),
    ...Object.fromEntries(generated.map((path) => [`${android}/${path}/generated.jar`, Buffer.from([0, 1])])),
  }).json();
  assert.equal(status, 1);
  assert.deepEqual(skipped, []);
  assert.deepEqual(hits.map(({ path }) => path).sort(), live.sort());
});

test('case near-misses, embedded words and the current Remote* names are not blocked', (t) => {
  const path = 'src/clean.txt';
  const content = [
    'Sync-Console SYNC_console Mac-Bridge MAC_bridge',
    'xBridge~TaskFailed _BRIDGE~_PROJECT_UNMAPPED'.replaceAll('~', ''),
    'xU~-01 Q-M3~-010 mac~-12 local~-window'.replaceAll('~', ''),
    'eventBridge useGlobalEventBridge mountBridge is-bridge bridge-isolated bridge-offlineX',
    'xRemote~Task myremote~_task'.replaceAll('~', ''),
    'a bridge, the Bridge. BRIDGE / GUARD',
    'RemoteJobPanel remoteJobId remote_job_cancel REMOTE_JOB_CAPS remoteProjectId remote-offline',
    'REMOTE_UNAVAILABLE REMOTE_AUTH_FAILED REMOTE_RESULT_UNKNOWN CONFIRMATION_REQUIRED remote_redispatch',
  ].join('\n');
  assert.deepEqual(scanText(path, content), []);
  const { status, hits } = fixture(t, [], { [path]: content }).json();
  assert.equal(status, 0);
  assert.deepEqual(hits, []);
});

test('the repository allowlist keeps production exceptions exact and docs limited to versioned archives', () => {
  const allowlist = JSON.parse(
    readFileSync(fileURLToPath(new URL('./oss-hygiene.allowlist.json', import.meta.url)), 'utf8').trimStart(), // trimStart also drops a UTF-8 BOM (U+FEFF is ECMAScript whitespace)
  );
  const globs = allowlist.map((item) => item.path_glob);
  assert.ok(!globs.includes('docs/**'), 'top-level docs must not be blanket-exempted');
  assert.ok(globs.includes('docs/V1.*/**'));
  for (const item of allowlist) {
    assert.ok(typeof item.reason === 'string' && item.reason.trim().length > 0, item.path_glob);
    if (item.path_glob.startsWith('src/')) {
      // Only the legacy mock namespace was renewed through M4.
      assert.doesNotMatch(item.path_glob, /[*?[{]/, item.path_glob);
      assert.equal(item.expires, item.path_glob === 'src/ipc/mock/legacyNamespace.ts' ? 'M4' : 'M3', item.path_glob);
    }
  }
});
