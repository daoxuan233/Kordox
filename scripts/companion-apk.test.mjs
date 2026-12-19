import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { BASELINE, buildApks, checkDependencies, parseBadging } from './companion-apk.mjs';

const appId = 'org.example.kordox';
const version = '0.6.1-public';
const android = 'companion-shell/android';
const out = 'target/companion-apk';
const permissions = ['ACCESS_NETWORK_STATE', 'INTERNET', 'CAMERA', 'POST_NOTIFICATIONS', 'WAKE_LOCK'];
const customPermission = appId + '.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION';
const allowed = [
  'package: ' + appId, "permission: name='" + customPermission + "'",
  ...permissions.map((permission) => "uses-permission: name='android.permission." + permission + "'"),
  'uses-permission: ' + customPermission,
].join('\n');
const badging = "package: name='" + appId + "' versionCode='60107' versionName='" + version +
  "' compileSdkVersion='36'\nsdkVersion:'29'\ntargetSdkVersion:'36'\n";
const manifest = [
  'E: manifest (line=1)',
  '    E: application (line=3)',
  '      A: http://schemas.android.com/apk/res/android:networkSecurityConfig(0x01010527)=@0x7f120001',
  '      A: http://schemas.android.com/apk/res/android:usesCleartextTraffic(0x010104ec)=false',
].join('\n');
const resources = '    resource 0x7f120001 xml/network_security_config\n      () (file) res/xml/network_security_config.xml type=XML';
const xml = [
  'E: network-security-config (line=1)',
  '    E: base-config (line=2)',
  '      A: cleartextTrafficPermitted="false" (Raw: "false")',
  '        E: trust-anchors (line=3)',
  '            E: certificates (line=4)',
  '              A: src="system" (Raw: "system")',
].join('\n');
const certDigest = 'ab'.repeat(32);
const assetLinks = [{
  relation: ['delegate_permission/common.get_login_creds'],
  target: { namespace: 'android_app', package_name: appId, sha256_cert_fingerprints: [Array(32).fill('AB').join(':')] },
}];
const hash = (value) => createHash('sha256').update(value).digest('hex');
const index = '<!doctype html><title>Companion</title>';
const info = {
  buildHash: hash('index.html\t' + hash(index) + '\n'),
  files: [{ path: 'index.html', sha256: hash(index) }],
};

function workspace(t, prefix = 'companion-apk-test-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(root, path, content) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
}

function fixture(t, overrides = {}) {
  const root = workspace(t);
  write(root, 'companion-shell/package.json', { version });
  write(root, 'target/companion-dist/build-info.json', info);
  const env = {
    ANDROID_HOME: join(root, 'sdk'),
    KORDOX_ANDROID_APP_ID: appId,
    VITE_COMPANION_RP_ID: 'companion.example.org',
    KORDOX_ANDROID_BUILD_NUMBER: '07',
  };
  if (overrides.signing) {
    env.KORDOX_ANDROID_KEYSTORE_FILE = join(root, 'signing-input');
    write(root, 'signing-input', '');
    for (const part of ['KEYSTORE_PASSWORD', 'KEY_ALIAS', 'KEY_PASSWORD']) {
      env['KORDOX_ANDROID_' + part] = ['dummy', part].join('-');
    }
  }
  const calls = [];
  const steps = [];
  const execute = (command, args, options) => {
    const name = basename(command).replace(/\.exe$|\.bat$/i, '');
    calls.push({ name, args, ...options });
    if (calls.length === overrides.failAt) throw new Error('injected command failure');
    if (name === 'git' && args[0] === 'ls-files') return overrides.untracked ?? '';
    if (name === 'gradle' && args.includes(':app:dependencies')) {
      return overrides.graph ?? 'releaseRuntimeClasspath - Runtime classpath of release.';
    }
    if (name === 'gradle') {
      const variant = args.includes(':app:assembleDebug') ? 'debug' : 'release';
      write(root, android + '/app/build/outputs/apk/' + variant + '/app-' + variant + '.apk', 'fixture ' + variant);
    }
    if (name === 'aapt2') {
      if (args[1] === 'badging') return overrides.badging ?? badging;
      if (args[1] === 'permissions') return overrides.permissions ?? allowed;
      if (args[1] === 'resources') return overrides.resources ?? resources;
      return args.at(-1) === 'AndroidManifest.xml' ? manifest : overrides.xml ?? xml;
    }
    if (name === 'jar' && args[0] === '--list') return [
      'assets/public/index.html', 'assets/public/build-info.json',
      'assets/public/cordova.js', 'assets/public/cordova_plugins.js', overrides.extraAsset ?? '',
    ].join('\n');
    if (name === 'jar' && args[0] === '--extract') {
      write(options.cwd, 'assets/public/index.html', overrides.index ?? index);
      write(options.cwd, 'assets/public/build-info.json', { ...info, buildHash: overrides.buildHash ?? info.buildHash });
    }
    if (name === 'apksigner') return 'Signer #1 certificate SHA-256 digest: ' + certDigest;
    if (name === 'curl') return JSON.stringify(overrides.assetLinks ?? assetLinks);
    return '';
  };
  const build = (opts = {}) => buildApks({ root, env, execute, log: (line) => steps.push(line), ...opts });
  return { root, env, build, steps, calls };
}

