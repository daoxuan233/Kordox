import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkDependencies } from './deps-direction.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const script = fileURLToPath(new URL('./deps-direction.mjs', import.meta.url));
const allowlist = JSON.parse(
  readFileSync(new URL('./deps-direction.allowlist.json', import.meta.url), 'utf8'),
);

const pkg = (name, dependencies = [], dir = `crates/${name}`) => ({
  id: `path:${dir}#${name}@0.1.0`,
  name,
  source: null,
  dependencies,
  manifest_path: join(root, dir, 'Cargo.toml'),
  features: {},
});
const local = (name, fields = {}) => ({ name, path: join(root, 'crates', name), ...fields });
const external = (name, fields = {}) => ({
  name,
  source: 'registry+https://github.com/rust-lang/crates.io-index',
  uses_default_features: true,
  features: [],
  ...fields,
});

function fixture(...extraMembers) {
  const packages = [
    pkg('arr-types', [external('serde')]),
    pkg('arr-cnp', [external('serde'), local('arr-types')]),
    pkg('arr-kernel-api', [
      local('arr-types'),
      external('tokio', { uses_default_features: false, features: ['sync'] }),
    ]),
    pkg('arr-kernel', [
      local('arr-cnp'),
      local('arr-kernel-api'),
    ]),
    pkg('arr-drivers', [local('arr-cnp')]),
    pkg('arr-node-wire', [local('arr-cnp'), local('arr-types')]),
    pkg('asnode', [local('arr-drivers'), local('arr-node-wire')]),
    ...extraMembers,
  ];
  return {
    workspace_root: root,
    workspace_members: packages.map(({ id }) => id),
    packages,
    resolve: { nodes: [] },
  };
}

const packageNamed = (metadata, name) => metadata.packages.find((entry) => entry.name === name);

for (const name of ['arr-mod-isolation', 'arr-mod-gates', 'arr-mod-smdp']) {
  test(`${name} belongs to L3 and may depend on L0/L1`, () => {
    const module = pkg(name, [
      local('arr-types'), local('arr-kernel-api'),
    ], `crates/modules/${name}`);
    const metadata = fixture(module);
    assert.deepEqual(checkDependencies(metadata, allowlist).issues, []);
    module.dependencies.push(local('arr-kernel'), local('arr-drivers'));
    assert.deepEqual(checkDependencies(metadata, allowlist).issues, [
      `${name} -> arr-drivers: R2 forbids L3 -> L3`,
      `${name} -> arr-kernel: R1 forbids L3 -> L2`,
    ]);
  });
}

test('kordox-ctx-mcp is L4: it consumes context, never the reverse', () => {
  const dir = 'crates/modules/arr-mod-context';
  const context = pkg('arr-mod-context', [], dir);
  const metadata = fixture(context, pkg('kordox-ctx-mcp', [
    local(context.name, { path: join(root, dir) }), external('tree-sitter'),
  ]));
  assert.deepEqual(checkDependencies(metadata, allowlist, 'M4').issues, []);
  for (const pkg of [context, packageNamed(metadata, 'arr-kernel')]) {
    pkg.dependencies.push(local('kordox-ctx-mcp'));
  }
  assert.deepEqual(checkDependencies(metadata, allowlist, 'M4').issues, [
    'arr-kernel -> kordox-ctx-mcp: R1 forbids L2 -> L4',
    'arr-mod-context -> kordox-ctx-mcp: R1 forbids L3 -> L4',
  ]);
});

test('SMDP cannot depend on sibling modules', () => {
  const siblings = ['arr-mod-context', 'arr-mod-gates', 'arr-mod-isolation'];
  const metadata = fixture(
    pkg('arr-mod-smdp', siblings.map((name) => local(name, {
      path: join(root, 'crates', 'modules', name),
    })), 'crates/modules/arr-mod-smdp'),
    ...siblings.map((name) => pkg(name, [], 'crates/modules/' + name)),
  );
  assert.deepEqual(checkDependencies(metadata, allowlist).issues,
    siblings.map((name) => 'arr-mod-smdp -> ' + name + ': R2 forbids L3 -> L3'));
});

