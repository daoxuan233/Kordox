#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { forbiddenAndroidDependency } from './secret-scan.mjs';

export const BASELINE = '1364a99138e10b3ea90025568d3e460dd8d44c10';
const rootDir = fileURLToPath(new URL('..', import.meta.url));
const android = 'companion-shell/android';
const dist = 'target/companion-dist';
const output = 'target/companion-apk';
const companionPackage = 'companion/package.json';
const networkConfig = 'res/xml/network_security_config.xml';
const signerEnv = ['KORDOX_ANDROID_KEYSTORE_FILE', 'KORDOX_ANDROID_KEYSTORE_PASSWORD',
  'KORDOX_ANDROID_KEY_ALIAS', 'KORDOX_ANDROID_KEY_PASSWORD'];
const windows = process.platform === 'win32';
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function executeFile(command, args, { cwd, env, capture }) {
  const batch = windows && ['npm', 'gradle', 'apksigner'].includes(basename(command, '.bat'));
  const exe = batch ? process.env.ComSpec ?? 'cmd.exe' : command;
  if (batch) {
    const argv = [command.endsWith('.bat') ? command : command + '.cmd', ...args];
    if (basename(command) === 'gradle') argv[0] = 'gradle.bat';
    assert(argv.every((value) => !/["%!\r\n]/.test(value)), 'Unsupported character in a Windows batch argument');
    // cmd requires an outer quote pair around the command after /s /c.
    args = ['/d', '/v:off', '/s', '/c', '"' + argv.map((value) => '"' + value + '"').join(' ') + '"'];
  }
  return execFileSync(exe, args, {
    cwd, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    stdio: capture ? 'pipe' : 'inherit', windowsVerbatimArguments: batch, windowsHide: true,
  });
}

export function checkDependencies({ root = rootDir, execute = executeFile } = {}) {
  const base = JSON.parse(execute('git', ['show', BASELINE + ':' + companionPackage], { cwd: root, capture: true }));
  const current = JSON.parse(readFileSync(join(root, companionPackage), 'utf8'));
  const differences = [];
  for (const field of ['dependencies', 'devDependencies']) {
    const before = base[field] ?? {};
    const after = current[field] ?? {};
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)].sort())) {
      if (!Object.hasOwn(before, key) || !Object.hasOwn(after, key) || before[key] !== after[key]) {
        differences.push(field + '.' + key);
      }
    }
  }
  assert.equal(differences.length, 0, 'Companion dependency specifiers differ from ' + BASELINE + ': ' + differences.join(', '));
}

export function parseBadging(text) {
  const pkg = text.match(/^package:[^\r\n]*/m)?.[0] ?? '';
  const fields = Object.fromEntries([...pkg.matchAll(/\b(name|versionName|versionCode)='([^']*)'/g)]
    .map(([, name, value]) => [name, value]));
  const sdk = (key) => new RegExp('^' + key + ":'(\\d+)'\\s*$", 'm').exec(text)?.[1];
  const minSdk = sdk('sdkVersion');
  const targetSdk = sdk('targetSdkVersion');
  assert(fields.name && fields.versionName && /^\d+$/.test(fields.versionCode) && minSdk && targetSdk,
    'Invalid aapt2 badging: missing package, version, or SDK fields');
  return { appId: fields.name, version: fields.versionName, versionCode: Number(fields.versionCode),
    minSdk: Number(minSdk), targetSdk: Number(targetSdk) };
}

export function checkPermissions(text, appId) {
  const declared = appId + '.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION';
  const expected = [
    'INTERNET', 'ACCESS_NETWORK_STATE', 'CAMERA', 'POST_NOTIFICATIONS', 'WAKE_LOCK',
  ].map((name) => 'android.permission.' + name).concat(declared).sort();
  const used = new Set();
  const definitions = new Set();
  for (const [, type, payload] of text.matchAll(/^\s*(uses-permission[\w-]*|permission):[ \t]*([^\r\n]+)/gm)) {
    const name = /^(?:name=)?(?:'([^']+)'|"([^"]+)"|([\w.]+))(?=\s|$)/.exec(payload);
    assert(name, 'Could not read a permission from aapt2 output');
    (type === 'permission' ? definitions : used).add(name[1] ?? name[2] ?? name[3]);
  }
  assert.deepEqual([...used].sort(), expected, 'APK permission set differs from S01-D6');
  assert.deepEqual([...definitions].sort(), [declared], 'APK custom permission definitions differ from S01-D6');
}