test('debug build runs seven ordered steps and ships the APK with a SHA256SUMS entry', (t) => {
  const { root, build, steps, calls } = fixture(t);
  const name = 'kordox-companion-' + version + '-debug.apk';
  assert.deepEqual(build(), [name]);
  assert.deepEqual(steps.map((step) => step[0]), ['1', '2', '3', '4', '5', '6', '7']);
  assert.deepEqual(calls.map(({ args }) => args[0]), [
    'ci', '--prefix', 'scripts/companion-bundle-budget.mjs', 'ci', 'exec',
    'diff', 'ls-files', '-p', '-p', 'dump', 'dump', 'dump', 'dump', 'dump', '--list', '--extract',
  ]);
  assert.equal(calls[1].env.KORDOX_COMPANION_BASE, '/');
  assert.equal(calls[1].env.VITE_COMPANION_RP_ID, 'companion.example.org');
  assert.equal(calls[4].cwd, join(root, 'companion-shell'));
  assert.equal(readFileSync(join(root, out, name), 'utf8'), 'fixture debug');
  assert.equal(readFileSync(join(root, out, 'SHA256SUMS'), 'utf8'), hash('fixture debug') + '  ' + name + '\n');
});

test('plan prints commands without reading the repository or executing anything', (t) => {
  const { root, build, steps } = fixture(t);
  build({ plan: true, release: true, root: join(root, 'absent'), env: {}, execute: assert.fail });
  assert.equal(steps.filter((line) => /^[1-7]\./.test(line)).length, 7);
  const plan = steps.join('\n');
  assert.match(plan, /cap sync android/);
  assert.match(plan, /assembleDebug/);
  assert.match(plan, /assembleRelease/);
  assert.match(plan, /aapt2 dump badging/);
  assert.match(plan, /apksigner verify --print-certs/);
  assert.match(plan, /SHA256SUMS/);
  assert.equal(existsSync(join(root, out)), false);
});

test('release validates the certificate and isolates signing values from other subprocesses', (t) => {
  const { build, calls, env } = fixture(t, { signing: true });
  assert.equal(build({ release: true }).length, 2);
  assert.match(calls.at(-1).args.at(-1), /\/\.well-known\/assetlinks\.json$/);
  for (const call of calls) {
    const signed = call.args.includes(':app:assembleRelease');
    assert.equal(call.env.KORDOX_ANDROID_KEYSTORE_FILE, signed ? env.KORDOX_ANDROID_KEYSTORE_FILE : undefined);
  }
});

test('release falls back to debug when signing material is missing', (t) => {
  const { build, calls, steps } = fixture(t);
  assert.equal(build({ release: true }).length, 1);
  assert.match(steps[0], /debug only/);
  assert.ok(!calls.some(({ args }) => args.includes(':app:assembleRelease')));
});