test('deps_direction_fixture_violation_fails', () => {
  const metadata = fixture(
    pkg('arr-mod-context', [local('arr-kernel')], 'crates/modules/arr-mod-context'),
  );
  const contextPath = join(root, 'crates', 'modules', 'arr-mod-context');
  packageNamed(metadata, 'arr-kernel').dependencies.push(
    local('arr-mod-context', { path: contextPath }),
  );
  packageNamed(metadata, 'arr-drivers').dependencies.push(
    local('arr-mod-context', {
      path: contextPath,
      rename: 'context',
      kind: 'build',
      target: 'cfg(windows)',
      optional: true,
    }),
  );
  assert.deepEqual(checkDependencies(metadata, allowlist).issues, [
    'arr-drivers -> arr-mod-context: R2 forbids L3 -> L3',
    'arr-kernel -> arr-mod-context: R1 forbids L2 -> L3',
    'arr-mod-context -> arr-kernel: R1 forbids L3 -> L2',
  ]);
});

test('L0 rejects both workspace and non-vetted dependencies', () => {
  const metadata = fixture();
  packageNamed(metadata, 'arr-cnp').dependencies.push(
    local('arr-kernel'),
    external('reqwest'),
    external('tempfile'),
  );
  assert.deepEqual(checkDependencies(metadata, allowlist).issues, [
    'arr-cnp -> arr-kernel: L0 must not depend on workspace packages',
    'arr-cnp -> reqwest: L0 non-vetted dependency (no network or I/O crates)',
    'arr-cnp -> tempfile: L0 non-vetted dependency (no network or I/O crates)',
  ]);
});

test('L0 allows arr-cnp -> arr-types but not the reverse', () => {
  const metadata = fixture();
  assert.deepEqual(checkDependencies(metadata, allowlist).issues, []);
  packageNamed(metadata, 'arr-types').dependencies.push(local('arr-cnp'));
  assert.deepEqual(checkDependencies(metadata, allowlist).issues, [
    'arr-types -> arr-cnp: L0 must not depend on workspace packages',
  ]);
});

test('arr-types cannot inherit CNP-specific registry permissions or use Tokio', () => {
  const metadata = fixture();
  const deps = ['base64', 'hex', 'ring', 'thiserror', 'tokio'];
  packageNamed(metadata, 'arr-types').dependencies.push(...deps.map((name) => external(name)));
  assert.deepEqual(
    checkDependencies(metadata, allowlist).issues,
    deps.map((name) => `arr-types -> ${name}: L0 non-vetted dependency (no network or I/O crates)`),
  );
});

test('excluding a local L3 package from the workspace does not bypass R2', () => {
  const metadata = fixture();
  metadata.packages.push(pkg('context-impl', [], 'crates/modules/context-impl'));
  packageNamed(metadata, 'arr-drivers').dependencies.push(
    local('context-impl', { path: join(root, 'crates', 'modules', 'context-impl') }),
  );
  assert.deepEqual(checkDependencies(metadata, allowlist).issues, [
    'arr-drivers -> context-impl: R2 forbids L3 -> L3',
  ]);
});

test('L4 cannot hide R1 or R2 edges of an excluded local L3 package', () => {
  const dir = 'crates/modules/context-impl';
  const metadata = fixture(
    pkg('desktop', [local('context-impl', { path: join(root, dir) })], 'src-tauri'),
  );
  metadata.packages.push(pkg('context-impl', [local('arr-kernel'), local('arr-drivers')], dir));
  assert.deepEqual(checkDependencies(metadata, allowlist).issues, [
    'context-impl -> arr-drivers: R2 forbids L3 -> L3',
    'context-impl -> arr-kernel: R1 forbids L3 -> L2',
  ]);
});

test('unclassified path dependencies are rejected even outside the workspace or from L4', () => {
  for (const dir of ['crates/shim', '../shim']) {
    const shim = local('shim', { path: join(root, dir) });
    const metadata = fixture(pkg('desktop', [shim], 'src-tauri'));
    metadata.packages.push(pkg('shim', [local('arr-drivers')], dir));
    packageNamed(metadata, 'arr-kernel').dependencies.push(shim);
    packageNamed(metadata, 'arr-drivers').dependencies.push(shim);
    assert.deepEqual(checkDependencies(metadata, allowlist).issues, [
      'No dependency layer assigned to local package shim',
      'arr-drivers -> shim: local path dependency has no assigned layer',
      'arr-kernel -> shim: local path dependency has no assigned layer',
      'desktop -> shim: local path dependency has no assigned layer',
    ]);
  }
});

