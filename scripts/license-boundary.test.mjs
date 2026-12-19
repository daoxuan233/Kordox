import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { manifestRules, sourceReferences } from './license-boundary.mjs';

const script = fileURLToPath(new URL('./license-boundary.mjs', import.meta.url));
const packageOf = (name, license = 'license = "Apache-2.0"') =>
  `[package]\nname = "${name}"\nversion = "0.1.0"\n${license}\n`;
const workspace = '\n[workspace]\nresolver = "3"\n';
const rootManifest = `[workspace]\nresolver = "3"\nmembers = ["crates/demo-api"]\n`;
const relayManifest = packageOf('kordox-relay', 'license = "FSL-1.1-ALv2"') + workspace;
const member = 'crates/demo-api/Cargo.toml';
const relayPath = 'relay/Cargo.toml';
const shellPath = 'companion-shell/package.json';
const from = (...parts) => parts.join('/');

function fixture(t, changes = {}) {
  const root = mkdtempSync(join(tmpdir(), 'license-boundary-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = {
    'Cargo.toml': rootManifest,
    [member]: packageOf('demo-api'),
    'crates/demo-api/src/lib.rs': '',
    [relayPath]: relayManifest,
    'relay/src/main.rs': 'fn main() {}\n',
    'relay/Cargo.lock': 'version = 4\n',
    'relay/LICENSE.md': 'FSL-1.1-ALv2\n',
    [shellPath]: JSON.stringify({ license: 'Apache-2.0' }),
    ...changes,
  };
  for (const [path, text] of Object.entries(files)) {
    if (text === null) continue;
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  return (args = ['--json'], env = process.env) => {
    const result = spawnSync(process.execPath, [script, '--root', root, ...args], { env, encoding: 'utf8' });
    assert.ifError(result.error);
    return result;
  };
}

function violation(t, rule, path, changes) {
  const { stdout, stderr, status } = fixture(t, changes)();
  assert.equal(status, 1, stderr || stdout);
  const { issues, rules } = JSON.parse(stdout);
  assert.equal(rules[rule], false);
  assert.ok(issues.some((item) => item.rule === rule && item.path === path), stdout);
  assert.equal(stderr, '');
}

test('all checks pass on an independent relay, Apache workspace and Android shell', (t) => {
  const result = fixture(t)([]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'License boundary: LB-1 ok, LB-2 ok, LB-3 ok, LB-4 ok, LB-5 ok');
});

test('LB-1 rejects MIT and omitted licenses from Cargo metadata', async (t) => {
  await t.test('MIT', (t) => violation(t, 'LB-1', member, { [member]: packageOf('demo-api', 'license = "MIT"') }));
  await t.test('null', (t) => violation(t, 'LB-1', member, { [member]: packageOf('demo-api', '') }));
});

test('LB-1 checks all independent workspaces while allowing root inheritance', async (t) => {
  const arr = 'crates/arr-ccp';
  const mcp = 'crates/kordox-ctx-mcp';
  const files = {
    'Cargo.toml': `${rootManifest}\n[workspace.package]\nlicense = "Apache-2.0"\n`,
    [member]: packageOf('demo-api', 'license.workspace = true'),
    [`${arr}/Cargo.toml`]: packageOf('arr-ccp') + workspace,
    [`${arr}/src/lib.rs`]: '',
    [`${mcp}/Cargo.toml`]: packageOf('kordox-ctx-mcp') + workspace,
    [`${mcp}/src/main.rs`]: 'fn main() {}\n',
  };
  await t.test('second workspace', (t) => {
    const result = fixture(t, { ...files, [`${mcp}/Cargo.toml`]: null, [`${mcp}/src/main.rs`]: null })();
    assert.equal(result.status, 0, result.stderr || result.stdout);
  });
  await t.test('third workspace', (t) => {
    const result = fixture(t, files)();
    assert.equal(result.status, 0, result.stderr || result.stdout);
  });
  await t.test('third workspace cannot inherit', (t) => {
    const result = fixture(t, {
      ...files, [`${mcp}/Cargo.toml`]: packageOf('kordox-ctx-mcp', 'license.workspace = true') + workspace,
    })();
    assert.equal(result.status, 2, result.stderr || result.stdout);
    assert.match(result.stderr, /crates\/kordox-ctx-mcp\/Cargo.toml.*literal license/);
  });
});

test('LB-1 rejects a package with no workspace membership', (t) => {
  const orphan = 'crates/demo-cli/Cargo.toml';
  violation(t, 'LB-1', orphan, { [orphan]: packageOf('demo-cli'), 'crates/demo-cli/src/lib.rs': '' });
});

test('LB-2 requires independent relay identity, lock and license', async (t) => {
  const cases = [
    ['workspace', relayPath, { [relayPath]: relayManifest.split('[workspace]')[0] }],
    ['lockfile', 'relay/Cargo.lock', { 'relay/Cargo.lock': null }],
    ['license file', 'relay/LICENSE.md', { 'relay/LICENSE.md': null }],
    ['license marker', 'relay/LICENSE.md', { 'relay/LICENSE.md': 'Apache-2.0' }],
    ['package name', relayPath, { [relayPath]: relayManifest.replace('kordox-relay', 'demo-web') }],
    ['package license', relayPath, { [relayPath]: relayManifest.replace('FSL-1.1-ALv2', 'Apache-2.0') }],
    ['members', 'Cargo.toml', { 'Cargo.toml': rootManifest.replace('"crates/demo-api"', '"crates/demo-api", "relay"') }],
    ['default-members', 'Cargo.toml', { 'Cargo.toml': `${rootManifest}default-members = ["./relay"]\n` }],
  ];
  for (const [name, path, changes] of cases) await t.test(name, (t) => violation(t, 'LB-2', path, changes));
});

test('LB-3 blocks cross-license dependencies in both directions and Cargo overrides', async (t) => {
  const cases = [
    ['Apache to relay', member, { [member]: `${packageOf('demo-api')}[dependencies]\nkordox-relay = { path = "${from('..', '..', 'relay')}" }\n` }],
    ['relay to Apache', relayPath, { [relayPath]: `${relayManifest}[dependencies]\ndemo-api = { path = "${from('..', 'crates', 'demo-api')}" }\n` }],
    ['patch', 'Cargo.toml', { 'Cargo.toml': `${rootManifest}[patch.crates-io]\nkordox-relay = { path = "./relay" }\n` }],
    ['patch subtable', 'Cargo.toml', { 'Cargo.toml': `${rootManifest}[patch.crates-io.kordox-relay]\npath = './relay' # test input\n` }],
    ['replace', 'Cargo.toml', { 'Cargo.toml': `${rootManifest}[replace]\n"kordox-relay:0.1.0" = { path = "./relay" }\n` }],
  ];
  for (const [name, path, changes] of cases) await t.test(name, (t) => violation(t, 'LB-3', path, changes));
});

test('LB-4 blocks source loading, not arbitrary strings', async (t) => {
  const intoRelay = from('..', 'relay', 'entry');
  const intoCrates = from('..', '..', 'crates', 'demo-api', 'src', 'lib.rs');
  const intoCompanion = from('..', '..', 'companion', 'entry.rs');
  const cases = [
    ['static import', 'companion/entry.ts', `import { demo } from '${intoRelay}.ts';`],
    ['shell import', 'companion-shell/capacitor.config.ts', `import '${intoRelay}.ts';`],
    ['side effect import', 'companion/entry.ts', `import '${intoRelay}.ts';`],
    ['re-export', 'companion/entry.ts', `export * from '${intoRelay}.ts';`],
    ['type re-export', 'companion/entry.ts', `export type { Demo } from '${intoRelay}.ts';`],
    ['require', 'src/entry.cjs', `const demo = require('${intoRelay}.js');`],
    ['dynamic import', 'scripts/entry.mjs', `await import(\`${intoRelay}.mjs\`);`],
    ['URL', 'src/entry.js', `const demo = new URL('${intoRelay}.js', import.meta.url);`],
    ['CSS import', 'src/entry.css', `@import url(${intoRelay}.css) screen;`],
    ['script source', 'src/index.html', `<script src='${intoRelay}.js'></script>`],
    ['link href', 'src/index.html', `<LINK rel="stylesheet" HREF=${intoRelay}.css>`],
    ['include string', 'relay/src/main.rs', `const DEMO: &str = include_str!("${intoCrates}"); fn main() {}`],
    ['include bytes', 'relay/src/main.rs', `const DEMO: &[u8] = include_bytes!(r#"${intoCrates}"#); fn main() {}`],
    ['include source', 'relay/src/main.rs', `include!("${intoCrates}"); fn main() {}`],
    ['path attribute', 'relay/src/main.rs', `#[path = "${intoCompanion}"] mod demo; fn main() {}`],
    ['manifest-relative concat', 'relay/src/main.rs', `const DEMO: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "${from('', '..', 'crates')}", "/demo-api/src/lib.rs",)); fn main() {}`],
  ];
  for (const [name, path, content] of cases) {
    await t.test(name, (t) => violation(t, 'LB-4', path, { [path]: content }));
  }
  await t.test('process paths, documentation vectors, comments and script exclusions', (t) => {
    const result = fixture(t, {
      'scripts/demo.mjs': `const cmd = '${from('..', 'relay', 'target', 'debug', 'kordox-relay')}';\nspawn(cmd);\n// require('${intoRelay}');`,
      'src/demo.js': `const text = "import('${intoRelay}.js')";`,
      'src/index.html': `<script>const text = '<link href="${intoRelay}.css">';</script>`,
      'scripts/license-boundary.mjs': `await import('${intoRelay}.mjs');`,
      'scripts/license-boundary.test.mjs': `await import('${intoRelay}.mjs');`,
      'relay/src/main.rs': `fn main() { let _ = include_str!("${from('..', '..', 'docs', 'vector.json')}"); }`,
    })();
    assert.equal(result.status, 0, result.stderr || result.stdout);
  });
});

test('environment and TOML failures exit 2', async (t) => {
  await t.test('cargo absent', (t) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'path'));
    const result = fixture(t)(['--json'], { ...env, PATH: join(tmpdir(), 'no-cargo-here') });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /cargo|ENOENT/);
  });
  await t.test('invalid TOML', (t) => {
    const result = fixture(t, { [member]: `${packageOf('demo-api')}[dependencies\n` })();
    assert.equal(result.status, 2);
    assert.match(result.stderr, /TOML|Cargo.toml/);
  });
});