test('fails immediately on every failing external command', (t) => {
  const good = fixture(t, { signing: true });
  good.build({ release: true });
  for (let failAt = 1; failAt <= good.calls.length; failAt++) {
    const { build, calls, root } = fixture(t, { failAt, signing: true });
    assert.throws(() => build({ release: true }), /injected command failure|release build failed/);
    assert.equal(calls.length, failAt);
    assert.equal(existsSync(join(root, out)), false);
  }
});

test('parses every required aapt2 badging field and refuses incomplete output', () => {
  assert.deepEqual(parseBadging(badging), { appId, version, versionCode: 60107, minSdk: 29, targetSdk: 36 });
  assert.throws(() => parseBadging(badging.replace("targetSdkVersion:'36'", '')), /missing/);
});

for (const [field, replacement] of [
  [appId, 'com.other.app'], [version, '0.0.1'], ['60107', '60108'], ["'29'", "'28'"],
  ["targetSdkVersion:'36'", "targetSdkVersion:'35'"],
]) {
  test('rejects incorrect badging field ' + field, (t) => {
    const { build } = fixture(t, { badging: badging.replace(field, replacement) });
    assert.throws(build, /APK metadata differs/);
  });
}

for (const [opts, expected] of [
  [{ untracked: 'companion-shell/unexpected.txt' }, /sync left untracked/],
  [{ graph: 'releaseRuntimeClasspath\n+--- com.google.android.gms:play-services-base:1' }, /Forbidden Android runtime dependency/],
  [{ graph: 'releaseRuntimeClasspath\n+--- sample:unavailable:1 FAILED' }, /dependency resolution failed/],
  [{ permissions: allowed + "\nuses-permission-sdk-23: name='android.permission.RECORD_AUDIO'" }, /APK permission set/],
  [{ permissions: allowed.replace(/^.*android\.permission\.CAMERA.*\n/m, '') }, /APK permission set/],
  [{ xml: xml.replace('="false"', '="true"') }, /disallow cleartext traffic/],
  [{ resources: resources + '\n      (v36) (file) res/xml-v36/network_security_config.xml' }, /only the default resource/],
  [{ extraAsset: 'assets/public/entry.js.map' }, /assets contain a \.map/],
  [{ buildHash: '0'.repeat(64) }, /asset build fingerprint differs/],
  [{ index: 'modified' }, /asset differs from the companion build/],
  [{ signing: true, assetLinks: [] }, /not registered in assetlinks/],
]) {
  test('APK gate rejects ' + expected.source, (t) => {
    const { build, root } = fixture(t, opts);
    assert.throws(() => build({ release: !!opts.signing }), expected);
    assert.equal(existsSync(join(root, out)), false);
  });
}

test('dependency freeze ignores key order but rejects additions, changes, removals, and moving sections', (t) => {
  const root = workspace(t, 'dependency-baseline-');
  const base = { dependencies: { one: '1', two: '2' }, devDependencies: { lint: '3' } };
  const matches = (pkg) => {
    write(root, 'companion/package.json', pkg);
    checkDependencies({ root, execute: (command, args) => {
      assert.equal(command, 'git');
      assert.deepEqual(args, ['show', BASELINE + ':companion/package.json']);
      return JSON.stringify(base);
    } });
  };
  matches({ ...base, version, dependencies: { two: '2', one: '1' } });
  for (const [pkg, field] of [
    [{ ...base, dependencies: { ...base.dependencies, extra: '4' } }, /dependencies\.extra/],
    [{ ...base, devDependencies: { lint: '4' } }, /devDependencies\.lint/],
    [{ ...base, dependencies: { two: '2' } }, /dependencies\.one/],
    [{ ...base, dependencies: { ...base.dependencies, lint: '3' }, devDependencies: {} }, /dependencies\.lint, devDependencies\.lint/],
  ]) assert.throws(() => matches(pkg), field);
});