test('a classified local path missing from metadata fails closed', () => {
  const missing = local('context-impl', { path: join(root, 'crates', 'modules', 'context-impl') });
  const metadata = fixture(pkg('desktop', [missing], 'src-tauri'));
  assert.deepEqual(checkDependencies(metadata, allowlist).issues, [
    'desktop -> context-impl: local path dependency is missing from Cargo metadata',
  ]);
});

test('resolved Cargo patches are checked as local edges', () => {
  const patched = pkg('context-impl', [], 'crates/modules/context-impl');
  const metadata = fixture();
  const drivers = packageNamed(metadata, 'arr-drivers');
  drivers.dependencies.push(external('context-impl'));
  metadata.packages.push(patched);
  metadata.resolve.nodes.push({ id: drivers.id, deps: [{ pkg: patched.id }] });
  assert.deepEqual(checkDependencies(metadata, allowlist).issues, [
    'arr-drivers -> context-impl: R2 forbids L3 -> L3',
  ]);
});

test('kernel_api_dep_whitelist excludes all but L0 and approved libraries', () => {
  const metadata = fixture();
  packageNamed(metadata, 'arr-kernel-api').dependencies.push(
    local('arr-kernel'),
    external('dunce'),
    external('tracing'),
    external('which'),
    external('reqwest'),
  );
  assert.deepEqual(checkDependencies(metadata, allowlist).issues, [
    'arr-kernel-api -> arr-kernel: L1 dependency not on the whitelist',
    'arr-kernel-api -> reqwest: L1 dependency not on the whitelist',
  ]);
});

test('L1 rejects direct, default, and forwarded Tokio features beyond sync', () => {
  const metadata = fixture();
  const api = packageNamed(metadata, 'arr-kernel-api');
  const tokio = api.dependencies.find((entry) => entry.name === 'tokio');
  const failure = [
    'arr-kernel-api -> tokio: L1 Tokio is limited to sync with default features disabled',
  ];
  tokio.uses_default_features = true;
  assert.deepEqual(checkDependencies(metadata, allowlist).issues, failure);
  tokio.uses_default_features = false;
  tokio.features.push('net');
  assert.deepEqual(checkDependencies(metadata, allowlist).issues, failure);
  tokio.features.pop();
  tokio.rename = 'runtime';
  api.features.network = ['runtime?/net'];
  assert.deepEqual(checkDependencies(metadata, allowlist).issues, failure);
  api.features.network = ['runtime/sync'];
  assert.deepEqual(checkDependencies(metadata, allowlist).issues, []);
});

test('L4 composition roots may depend on another L4 package', () => {
  const metadata = fixture(
    pkg('arr-relay', [local('asnode'), local('arr-kernel'), local('arr-drivers')]),
  );
  assert.deepEqual(checkDependencies(metadata, allowlist).issues, []);
});

test('arr-kernel cannot depend on arr-node-wire now that its exception was removed', () => {
  const metadata = fixture();
  packageNamed(metadata, 'arr-kernel').dependencies.push(local('arr-node-wire'));

  const m = fixture();
  const root = packageNamed(m, 'arr-kernel');
  const target = packageNamed(m, 'arr-node-wire');
  root.dependencies.push(local('arr-node-wire', { kind: 'dev' }));
  m.resolve.nodes.push({ id: root.id, deps: [{ pkg: target.id, dep_kinds: [{ kind: 'dev' }] }] });
  for (const milestone of ['M4']) {
    assert.deepEqual(checkDependencies(metadata, allowlist, milestone).issues, [
      'arr-kernel -> arr-node-wire: R1 forbids L2 -> L3',
    ]);
    assert.deepEqual(checkDependencies(m, allowlist, milestone).issues, [
      'arr-kernel -> arr-node-wire: R1 forbids L2 -> L3',
      'arr-kernel -> arr-node-wire: R8 forbids L3 in L2 execution closure',
    ]);
  }
});

test('arr-node-wire cannot depend on arr-kernel or arr-drivers', () => {
  const metadata = fixture();
  packageNamed(metadata, 'arr-node-wire').dependencies.push(
    local('arr-kernel'),
    local('arr-drivers'),
  );
  assert.deepEqual(checkDependencies(metadata, allowlist).issues, [
    'arr-node-wire -> arr-drivers: R2 forbids L3 -> L3',
    'arr-node-wire -> arr-kernel: R1 forbids L3 -> L2',
  ]);
});