test('LB-5 checks shell licensing, local npm specs, and Gradle project paths', async (t) => {
  const gradle = 'companion-shell/android/settings.gradle';
  const pkg = (fields) => JSON.stringify({ license: 'Apache-2.0', ...fields });
  const cases = [
    [shellPath, null],
    [shellPath, pkg({ license: 'MIT' })],
    [shellPath, pkg({ devDependencies: { demo: `file:${from('..', 'relay', 'demo')}` } })],
    [shellPath, pkg({ optionalDependencies: { demo: from('..', 'relay', 'demo') } })],
    [gradle, "include(':relay')"],
    [gradle + '.kts', `includeBuild("${from('..', '..', 'relay', 'plugin')}")`],
  ];
  for (const [path, content] of cases) {
    await t.test(`${path}: ${content}`, (t) => violation(t, 'LB-5', path, { [path]: content }));
  }
  const result = fixture(t, {
    [shellPath]: pkg({ dependencies: { '@capacitor/core': '8.7.1', demo: 'file:../relay-example/demo' } }),
    [gradle]: "// include(':relay')\ninclude(':capacitor-android')\n",
  })();
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('pure readers keep quoted keys and avoid loading-looking data', () => {
  const target = from('..', 'relay');
  const manifest = manifestRules(`['patch'."crates.io"."demo-web"]\npath = '${target}'\n`);
  assert.deepEqual(manifest.patches, [target]);
  assert.deepEqual([...sourceReferences('src/demo.js', `const text = "require('${target}')";`)], []);
});
