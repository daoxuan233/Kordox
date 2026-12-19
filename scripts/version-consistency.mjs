#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { load } from 'js-yaml'; // Already locked by the ESLint toolchain.

const root = fileURLToPath(new URL('..', import.meta.url));
const version = '0.2.1-public';
export { version };
const wixVersion = `${version.split('-')[0]}.0`;
const tag = `v${version}`;
const requiredCrates = [
  'arr-cnp',
  'arr-kernel',
  'arr-drivers',
  'arr-kernel-api',
  'arrangement-studio',
  'asnode',
  'fake-cli',
];
const read = (path) => readFileSync(resolve(root, path), 'utf8');
const readJson = (path) => JSON.parse(read(path));

export function checkCompanionFiles(read) {
  for (const dir of ['companion', 'companion-shell']) {
    const manifest = `${dir}/package.json`;
    const lockfile = `${dir}/package-lock.json`;
    assert.equal(JSON.parse(read(manifest)).version, version, `${manifest} version`);
    const lock = JSON.parse(read(lockfile));
    assert.equal(lock.version, version, `${lockfile} version`);
    assert.equal(lock.packages?.['']?.version, version, `${lockfile} root package version`);
  }
  const gradlePath = 'companion-shell/android/app/build.gradle';
  const gradle = read(gradlePath).replace(/\/\*[\s\S]*?\*\/|^\s*\/\/[^\r\n]*/gm, '');
  assert.match(gradle, /^[ \t]*def\s+shellVersion\s*=\s*new\s+JsonSlurper\(\)\.parse\(rootProject\.file\((['"])\.\.\/package\.json\1\)\)\.version\s+as\s+String[ \t]*$/m,
    `${gradlePath}: shellVersion must be read from companion-shell/package.json`);
  const declarations = [...gradle.matchAll(/^\s*versionName\b[^\r\n]*/gm)].map(([line]) => line.trim());
  assert.equal(declarations.length, 1, `${gradlePath}: expected exactly one versionName declaration`);
  assert.match(declarations[0], /^versionName\s+(?:=\s*)?shellVersion$/, `${gradlePath}: versionName must use shellVersion`);
  const livePath = 'companion/src/app/live.ts';
  const clientVersions = [...read(livePath).matchAll(/^export const CLIENT_VERSION = '([^'\r\n]*)';/gm)];
  assert.equal(clientVersions.length, 1, `${livePath}: expected exactly one CLIENT_VERSION declaration`);
  assert.equal(clientVersions[0][1], version, `${livePath} CLIENT_VERSION`);
}

function checkCargo() {
  // Full metadata (not --no-deps) makes Cargo verify the lockfile without updating it.
  const data = JSON.parse(
    execFileSync('cargo', ['metadata', '--locked', '--format-version', '1'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    }),
  );
  const ids = new Set(data.workspace_members);
  const members = data.packages.filter(({ id }) => ids.has(id));
  const names = new Set(members.map(({ name }) => name));
  for (const crate of requiredCrates) assert(names.has(crate), `Missing workspace crate: ${crate}`);
  for (const pkg of members) {
    const manifest = relative(root, pkg.manifest_path);
    assert.equal(pkg.version, version, `${manifest}: resolved workspace package version`);
    // Cargo resolves inheritance but does not expose the declaration in metadata.
    const section = read(manifest)
      .split(/(?=^[ \t]*\[[^\r\n]+\])/m)
      .find((text) => /^[ \t]*\[package\]/.test(text));
    assert.match(
      section ?? '',
      /^[ \t]*version\.workspace[ \t]*=[ \t]*true[ \t]*(?:#.*)?$/m,
      `${manifest}: use version.workspace = true from [workspace.package]`,
    );
  }
}

function checkFiles() {
  checkCompanionFiles(read);
  const npm = readJson('package.json');
  const lock = readJson('package-lock.json');
  const tauri = readJson('src-tauri/tauri.conf.json');
  assert.equal(npm.version, version, 'package.json version');
  assert.doesNotMatch(
    npm.description,
    /\bv1\.2\b/i,
    'package.json description exposes an internal version',
  );
  assert.equal(lock.version, version, 'package-lock.json version');
  assert.equal(lock.packages?.['']?.version, version, 'package-lock.json root package version');
  assert.equal(tauri.version, version, 'tauri.conf.json app version');
  assert.equal(tauri.bundle?.windows?.wix?.version, wixVersion, 'tauri.conf.json WiX MSI version');

  const badgeTag = tag.replaceAll('-', '--');
  const releaseLink = `/releases/tag/${tag}`;
  for (const path of ['README.md', 'README.zh-CN.md']) {
    const readme = read(path);
    const badges = [
      ...readme.matchAll(/<img\b[^>]*\bsrc="https:\/\/img\.shields\.io\/badge\/Version-[^>]+>/g),
    ];
    assert.equal(badges.length, 1, `${path}: expected one version badge`);
    assert(badges[0][0].includes(`/badge/Version-${badgeTag}-`), `${path}: version badge URL`);
    assert(badges[0][0].includes(`alt="Version ${tag}"`), `${path}: version badge alt text`);
    assert(readme.includes(`\`${tag}\``), `${path}: public preview version text`);
    const links = readme.match(/\/releases\/(?:tag\/[^\s")]+|latest)/g) ?? [];
    assert(
      links.length && links.every((link) => link === releaseLink),
      `${path}: preview download links`,
    );
  }
}

function checkRelease() {
  const release = load(read('.github/workflows/release.yml'));
  const job = release.jobs?.release;
  assert.deepEqual(release.on?.push?.tags, [tag], 'release.yml push tag');
  assert.equal(job?.if, `github.ref == 'refs/tags/${tag}'`, 'release.yml release job tag');
  const publish = job.steps.find((step) => step.uses?.startsWith('softprops/action-gh-release@'));
  assert.equal(
    publish?.with?.prerelease,
    "${{ contains(github.ref_name, '-') }}",
    'release.yml must derive prerelease from the tag',
  );
}

if (import.meta.main) try {
  const { values } = parseArgs({
    options: { check: { type: 'boolean' }, help: { type: 'boolean' } },
  });
  if (values.help) {
    console.log('Usage: node scripts/version-consistency.mjs [--check]');
  } else {
    checkFiles();
    checkRelease();
    checkCargo();
    console.log(`Version consistency OK (${tag}; WiX ${wixVersion}).`);
  }
} catch (error) {
  console.error(`version-consistency: ${error.message}`);
  process.exitCode = 1;
}
