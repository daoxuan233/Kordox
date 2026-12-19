import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// Vetted direct dependencies of L0 crates. Review additions rather than guessing which
// new crates do network or file I/O from their names.
const L0_PURE = new Set(['regex', 'serde', 'serde_json', 'ts-rs', 'uuid']);
const L0_CNP_EXTERNAL = new Set(['base64', 'hex', 'ring', 'serde', 'serde_json', 'ts-rs']);
const L0_CCP_EXTERNAL = new Set(['base64', 'hex', 'ring', 'serde', 'serde_json', 'snow', 'ts-rs', 'zeroize']);
const L0_WORKSPACE_ALLOW = new Set(['arr-cnp -> arr-types', 'arr-ccp -> arr-types']);
// PATH lookup is shared by the kernel and the process launcher, and capability
// type mismatches are traced at the L1 boundary. Tokio remains sync-only.
const L1_EXTERNAL = new Set(['async-trait', 'dunce', 'serde', 'serde_json', 'tokio', 'tracing', 'which']);

function layerOf(name, directory, root) {
  const [dir, subdir] = relative(root, directory).split(sep);
  if (name === 'arr-cnp' || name === 'arr-ccp' || name === 'arr-types') return 0;
  if (name === 'arr-kernel-api') return 1;
  if (name === 'arr-kernel') return 2;
  if (
    name === 'arr-drivers' ||
    name === 'arr-node-wire' ||
    name === 'arr-sandbox' ||
    name.startsWith('arr-mod-') ||
    (dir === 'crates' && subdir === 'modules')
  )
    return 3;
  if (
    ['asnode', 'arr-relay', 'kordox-ctx-mcp'].includes(name) ||
    ['src-tauri', 'companion', 'tools', 'sidecars', 'tests'].includes(dir)
  )
    return 4;
  return undefined;
}