test('arr-kernel cannot depend on asnode now that its exception was removed', () => {
  const metadata = fixture();
  packageNamed(metadata, 'arr-kernel').dependencies.push(local('asnode'));
  assert.deepEqual(checkDependencies(metadata, allowlist).issues, [
    'arr-kernel -> asnode: R1 forbids L2 -> L4',
  ]);
});

test('removed driver exception cannot be used by a root dev dependency', () => {
  const m = fixture();
  const root = packageNamed(m, 'arr-kernel');
  const target = packageNamed(m, 'arr-drivers');
  m.resolve.nodes.push({ id: root.id, deps: [{ pkg: target.id, dep_kinds: [{ kind: 'dev' }] }] });
  assert.deepEqual(checkDependencies(m, allowlist).issues, [
    'arr-kernel -> arr-drivers: R1 forbids L2 -> L3',
    'arr-kernel -> arr-drivers: R8 forbids L3 in L2 execution closure',
  ]);
});

test('an exception fails starting on its expiration milestone, even after its edge is removed', () => {
  const metadata = fixture();
  const expiring = {
    currentMilestone: 'M2',
    exceptions: [{ from: 'arr-kernel', to: 'arr-node-wire', expires: 'M3' }],
  };
  const core = packageNamed(metadata, 'arr-kernel');
  core.dependencies.push(local('arr-node-wire'));
  assert.deepEqual(checkDependencies(metadata, expiring, 'M2'), {
    issues: [],
    exceptionsUsed: ['arr-kernel -> arr-node-wire (expires M3)'],
  });
  core.dependencies.pop();
  assert.deepEqual(checkDependencies(metadata, expiring, 'M2'), { issues: [], exceptionsUsed: [] });
  assert.deepEqual(checkDependencies(metadata, expiring, 'M3').issues, [
    'arr-kernel -> arr-node-wire: exception expired at M3 (current M3)',
  ]);
});

test('the CLI passes the real workspace with no exceptions and rejects a preceding milestone', () => {
  assert.equal(allowlist.currentMilestone, 'M4');
  assert.deepEqual(allowlist.exceptions, []);
  const entry =
    process.platform === 'win32' ? script.replace(/^[A-Z]:/, (drive) => drive.toLowerCase()) : script;
  const run = (...args) =>
    spawnSync(process.execPath, [entry, ...args], { cwd: root, encoding: 'utf8' });
  for (const milestone of ['M4']) {
    const result = run('--milestone', milestone);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Dependency directions OK\./);
    assert.doesNotMatch(result.stdout, /Existing exception:/);
  }
  for (const milestone of ['M0', 'M3']) {
    const preceding = run('--milestone', milestone);
    assert.equal(preceding.status, 1, preceding.stderr);
    assert.match(preceding.stderr, /Milestone cannot precede configured M4/);
  }
});

test('CNP and kernel API have independent, narrow dependency whitelists', () => {
  const m = fixture();
  const cnp = packageNamed(m, 'arr-cnp');
  for (const name of ['base64', 'hex', 'ring', 'serde', 'serde_json', 'ts-rs']) cnp.dependencies.push(external(name));
  assert.deepEqual(checkDependencies(m, allowlist).issues, []);
  for (const name of ['regex', 'uuid', 'thiserror']) cnp.dependencies.push(external(name));
  packageNamed(m, 'arr-kernel-api').dependencies.push(local('arr-cnp'));
  assert.deepEqual(checkDependencies(m, allowlist).issues, [
    'arr-cnp -> regex: L0 non-vetted dependency (no network or I/O crates)',
    'arr-cnp -> thiserror: L0 non-vetted dependency (no network or I/O crates)',
    'arr-cnp -> uuid: L0 non-vetted dependency (no network or I/O crates)',
    'arr-kernel-api -> arr-cnp: L1 dependency not on the whitelist',
  ]);
});

test('context codecs stay out of L0 and L1', () => {
  const m = fixture(pkg('arr-mod-context', [
    local('arr-kernel-api'), external('blake3'), external('zstd'),
  ], 'crates/modules/arr-mod-context'));
  assert.deepEqual(checkDependencies(m, allowlist).issues, []);
  for (const owner of ['arr-types', 'arr-cnp', 'arr-kernel-api']) {
    packageNamed(m, owner).dependencies.push(external('blake3'), external('zstd'));
  }
  assert.equal(checkDependencies(m, allowlist).issues.length, 6);
});

