import assert from 'node:assert/strict';
import test from 'node:test';
import { checkCompanionFiles, version } from './version-consistency.mjs';

const gradle = 'companion-shell/android/app/build.gradle';
const source = "def shellVersion = new JsonSlurper().parse(rootProject.file('../package.json')).version as String\nversionName shellVersion\n";
const otherVersion = `${Number(version.split('.')[0]) + 1}${version.slice(version.indexOf('.'))}`;
const lock = (top, root = top) => JSON.stringify({ version: top, packages: { '': { version: root } } });

function fixture(changes = {}) {
  const files = {
    'companion/package.json': JSON.stringify({ version }),
    'companion/package-lock.json': lock(version),
    'companion-shell/package.json': JSON.stringify({ version }),
    'companion-shell/package-lock.json': lock(version),
    [gradle]: source,
    'companion/src/app/live.ts': `export const CLIENT_VERSION = '${version}';\n`,
    ...changes,
  };
  return () => checkCompanionFiles((path) => files[path]);
}

test('both npm packages and Gradle derive the expected version', fixture());

for (const dir of ['companion', 'companion-shell']) {
  test(`${dir} rejects drift at all npm version locations`, () => {
    assert.throws(fixture({ [`${dir}/package.json`]: JSON.stringify({ version: otherVersion }) }), /package\.json version/);
    assert.throws(fixture({ [`${dir}/package-lock.json`]: lock(otherVersion, version) }), /package-lock\.json version/);
    assert.throws(fixture({ [`${dir}/package-lock.json`]: lock(version, otherVersion) }), /root package version/);
  });
}

test('Gradle cannot pin even the correct version or read another manifest', () => {
  assert.throws(fixture({ [gradle]: source.replace('versionName shellVersion', `versionName "${version}"`) }), /versionName/);
  assert.throws(fixture({ [gradle]: source.replace('../package.json', '../../package.json') }), /shellVersion/);
  assert.throws(fixture({ [gradle]: source + `versionName = "${version}"\n` }), /exactly one/);
});

test('companion live.ts CLIENT_VERSION rejects drift', () => {
  assert.throws(
    fixture({ 'companion/src/app/live.ts': `export const CLIENT_VERSION = '${otherVersion}';\n` }),
    /companion\/src\/app\/live\.ts CLIENT_VERSION/,
  );
});