function directoryKey(path) {
  const absolute = resolve(path);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

function milestoneNumber(value) {
  const match = /^M(0|[1-9]\d*)$/.exec(value);
  const number = Number(match?.[1]);
  if (!Number.isSafeInteger(number)) throw new Error(`Invalid milestone: ${value}`);
  return number;
}

function isRegistryDependency(dep) {
  return !dep.path && dep.source?.startsWith('registry+');
}

function requestsOnlyTokioSync(pkg, dep) {
  const name = dep.rename ?? dep.name;
  const forwarded = Object.values(pkg.features)
    .flat()
    .filter((feature) => feature.startsWith(`${name}/`) || feature.startsWith(`${name}?/`));
  return (
    !dep.uses_default_features &&
    dep.features.every((feature) => feature === 'sync') &&
    forwarded.every((feature) => feature === `${name}/sync` || feature === `${name}?/sync`)
  );
}

export function checkDependencies(metadata, allowlist, milestone = allowlist.currentMilestone) {
  const current = milestoneNumber(milestone);
  if (current < milestoneNumber(allowlist.currentMilestone)) {
    throw new Error(`Milestone cannot precede configured ${allowlist.currentMilestone}`);
  }
  const issues = new Set();
  const known = new Map();
  const used = new Set();
  for (const { from, to, expires } of allowlist.exceptions) {
    if (!from || !to) throw new Error('Exception must specify from and to package names');
    const edge = `${from} -> ${to}`;
    if (known.has(edge)) throw new Error(`Duplicate exception: ${edge}`);
    known.set(edge, expires);
    if (current >= milestoneNumber(expires)) {
      issues.add(`${edge}: exception expired at ${expires} (current ${milestone})`);
    }
  }

  const members = new Set(metadata.workspace_members);
  const locals = new Map(
    metadata.packages
      .filter((pkg) => members.has(pkg.id) || pkg.source === null)
      .map((pkg) => [pkg.id, pkg]),
  );
  const workspace = new Map(
    [...locals.values()].filter((pkg) => members.has(pkg.id)).map((pkg) => [pkg.name, pkg]),
  );
  for (const name of ['arr-cnp', 'arr-types', 'arr-kernel-api']) {
    if (!workspace.has(name)) issues.add(`Required workspace package missing: ${name}`);
  }
  const types = workspace.get('arr-types');
  const byDirectory = new Map(
    [...locals.values()].map((pkg) => [directoryKey(dirname(pkg.manifest_path)), pkg]),
  );
  const layers = new Map(
    [...locals.values()].map((pkg) => [
      pkg.id,
      layerOf(pkg.name, dirname(pkg.manifest_path), metadata.workspace_root),
    ]),
  );
  // The resolved graph also catches registry declarations redirected by Cargo patches.
  const resolvedLocals = new Map(
    metadata.resolve.nodes
      .filter(({ id }) => locals.has(id))
      .map(({ id, deps }) => [id, deps.map((dep) => locals.get(dep.pkg)).filter(Boolean)]),
  );
  for (const pkg of locals.values()) {
    const from = layers.get(pkg.id);
    if (from === undefined) {
      issues.add(`No dependency layer assigned to local package ${pkg.name}`);
    }

    const targets = new Set(resolvedLocals.get(pkg.id));
    // Check manifest declarations too, including optional, build, dev and target deps.
    for (const dep of pkg.dependencies) {
      const edge = `${pkg.name} -> ${dep.name}`;
      if (dep.path) {
        const target = byDirectory.get(directoryKey(dep.path));
        if (target?.name !== dep.name) {
          issues.add(`${edge}: local path dependency is missing from Cargo metadata`);
        } else if (layers.get(target.id) === undefined) {
          issues.add(`${edge}: local path dependency has no assigned layer`);
        } else {
          targets.add(target);
        }
      } else if (from === 0) {
        const external =
          pkg.name === 'arr-cnp' ? L0_CNP_EXTERNAL : pkg.name === 'arr-ccp' ? L0_CCP_EXTERNAL : L0_PURE;
        if (!external.has(dep.name) || !isRegistryDependency(dep)) {
          issues.add(`${edge}: L0 non-vetted dependency (no network or I/O crates)`);
        }
      } else if (from === 1) {
        if (!L1_EXTERNAL.has(dep.name) || !isRegistryDependency(dep)) {
          issues.add(`${edge}: L1 dependency not on the whitelist`);
        } else if (dep.name === 'tokio' && !requestsOnlyTokioSync(pkg, dep)) {
          issues.add(`${edge}: L1 Tokio is limited to sync with default features disabled`);
        }
      }
    }

    for (const target of targets) {
      const edge = `${pkg.name} -> ${target.name}`;
      const to = layers.get(target.id);
      if (from === 0) {
        if (members.has(target.id)) {
          if (!L0_WORKSPACE_ALLOW.has(edge)) {
            issues.add(`${edge}: L0 must not depend on workspace packages`);
          }
        } else {
          issues.add(`${edge}: L0 non-vetted dependency (no network or I/O crates)`);
        }
        continue;
      }
      if (from === 1) {
        if (target !== types) issues.add(`${edge}: L1 dependency not on the whitelist`);
        continue;
      }

      // Composition roots can depend on any classified local package. L2 and L3 are peers.
      if (from === undefined || from === 4 || to === undefined || to < 2) continue;
      const rule = from === 3 && to === 3 ? 'R2' : 'R1';
      if (rule === 'R1' && from === 2 && known.has(edge)) {
        if (current < milestoneNumber(known.get(edge)))
          used.add(`${edge} (expires ${known.get(edge)})`);
      } else {
        issues.add(`${edge}: ${rule} forbids L${from} -> L${to}`);
      }
    }
  }
  // Cargo includes dev dependencies of the package under test, but not of its dependencies.
  // Traverse registry nodes too: a patched crate can lead back into the workspace.
  const graph = new Map(metadata.resolve.nodes.map(({ id, deps }) => [id, deps]));
  for (const root of locals.values()) {
    if (layers.get(root.id) !== 2) continue;
    const visited = new Set([root.id]);
    const queue = [root.id];
    for (let i = 0; i < queue.length; i++) {
      const parent = queue[i];
      for (const dep of graph.get(parent) ?? []) {
        if (dep.dep_kinds && !dep.dep_kinds.some(({ kind }) =>
          kind === null || kind === 'normal' || kind === 'build' || (parent === root.id && kind === 'dev')
        )) continue;
        const layer = layers.get(dep.pkg);
        if (layer === 3 || layer === 4) {
          const edge = `${root.name} -> ${locals.get(dep.pkg).name}`;
          if (parent !== root.id || !known.has(edge) || current >= milestoneNumber(known.get(edge))) {
            issues.add(`${edge}: R8 forbids L${layer} in L2 execution closure`);
          }
        }
        if (!visited.has(dep.pkg)) {
          visited.add(dep.pkg);
          queue.push(dep.pkg);
        }
      }
    }
  }
  return { issues: [...issues].sort(), exceptionsUsed: [...used].sort() };
}

function main(scriptDirectory) {
  try {
    const { values } = parseArgs({
      options: { milestone: { type: 'string' }, help: { type: 'boolean' } },
    });
    if (values.help) {
      console.log('Usage: node scripts/deps-direction.mjs [--milestone M<number>]');
      return;
    }
    const allowlist = JSON.parse(
      readFileSync(resolve(scriptDirectory, 'deps-direction.allowlist.json'), 'utf8'),
    );
    const metadata = JSON.parse(
      execFileSync('cargo', ['metadata', '--format-version', '1', '--locked', '--all-features'], {
        cwd: resolve(scriptDirectory, '..'),
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
      }),
    );
    const { issues, exceptionsUsed } = checkDependencies(metadata, allowlist, values.milestone);
    for (const edge of exceptionsUsed) console.log(`Existing exception: ${edge}`);
    if (issues.length > 0) {
      for (const issue of issues) console.error(issue);
      process.exitCode = 1;
    } else {
      console.log('Dependency directions OK.');
    }
  } catch (error) {
    console.error(`deps-direction: ${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1]) {
  const script = realpathSync(fileURLToPath(import.meta.url));
  if (relative(realpathSync(process.argv[1]), script) === '') main(dirname(script));
}
