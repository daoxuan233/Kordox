import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./secret-scan.mjs', import.meta.url));
const android = 'companion-shell/android';
const source = android + '/app/src/main';

function fixture(t, files, tracked = []) {
  const root = mkdtempSync(join(tmpdir(), 'secret-scan-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root });
  git('init', '-q');
  for (const [name, body] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  }
  if (tracked.length) git('add', '-f', '--', ...tracked);
  const result = spawnSync(process.execPath, [script, '--root', root], { encoding: 'utf8' });
  assert.ifError(result.error);
  return result;
}

test('detects Android credential and dependency patterns without printing values', (t) => {
  const sample = randomBytes(9).toString('hex');
  const firebase = 'AI' + 'za' + randomBytes(18).toString('hex');
  const inputs = {
    [android + '/app/build.gradle']: [
      'signingConfigs { release {',
      " storePassword '" + sample + "'",
      ' KEYpassword =\n "' + sample + '"',
      " password('" + sample + "')",
      '} }',
      "implementation 'com.google.android.gms:play-services-base:1'",
    ],
    [android + '/build.gradle.kts']: [
      'keyPassword = "' + sample + '"',
      'implementation("com.google.firebase:firebase-messaging:1")',
      'id("com.google.gms.google-services")',
    ],
    [android + '/gradle.properties']: ['android.injected.signing.store.password=' + sample],
    [source + '/AndroidManifest.xml']: [
      '<meta-data android:value="' + sample + '"\n android:name="sample.API_KEY"/>',
      '<application android:secret="' + sample + '"/>',
    ],
    [source + '/res/values/strings.xml']: ['<string name="db_password_label">\n' + sample + '\n</string>'],
    ['companion-shell/capacitor.config.ts']: ['const cfg = { apiKey:\n "' + sample + '" };'],
    ['companion-shell/extra.tsx']: ['const Token: string | undefined = "' + sample + '"'],
    ['companion-shell/extra.js']: ['obj["password"] = "' + sample + '"'],
    ['companion-shell/extra.mjs']: ['export const cfg = { "secret": ' + JSON.stringify(sample) + ' };'],
    ['scripts/sample.mjs']: ['const password = ' + JSON.stringify(sample) + ';'],
    ['sample.txt']: [firebase],
  };
  const { status, stderr } = fixture(t, Object.fromEntries(Object.entries(inputs).map(([name, lines]) => [name, lines.join('\n')])));
  assert.equal(status, 1, stderr);
  for (const name of Object.keys(inputs)) assert.ok(stderr.includes(JSON.stringify(name)), name);
  assert.equal(stderr.match(/forbidden Android dependency/g)?.length, 3);
  for (const line of [2, 3, 5]) assert.ok(stderr.includes('build.gradle":' + line + ': credential assignment'), stderr);
  for (const literal of [sample, firebase]) assert.ok(!stderr.includes(literal));
});

test('accepts comments, empty placeholders, and references to external configuration', (t) => {
  const { status, stderr } = fixture(t, {
    [android + '/app/build.gradle']: [
      '// storePassword "comment only"',
      '/* implementation "com.google.firebase:example" */',
      '/* STORE_PASSWORD = "comment only" */',
      'password "outside signingConfigs"',
      'signingConfigs { release {',
      ' storePassword = providers.environmentVariable("STORE_PASSWORD").orNull',
      ' keyPassword = System.getenv("KEY_PASSWORD")',
      ' password = ""',
      '} }',
    ].join('\n'),
    [android + '/gradle.properties']: '# keyPassword=comment\nkeyPassword=""\n',
    [source + '/AndroidManifest.xml']: '<meta-data android:name="API_KEY" android:value="@string/configured"/><!-- <tag password="comment"/> -->',
    [source + '/res/values/strings.xml']: '<string name="project_password" /><string name="db_password"></string>',
    ['companion-shell/capacitor.config.ts']: [
      '// const token = "comment only";',
      'const options = { apiKey: process.env.EXTERNAL, secret: "" };',
    ].join('\n'),
  });
  assert.equal(status, 0, stderr);
});

test('rejects tracked Android credentials and binaries even when ignored and empty', (t) => {
  const banned = ['sub/google-services.json', 'sub/keystore.properties', 'example.JKS', 'example.keystore',
    android + '/local.properties', 'nested/gradle-wrapper.jar', 'app.apk', 'app.aab'];
  const files = { '.gitignore': banned.join('\n'), ...Object.fromEntries(banned.map((name) => [name, ''])) };
  const ignored = fixture(t, files);
  assert.equal(ignored.status, 0, ignored.stderr);
  const tracked = fixture(t, files, banned);
  assert.equal(tracked.status, 1, tracked.stderr);
  for (const name of banned) assert.ok(tracked.stderr.includes(JSON.stringify(name) + ':1: forbidden tracked Android file'));
});