function checkNetworkConfig(manifest, resourceTable, xml) {
  const table = resourceTable.split(/\r?\n/);
  const at = table.findIndex((line) => /^[ \t]*resource 0x[\da-f]+ +(?:[\w.]+:)?xml\/network_security_config(?:\s|$)/i.test(line));
  assert(at >= 0, 'APK is missing xml/network_security_config');
  const resourceId = table[at].trim().split(/\s+/, 3)[1];
  const values = [];
  for (const line of table.slice(at + 1)) {
    if (!line.trim()) continue;
    if (!line.trimStart().startsWith('(')) break;
    values.push(line.trim());
  }
  assert(values.length === 1 && /^\(\)\s+\(file\)\s+res\/xml\/network_security_config\.xml(?:\s|$)/.test(values[0]),
    'Network security configuration must have only the default resource');
  const resourceRef = /^\s*A: (?:[^\s]+:)?networkSecurityConfig(?:\(0x[\da-f]+\))?=@(\S+)/im.exec(manifest)?.[1];
  assert(resourceRef === resourceId || /^(?:[\w.]+:)?xml\/network_security_config$/.test(resourceRef ?? ''),
    'APK manifest must reference xml/network_security_config');
  assert.match(manifest, /^\s*A: (?:[^\s]+:)?usesCleartextTraffic(?:\(0x[\da-f]+\))?=(?:false|\(type 0x12\)0x0+)(?:\s|$)/im,
    'APK manifest must disallow cleartext traffic');
  assert.deepEqual([...xml.matchAll(/^\s*E: ([\w-]+)/gm)].map(([, tag]) => tag),
    ['network-security-config', 'base-config', 'trust-anchors', 'certificates'], 'Unexpected network security configuration elements');
  const attrs = [...xml.matchAll(/^\s*A: ([\w]+)(?:\(0x[\da-f]+\))?=([^\r\n]+)/gim)]
    .map(([, key, value]) => [key, value.trim().replace(/ \(Raw:.*\)$/, '')]);
  assert.equal(attrs.length, 2, 'Unexpected network security configuration attributes');
  assert.match(new Map(attrs).get('cleartextTrafficPermitted') ?? '', /^(?:"false"|false|\(type 0x12\)0x0+)$/,
    'Network security configuration must disallow cleartext traffic');
  assert.equal(new Map(attrs).get('src'), '"system"', 'Network security configuration must use only system trust anchors');
}

function checkAssets(root, unpacked, paths) {
  const packaged = JSON.parse(readFileSync(join(unpacked, 'build-info.json'), 'utf8'));
  const original = JSON.parse(readFileSync(join(root, dist, 'build-info.json'), 'utf8'));
  assert(/^[\da-f]{64}$/.test(original.buildHash) && packaged.buildHash === original.buildHash,
    'APK asset build fingerprint differs from the companion build');
  const built = original.files.map(({ path }) => path);
  assert(built.includes('index.html'), 'Missing index.html in companion build fingerprint');
  const extras = new Set(['build-info.json', 'cordova.js', 'cordova_plugins.js']);
  assert.deepEqual(paths.filter((path) => !extras.has(path) && !path.startsWith('.vite/')).sort(),
    [...built].sort(), 'APK assets differ from the companion build');
  const listing = original.files.map(({ path, sha256: hash }) => {
    const digest = sha256(readFileSync(join(unpacked, path)));
    assert.equal(digest, hash, 'APK asset differs from the companion build: ' + path);
    return path + '\t' + digest + '\n';
  }).join('');
  assert.equal(sha256(listing), original.buildHash, 'APK asset build fingerprint is inconsistent');
}

function apkMetadata(root, env) {
  const appId = env.KORDOX_ANDROID_APP_ID?.trim();
  const rpId = env.VITE_COMPANION_RP_ID?.trim();
  assert(/^[A-Za-z][\w]*(?:\.[A-Za-z][\w]*)+$/.test(appId ?? ''), 'Set KORDOX_ANDROID_APP_ID to a valid application id');
  assert(/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(rpId ?? ''),
    'Set VITE_COMPANION_RP_ID to a bare lowercase domain name');
  const { version } = JSON.parse(readFileSync(join(root, 'companion-shell/package.json'), 'utf8'));
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.+-]+)?$/.exec(version);
  assert(match, 'Invalid companion-shell package version');
  const [major, minor, patch] = match.slice(1).map(Number);
  const build = env.KORDOX_ANDROID_BUILD_NUMBER?.trim() || '0';
  assert(major <= 2099 && minor <= 99 && patch <= 99 && /^\d{1,2}$/.test(build), 'Version does not fit Android versionCode');
  return { rpId, badging: { appId, version, versionCode: major * 1000000 + minor * 10000 + patch * 100 + Number(build),
    minSdk: 29, targetSdk: 36 } };
}