test('R8 includes root dev dependencies, follows normal/build through registry and exceptions, skips transitive dev', () => {
  const m = fixture();
  const expiring = {
    currentMilestone: 'M2',
    exceptions: [{ from: 'arr-kernel', to: 'arr-node-wire', expires: 'M3' }],
  };
  const id = name => packageNamed(m, name).id;
  const deps = (pkg, ...kinds) => ({ pkg, dep_kinds: kinds.map(kind => ({ kind })) });
  m.resolve.nodes = [
    { id: id('arr-kernel'), deps: [deps('registry:shim', 'dev'), {pkg:id('arr-node-wire')}] },
    { id: 'registry:shim', deps: [deps(id('arr-drivers'), 'dev', 'build')] },
    { id: id('arr-node-wire'), deps: [deps(id('asnode'), 'dev')] },
  ];
  const check = () => checkDependencies(m, expiring, 'M2').issues.filter(msg => msg.includes('R8'));
  assert.deepEqual(check(), ['arr-kernel -> arr-drivers: R8 forbids L3 in L2 execution closure']);
  m.resolve.nodes[1].deps = [deps(id('arr-drivers'), 'dev')];
  assert.deepEqual(check(), []);
  for (const kind of [null, 'normal', 'build']) {
    m.resolve.nodes[2].deps = [deps(id('asnode'), kind)];
    assert.deepEqual(check(), ['arr-kernel -> asnode: R8 forbids L4 in L2 execution closure']);
  }
  assert.deepEqual(checkDependencies(m, expiring, 'M3').issues, [
    'arr-kernel -> arr-node-wire: R8 forbids L3 in L2 execution closure',
    'arr-kernel -> arr-node-wire: exception expired at M3 (current M3)',
    'arr-kernel -> asnode: R8 forbids L4 in L2 execution closure',
    'arr-node-wire -> asnode: R1 forbids L3 -> L4',
  ]);
});

test('L0 allows arr-ccp -> arr-types', () => {
  const m = fixture(pkg('arr-ccp', [local('arr-types')]));
  assert.deepEqual(checkDependencies(m, allowlist).issues, []);
});

test('arr-kernel-api -> arr-ccp remains an L1 violation', () => {
  const m = fixture(pkg('arr-ccp'));
  packageNamed(m, 'arr-kernel-api').dependencies.push(local('arr-ccp'));
  assert.deepEqual(checkDependencies(m, allowlist).issues, [
    'arr-kernel-api -> arr-ccp: L1 dependency not on the whitelist',
  ]);
});

test('arr-ccp rejects both Tokio and fallback to the L0 pure list', () => {
  const ccp = pkg('arr-ccp', [
    ...['base64', 'hex', 'ring', 'serde', 'serde_json', 'snow', 'ts-rs', 'zeroize'].map(
      (name) => external(name),
    ),
    external('tokio'),
    external('regex'),
  ]);
  assert.deepEqual(checkDependencies(fixture(ccp), allowlist).issues, [
    'arr-ccp -> regex: L0 non-vetted dependency (no network or I/O crates)',
    'arr-ccp -> tokio: L0 non-vetted dependency (no network or I/O crates)',
  ]);
});

test('arr-kernel -> arr-mod-companion violates both R1 and R8', () => {
  const dir = 'crates/modules/arr-mod-companion';
  const companion = pkg('arr-mod-companion', [], dir);
  const m = fixture(companion);
  const core = packageNamed(m, 'arr-kernel');
  core.dependencies.push(local(companion.name, { path: join(root, dir) }));
  m.resolve.nodes.push({ id: core.id, deps: [{ pkg: companion.id }] });
  assert.deepEqual(checkDependencies(m, allowlist).issues, [
    'arr-kernel -> arr-mod-companion: R1 forbids L2 -> L3',
    'arr-kernel -> arr-mod-companion: R8 forbids L3 in L2 execution closure',
  ]);
});

test('arr-mod-companion -> arr-kernel violates R1 as normal or dev dependency', () => {
  for (const kind of [null, 'dev']) {
    const companion = pkg('arr-mod-companion', [local('arr-kernel', { kind })], 'crates/modules/arr-mod-companion');
    assert.deepEqual(checkDependencies(fixture(companion), allowlist).issues, [
      'arr-mod-companion -> arr-kernel: R1 forbids L3 -> L2',
    ]);
  }
});