function checkAssetLinks(certificates, statements, appId) {
  const digests = [...certificates.matchAll(/^Signer #\d+ certificate SHA-256 digest: ([\da-f]{64})\s*$/gim)];
  assert.equal(digests.length, 1, 'Expected one release signing certificate');
  const fingerprint = digests[0][1].toUpperCase().match(/.{2}/g).join(':');
  assert(Array.isArray(statements) && statements.some((statement) => {
    const { relation, target } = statement ?? {};
    return Array.isArray(relation) && relation.includes('delegate_permission/common.get_login_creds') &&
      target?.namespace === 'android_app' && target.package_name === appId &&
      Array.isArray(target.sha256_cert_fingerprints) && target.sha256_cert_fingerprints.includes(fingerprint);
  }), 'Release certificate is not registered in assetlinks.json');
}

export function buildApks({ root = rootDir, env = process.env, plan = false, release = false,
  execute = executeFile, log = console.log } = {}) {
  const sdk = env.ANDROID_HOME || env.ANDROID_SDK_ROOT;
  if (!plan) assert(sdk, 'Set ANDROID_HOME or ANDROID_SDK_ROOT');
  const tools = plan ? '$ANDROID_HOME/build-tools/36.0.0/' : join(sdk, 'build-tools', '36.0.0') + '/';
  const aapt = tools + (windows && !plan ? 'aapt2.exe' : 'aapt2');
  const apksigner = tools + (windows && !plan ? 'apksigner.bat' : 'apksigner');
  const metadata = plan ? null : apkMetadata(root, env);
  const signing = Object.fromEntries(signerEnv.map((key) => [key, env[key]]));
  if (release && !plan && !signerEnv.every((key) => signing[key]?.trim())) {
    log('Release signing is incomplete; building debug only.');
    release = false;
  }
  if (release && !plan) {
    signing.KORDOX_ANDROID_KEYSTORE_FILE = resolve(root, signing.KORDOX_ANDROID_KEYSTORE_FILE);
    assert(existsSync(signing.KORDOX_ANDROID_KEYSTORE_FILE), 'Android release keystore file is missing');
  }
  const cleanEnv = { ...env };
  for (const key of [...signerEnv, 'KORDOX_ANDROID_KEYSTORE_B64']) delete cleanEnv[key];
  cleanEnv.KORDOX_COMPANION_BASE = '/';
  if (!plan) cleanEnv.VITE_COMPANION_RP_ID = metadata.rpId;
  const variants = release ? ['debug', 'release'] : ['debug'];
  const apk = (variant) => android + '/app/build/outputs/apk/' + variant + '/app-' + variant + '.apk';
  const run = (command, args, opts = {}) => {
    if (plan) {
      log('  ' + (opts.display ?? [command, ...args].join(' ')));
      return '';
    }
    const { signed = false, capture = false, cwd = root } = opts;
    try {
      return execute(command, args, { cwd, capture: capture || signed, env: signed ? { ...cleanEnv, ...signing } : cleanEnv });
    } catch (error) {
      if (signed) throw new Error('Gradle release build failed (signing output suppressed)');
      throw error;
    }
  };
  const step = (number, label) => log(number + '. ' + label);
  const node = plan ? 'node' : process.execPath;
  const gradle = (args, opts) => run('gradle', ['-p', android, ...args], opts);

  step(1, 'Build Companion web assets (KORDOX_COMPANION_BASE=/, VITE_COMPANION_RP_ID=<rpId>)');
  run('npm', ['ci', '--prefix', 'companion']);
  run('npm', ['--prefix', 'companion', 'run', 'build']);
  step(2, 'Check bundle budget and module isolation');
  run(node, ['scripts/companion-bundle-budget.mjs']);
  step(3, 'Install and synchronize the Capacitor Android shell; reject drift');
  run('npm', ['ci', '--prefix', 'companion-shell']);
  run('npm', ['exec', '--offline', '--yes=false', '--', 'cap', 'sync', 'android'], {
    cwd: join(root, 'companion-shell'), display: '(cd companion-shell && npm exec --offline --yes=false -- cap sync android)',
  });
  run('git', ['diff', '--exit-code', 'HEAD', '--', 'companion-shell']);
  const untracked = run('git', ['ls-files', '--others', '--exclude-standard', '--', 'companion-shell'], { capture: true });
  assert(!untracked.trim(), 'Capacitor sync left untracked files in companion-shell');
  step(4, 'Check Android runtime dependencies and assemble APKs');
  const graph = gradle([':app:dependencies', '--configuration', 'releaseRuntimeClasspath'], { capture: true });
  if (!plan) {
    assert.match(graph, /^releaseRuntimeClasspath\b/m, 'Missing releaseRuntimeClasspath report');
    assert.doesNotMatch(graph, /\bFAILED\b/, 'Android runtime dependency resolution failed');
    assert.doesNotMatch(graph, forbiddenAndroidDependency, 'Forbidden Android runtime dependency');
  }
  gradle([':app:assembleDebug']);
  if (release) gradle(['--no-daemon', ':app:assembleRelease'], { signed: true });
  step(5, 'Verify APK metadata, permissions, network configuration and assets');
  for (const variant of variants) {
    const path = apk(variant);
    const dump = (type, ...args) => run(aapt, ['dump', type, path, ...args], { capture: true });
    const badging = dump('badging');
    if (!plan) assert.deepEqual(parseBadging(badging), metadata.badging, 'APK metadata differs from the expected build');
    const permissions = dump('permissions');
    if (!plan) checkPermissions(permissions, metadata.badging.appId);
    const manifest = dump('xmltree', '--file', 'AndroidManifest.xml');
    const resources = dump('resources');
    const xml = dump('xmltree', '--file', networkConfig);
    if (!plan) checkNetworkConfig(manifest, resources, xml);
    const listing = run('jar', ['--list', '--file', path], { capture: true });
    const prefix = 'assets/public/';
    const entries = listing.split(/\r?\n/).filter((name) => name.startsWith('assets/') && !name.endsWith('/'));
    assert(!entries.some((name) => /\.map$/i.test(name)), 'APK assets contain a .map file');
    const paths = entries.filter((name) => name.startsWith(prefix)).map((name) => name.slice(prefix.length));
    if (!plan) assert(paths.includes('index.html') && paths.includes('build-info.json'), 'APK is missing Companion web assets');
    assert(new Set(paths).size === paths.length && paths.every((name) =>
      name.split('/').every((part) => /^[\w.-]+$/.test(part) && part !== '.' && part !== '..')),
    'Invalid or duplicate APK asset path');
    const temp = plan ? '<temporary-directory>' : mkdtempSync(join(tmpdir(), 'companion-apk-'));
    try {
      run('jar', ['--extract', '--file', resolve(root, path), ...paths.map((name) => prefix + name)], {
        cwd: temp, display: '(cd <temporary-directory> && jar --extract --file <repo>/' + path + ' <assets/public entries>)',
      });
      if (!plan) checkAssets(root, join(temp, prefix), paths);
    } finally {
      if (!plan) rmSync(temp, { recursive: true, force: true });
    }
  }
  step(6, release ? 'Verify release signing certificate against assetlinks.json' : 'Skip release signing verification for debug');
  if (release) {
    const cert = run(apksigner, ['verify', '--print-certs', apk('release')], { capture: true });
    const assetLinks = run('curl', ['--fail', '--silent', '--show-error', '--max-time', '30',
      'https://' + (metadata?.rpId ?? '<rpId>') + '/.well-known/assetlinks.json'], { capture: true });
    if (!plan) checkAssetLinks(cert, JSON.parse(assetLinks), metadata.badging.appId);
  }
  step(7, 'Write ' + output + '/kordox-companion-<version>-' + variants.join('|') + '.apk and SHA256SUMS');
  if (plan) return [];
  const artifacts = variants.map((variant) => ({
    src: join(root, apk(variant)), name: 'kordox-companion-' + metadata.badging.version + '-' + variant + '.apk',
  }));
  const sums = artifacts.map(({ src, name }) => sha256(readFileSync(src)) + '  ' + name).join('\n') + '\n';
  mkdirSync(join(root, output), { recursive: true });
  for (const { src, name } of artifacts) copyFileSync(src, join(root, output, name));
  writeFileSync(join(root, output, 'SHA256SUMS'), sums);
  return artifacts.map(({ name }) => name);
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2).join(' ');
    if (args === '--check-deps') {
      checkDependencies();
      console.log('Companion dependencies unchanged from ' + BASELINE + ' (dependencies and devDependencies).');
    } else if (/^(?:build|--plan)(?: --release)?$/.test(args)) {
      buildApks({ plan: args.startsWith('--plan'), release: args.endsWith(' --release') });
    } else if (args === '--help') {
      console.log('Usage: node scripts/companion-apk.mjs {build [--release]|--plan [--release]|--check-deps}');
    } else {
      throw new Error('Use build [--release], --plan [--release], or --check-deps.');
    }
  } catch (error) {
    console.error('Companion APK: ' + error.message);
    process.exitCode = 1;
  }
}
