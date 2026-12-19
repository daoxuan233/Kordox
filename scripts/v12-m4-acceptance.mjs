#!/usr/bin/env node
// M4 total acceptance (M4-Q01). Runs every local V4 criterion on this host and
// books the remote / signing / device / G4-4 items without counting them as
// pass or fail. V4-20 executes the V3 rerun matrix directly; the static M3
// report checker is never used as a criterion.
import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const TAG = '[v12-m4-acceptance]';
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const SCHEMA = 'v12-m4-acceptance/1';
/** Merge commit of the O02 rename on the integration line (V4-19 baseline). */
export const O02_MERGE = '0d2a9264c39a4795c2dbb7789cc5479d60008808';
/** Commit the M2 acceptance workflow must keep checking out (M2 maintenance boundary). */
export const M2_PIN = 'd6052f3c680e26aafdfcc47aebd9b6c8dacc35ab';
/** Historical tag the release cleanroom check is told to accept (w3 §3 V4-17 gate). */
export const ACCEPTED_TAG = 'v1.1.0';
export const STATUSES = Object.freeze([
  'pass', 'fail', 'pending-remote', 'pending-signing', 'pending-device', 'deferred-g4-4',
]);
const BOOKED = new Set(STATUSES.slice(2));
// The retired crate name is assembled at run time so this file never matches V4-19's own scan.
const RETIRED = ['arr', 'core'];

const USAGE = `Usage: node scripts/v12-m4-acceptance.mjs [--only <V4-xx>[,<V4-yy>]] [--json <out>]
       [--public-docs exclude|clean] [--log-dir <dir>] [--help]

Runs the local V4-01..V4-20 criteria (V4-16a..d included) and prints a summary.
  --only         run only the given items (repeatable or comma separated)
  --json         also write the full report as JSON (written after every item has run)
  --public-docs  policy handed to release-cleanroom-check for V4-17 (default: exclude)
  --log-dir      keep the complete output of every command; keep it outside the work
                 tree, because V4-16a requires a clean tree after the companion build
Exit codes: 0 every selected local item passed; 1 a local item failed; 2 usage error.
Booked items (pending-remote / pending-signing / pending-device / deferred-g4-4)
are never counted as pass and never fail the run.`;

const cargo = (...args) => ({ cmd: 'cargo', args: ['test', ...args, '--locked', '--offline'] });
const tests = (pkg, names) => cargo('-p', pkg, ...names.flatMap((name) => ['--test', name]));
const kernel = (...names) => tests('arr-kernel', names);
const studio = (...names) => tests('arrangement-studio', names);
const node = (...args) => ({ cmd: 'node', args });
const npm = (...args) => ({ cmd: 'npm', args });
const npx = (...args) => ({ cmd: 'npx', args });

const MILESTONE = /^M(?:0|[1-9]\d*)$/;

/**
 * `currentMilestone` of scripts/deps-direction.allowlist.json. deps-direction rejects a
 * `--milestone` below it, so the hygiene / dependency gates follow the configured value
 * instead of a fixed one. Fails closed: an unreadable or malformed file throws.
 */
export function configuredMilestone(ctx) {
  const path = join(ROOT, 'scripts', 'deps-direction.allowlist.json');
  let doc;
  try {
    doc = JSON.parse(ctx.readText(path));
  } catch (err) {
    throw new Error(`cannot read currentMilestone from scripts/deps-direction.allowlist.json: ${err?.message ?? err}`);
  }
  if (typeof doc?.currentMilestone !== 'string' || !MILESTONE.test(doc.currentMilestone)) {
    throw new Error(`invalid currentMilestone in scripts/deps-direction.allowlist.json: ${JSON.stringify(doc?.currentMilestone)}`);
  }
  return doc.currentMilestone;
}

// Expanded per run; `label` names the step if the milestone cannot be resolved.
const atMilestone = (script) => ({
  label: `node ${script} --milestone <currentMilestone>`,
  expand: (ctx) => node(script, '--milestone', configuredMilestone(ctx)),
});
const HYGIENE = atMilestone('scripts/check-oss-hygiene.mjs');
const DEPS = atMilestone('scripts/deps-direction.mjs');
const SECRETS = node('scripts/secret-scan.mjs');
const COMPANION_TEST = npm('--prefix', 'companion', 'test');
// `node --test scripts/*.test.mjs` with the glob expanded here (cmd.exe and Node do not expand it).
const SCRIPT_TESTS = {
  name: 'node --test scripts/*.test.mjs',
  expand: (ctx) => node('--test', ...ctx.listDir(join(ROOT, 'scripts'))
    .filter((name) => name.endsWith('.test.mjs'))
    .sort()
    .map((name) => `scripts/${name}`)),
};

const builtin = (name, run) => ({ name, builtin: run });
// Suites that repeatedly create and remove temporary git worktrees race on `.git/worktrees`
// when libtest runs them in parallel; run them single-threaded via the environment so the
// cargo command line itself stays unchanged.
const serial = (step) => ({ ...step, env: { RUST_TEST_THREADS: '1' } });

// ---------------------------------------------------------------- V4-16a
const companionBuild = builtin('npm --prefix companion run build, then git status --porcelain is empty', async (ctx) => {
  const build = await ctx.run('npm', ['--prefix', 'companion', 'run', 'build']);
  const status = await ctx.run('git', ['status', '--porcelain'], { fresh: true });
  const clean = status.status === 0 && status.stdout.trim() === '';
  return {
    ok: build.status === 0 && clean,
    exitCode: build.status,
    output: build.output,
    detail: clean
      ? `build exit ${build.status}; working tree clean`
      : `build exit ${build.status}; git status --porcelain:\n${status.stdout.split(/\r?\n/).slice(0, 20).join('\n')}`,
  };
});

// M03 gate set (w2 §10) plus the companion lint / typecheck / test gates.
const M03_GATES = [
  node('--test', 'scripts/license-boundary.test.mjs', 'scripts/check-oss-hygiene.test.mjs',
    'scripts/version-consistency.test.mjs', 'scripts/secret-scan.test.mjs', 'scripts/companion-apk.test.mjs',
    'scripts/companion-bundle-budget.test.mjs'),
  node('scripts/companion-apk.mjs', '--check-deps'),
  node('scripts/companion-apk.mjs', '--plan'),
  npx('eslint', '.'),
  npm('--prefix', 'companion', 'run', 'lint'),
  npm('--prefix', 'companion', 'run', 'typecheck'),
  COMPANION_TEST,
  companionBuild,
  node('scripts/companion-bundle-budget.mjs'),
];

// ---------------------------------------------------------------- V4-17
const cleanroom = builtin('release-cleanroom-check --mode local (level pending-remote)', async (ctx) => {
  const source = ctx.readText(join(ROOT, 'scripts', 'version-consistency.mjs'));
  const version = source.match(/const version = '([^']+)'/)?.[1];
  if (!version) return { ok: false, detail: 'version constant not found in scripts/version-consistency.mjs' };
  const tag = `v${version}`;
  const args = ['scripts/release-cleanroom-check.mjs', '--tag', tag, '--mode', 'local',
    '--public-docs', ctx.options.publicDocs, '--accept-tag', ACCEPTED_TAG];
  const r = await ctx.run('node', args);
  let level = null;
  try {
    level = JSON.parse(r.stdout).level ?? null;
  } catch {
    level = null;
  }
  const ok = r.status === 0 && level === 'pending-remote';
  return { ok, exitCode: r.status, output: r.output, command: `node ${args.join(' ')}`, detail: `tag ${tag}; level ${level}` };
});

// ---------------------------------------------------------------- V4-19
const MIGRATION = /^00(?:0[1-9]|1[0-3])_/;

export function migrations(listing, dir) {
  const out = new Map();
  for (const line of listing.split(/\r?\n/)) {
    const match = line.match(/^\d+ blob ([0-9a-f]{40,64})\t(.+)$/);
    if (!match || !match[2].startsWith(`${dir}/`)) continue;
    const name = match[2].slice(dir.length + 1);
    if (MIGRATION.test(name)) out.set(name, match[1]);
  }
  return out;
}

export function lockTriples(text) {
  const out = new Set();
  for (const block of text.split(/\r?\n\[\[package\]\]\r?\n/).slice(1)) {
    const field = (key) => block.match(new RegExp(`^${key} = "([^"]*)"`, 'm'))?.[1];
    if (field('source')) out.add(`${field('name')} ${field('version')} ${field('source')}`);
  }
  return out;
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const collapse = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();

const V4_19 = [
  builtin('rename ①: git grep finds no retired crate name outside docs', async (ctx) => {
    const pattern = `${RETIRED[0]}[-_]${RETIRED[1]}`;
    const r = await ctx.run('git', ['grep', '-n', '-I', '-E', pattern, '--', '.', ':!docs']);
    // git grep exits 1 when nothing matches: that is the expected empty result.
    const ok = r.status <= 1 && r.stdout.trim() === '';
    return { ok, exitCode: r.status, output: r.output, detail: ok ? 'no matches' : r.stdout.split(/\r?\n/).slice(0, 10).join('\n') };
  }),
  builtin('rename ①: git ls-files finds no retired crate directory', async (ctx) => {
    const r = await ctx.run('git', ['ls-files', ':(glob)crates/arr?core/**']);
    const ok = r.status === 0 && r.stdout.trim() === '';
    return { ok, exitCode: r.status, output: r.output, detail: ok ? 'no tracked paths' : r.stdout.slice(0, 2000) };
  }),
  builtin('rename ③: migrations 0001..0013 keep their blobs and SHA-256', async (ctx) => {
    const oldDir = `crates/${RETIRED.join('-')}/migrations`;
    const newDir = 'crates/arr-kernel/migrations';
    const before = await ctx.run('git', ['ls-tree', `${O02_MERGE}^1`, '--', `${oldDir}/`]);
    const after = await ctx.run('git', ['ls-tree', 'HEAD', '--', `${newDir}/`]);
    const a = migrations(before.stdout, oldDir);
    const b = migrations(after.stdout, newDir);
    const mismatched = [...a].filter(([name, oid]) => b.get(name) !== oid).map(([name]) => name);
    const same = a.size === 13 && b.size === 13 && mismatched.length === 0;
    const digests = [];
    for (const [name, oid] of [...b].sort()) {
      const blob = await ctx.run('git', ['cat-file', 'blob', oid]);
      digests.push(`${name} ${oid} sha256:${sha256(blob.stdout)}`);
    }
    return {
      ok: same && before.status === 0 && after.status === 0,
      detail: `baseline ${a.size}, tested ${b.size}${mismatched.length ? `; changed: ${mismatched.join(', ')}` : ''}\n${digests.join('\n')}`,
    };
  }),
  builtin('rename ④: external Cargo.lock (name, version, source) set unchanged', async (ctx) => {
    // Integration parent, rename branch base, rename commit, merge, tested commit.
    const revs = [`${O02_MERGE}^1`, `${O02_MERGE}^2^`, `${O02_MERGE}^2`, O02_MERGE, 'HEAD'];
    const sets = [];
    for (const rev of revs) {
      const r = await ctx.run('git', ['show', `${rev}:Cargo.lock`]);
      if (r.status !== 0) return { ok: false, exitCode: r.status, output: r.output, detail: `cannot read ${rev}:Cargo.lock` };
      sets.push(lockTriples(r.stdout));
    }
    const lines = revs.map((rev, i) => {
      const added = [...sets[i]].filter((t) => !sets[0].has(t));
      const removed = [...sets[0]].filter((t) => !sets[i].has(t));
      return { rev, size: sets[i].size, added, removed };
    });
    const ok = sets[0].size > 0 && lines.every((l) => l.added.length === 0 && l.removed.length === 0);
    return {
      ok,
      detail: lines.map((l) => `${l.rev}: ${l.size} (+${l.added.length} -${l.removed.length})${
        [...l.added.slice(0, 5).map((t) => `\n  + ${t}`), ...l.removed.slice(0, 5).map((t) => `\n  - ${t}`)].join('')}`).join('\n'),
    };
  }),
  DEPS,
  node('--test', 'scripts/deps-direction.test.mjs'),
  builtin('M2 boundary: v12-m2 workflows and script unchanged since the O02 merge', async (ctx) => {
    const args = ['diff', '--exit-code', '--stat', O02_MERGE, 'HEAD', '--',
      '.github/workflows/v12-m2-acceptance.yml', '.github/workflows/v12-m2-seal.yml', 'scripts/v12-m2-acceptance.mjs'];
    const r = await ctx.run('git', args);
    return { ok: r.status === 0, exitCode: r.status, output: r.output, command: `git ${args.join(' ')}`, detail: r.status === 0 ? 'no diff' : r.stdout.slice(0, 2000) };
  }),
  builtin('M2 boundary: acceptance / benchmark-host are dispatch-only and pinned', async (ctx) => {
    const doc = await ctx.loadYaml(ctx.readText(join(ROOT, '.github', 'workflows', 'v12-m2-acceptance.yml')));
    const triggers = doc?.on ?? doc?.true ?? {};
    const problems = [];
    if (!triggers || !Object.hasOwn(triggers, 'workflow_dispatch')) problems.push('workflow_dispatch trigger missing');
    for (const id of ['acceptance', 'benchmark-host']) {
      const job = doc?.jobs?.[id];
      if (!job) {
        problems.push(`${id}: job missing`);
        continue;
      }
      if (collapse(job.if) !== "${{ github.event_name == 'workflow_dispatch' }}") problems.push(`${id}: if = ${collapse(job.if)}`);
      const checkouts = (job.steps ?? []).filter((step) => String(step?.uses ?? '').startsWith('actions/checkout@'));
      if (checkouts.length === 0 || !checkouts.every((step) => step?.with?.ref === M2_PIN)) problems.push(`${id}: checkout not pinned to ${M2_PIN}`);
    }
    return { ok: problems.length === 0, detail: problems.length ? problems.join('\n') : `dispatch-only; checkout ${M2_PIN}` };
  }),
];

// ---------------------------------------------------------------- V4-20
const row = (id, steps, legs = []) => Object.freeze({ id, steps, legs });

/** V3 rerun matrix (w3 §4 spec 2), executed command by command on this host. */
export const V3_MATRIX = Object.freeze([
  row('V3-01', [studio('v11_m2_workflow_integration')]),
  row('V3-02', [kernel('v12_m3_dual_host_parity')]),
  row('V3-03', [kernel('v12_m3_standard_fold')]),
  row('V3-04', [kernel('v12_m3_recover_resume', 'v12_m3_session_binding'), studio('v12_m3_real_process_kill')], ['Linux', 'macOS']),
  row('V3-05', [cargo('-p', 'arr-sandbox', '--test', 'red_team')], ['macOS / Linux testbed']),
  row('V3-06', [studio('v12_m3_sandbox_assembly', 'v12_m3_sandbox_rt')]),
  row('V3-07', [serial(kernel('v12_m3_seat_switch_latency'))], ['M2 / L2']),
  row('V3-08', [kernel('v12_m3_quota_scope', 'v12_m3_quota_cooldown_admission')]),
  row('V3-09', [kernel('v12_m3_pricing_and_budget_v2')]),
  row('V3-10', [kernel('v12_m3_strictify_golden', 'v12_m3_schema_parse_compat', 'v12_m3_output_schema_argv', 'v12_m3_output_schema_setter')]),
  row('V3-11', [studio('v12_m3_trace_legacy_replay'), HYGIENE, SECRETS]),
  row('V3-12', [HYGIENE, DEPS]),
  row('V3-13', [kernel('v12_m3_budget_unlimited_this_run', 'v12_m3_budget_v2_authority')]),
  row('V3-14', [kernel('v12_m3_decisions_rebuild_preserves_shape', 'v12_m3_companion_projection', 'v12_m3_capacity_decisions')]),
  row('V3-15', [kernel('v12_m3_event_entrypoints')]),
  row('V3-16', [kernel('v12_m3_migration_multigen', 'v12_m3_recovery_diverged', 'v12_m3_host_selection')]),
  // The sidecar test is `harness = false`: it prints no libtest summary, only the exit code counts.
  row('V3-17', [kernel('v12_m3_cnp_sandbox', 'v12_m3_remote_ticket_chain'), kernel('v12_m3_transport_sidecar')], ['M2 / L2']),
  row('FE', [npx('vitest', 'run', '--pool=vmThreads', '--maxWorkers=4'), COMPANION_TEST, SCRIPT_TESTS]),
]);

/** Legs this host cannot execute and the carried M3 items: booked, never counted. */
export const V3_BOOKED = Object.freeze([
  { ref: 'V3-04', leg: 'Linux', status: 'pending-device', note: 'M3 carried item #10' },
  { ref: 'V3-04', leg: 'macOS', status: 'deferred-g4-4' },
  { ref: 'V3-05', leg: 'macOS / Linux testbed', status: 'deferred-g4-4' },
  { ref: 'V3-07', leg: 'M2 / L2', status: 'deferred-g4-4' },
  { ref: 'V3-17', leg: 'M2 / L2', status: 'deferred-g4-4' },
  { ref: 'M3 #08', leg: 'phone', status: 'pending-device' },
  { ref: 'M3 #09', leg: 'phone', status: 'pending-device' },
  { ref: 'M3 #10', leg: 'Linux testbed', status: 'pending-device' },
  { ref: 'M3 #11', leg: 'remote CI, two consecutive green runs', status: 'pending-remote' },
].map(Object.freeze));

// ---------------------------------------------------------------- mapping (w3 §6)
const local = (id, title, steps, extra = {}) => Object.freeze({ id, title, kind: 'local', steps, ...extra });
const booked = (id, status, title, note) => Object.freeze({ id, title, kind: 'booked', status, note, steps: [] });

export const ITEMS = Object.freeze([
  local('V4-01', 'K1: contract notice, pair bisection, mediation, sealed evidence', [kernel('v12_m4_k1_end_to_end')]),
  local('V4-02', 'Merge-queue bisection properties', [kernel('v12_m4_bisect_property')]),
  local('V4-03', 'Batch apply', [kernel('v12_m4_batch_apply')]),
  local('V4-04', 'Evidence bundle', [kernel('v12_m4_evidence_bundle')]),
  local('V4-05', 'Feature switches; report and export stay off (kernel, PWA, desktop)', [
    kernel('v12_m4_feature_settings', 'v12_m4_evidence_bundle', 'v12_m4_race_report'),
    COMPANION_TEST,
    npx('vitest', 'run', 'src/modules', '--pool=vmThreads'),
  ]),
  local('V4-06', 'Contract indexer and contract bus', [cargo('-p', 'arr-mod-contracts'), kernel('v12_m4_contract_bus')]),
  local('V4-07', 'Race launch and schedules', [kernel('v12_m4_race_launch', 'v12_m4_race_schedule', 'v12_m2_methods')]),
  local('V4-08', 'Three-seat race end to end', [
    { ...kernel('v12_m4_race_report'), require: /test three_seat_race_end_to_end \.\.\. ok/ },
  ]),
  local('V4-09', 'Race adversarial suites', [serial(kernel('v12_m4_race_adversarial'))]),
  local('V4-10', 'Route learning', [kernel('v12_m4_route_learning')]),
  local('V4-11', 'Memory capture', [cargo('-p', 'arr-mod-memory'), kernel('v12_m4_memory_capture')]),
  local('V4-12', 'Hard check and ast-grep (the sandbox_unsupported branch counts where no backend exists)', [
    cargo('--manifest-path', 'src-tauri/Cargo.toml', '--test', 'v12_m4_hard_check'),
    kernel('v12_m4_ast_grep_check'),
  ]),
  local('V4-13', 'Memory rules', [kernel('v12_m4_memory_rules')]),
  local('V4-14', 'API version gate and single-write events', [kernel('v12_m4_api_version_gate'), cargo('-p', 'arr-kernel', 'single_write')]),
  local('V4-15', 'Migration 0014', [kernel('v12_m4_migration_0014')]),
  local('V4-16a', 'Companion gate set, dependency baseline and bundle budget', M03_GATES),
  booked('V4-16b', 'pending-remote', 'Android remote job', 'companion-android.yml has not run on the remote runner yet'),
  booked('V4-16c', 'pending-signing', 'Release signing', 'assembleRelease + apksigner + assetlinks.json need the release key'),
  booked('V4-16d', 'pending-device', 'Physical device acceptance', 'AND-01..AND-10 on a physical phone'),
  local('V4-17', 'Release cleanroom check (local level)', [cleanroom]),
  booked('V4-18', 'deferred-g4-4', 'Milestone M4 gate promotion', 'Re-checked by G4-4 step 3 on the promotion merge commit'),
  local('V4-19', 'Rename regressions and M2 maintenance boundary', V4_19),
  local('V4-20', 'V3 rerun matrix, executed directly', [], { matrix: true }),
]);
const ITEM_IDS = new Set(ITEMS.map((item) => item.id));

// ---------------------------------------------------------------- execution
function defaultExec(cmd, args, { cwd = ROOT, env: extraEnv } = {}) {
  const env = { ...process.env, ...extraEnv, CARGO_TERM_COLOR: 'never', NO_COLOR: '1', FORCE_COLOR: '0' };
  let program = cmd === 'node' ? process.execPath : cmd;
  let argv = args;
  if (process.platform === 'win32' && (cmd === 'npm' || cmd === 'npx')) {
    // npm.cmd / npx.cmd cannot be spawned directly; route them through cmd.exe.
    argv = ['/d', '/s', '/c', cmd, ...args];
    program = process.env.ComSpec || 'cmd.exe';
  }
  const r = spawnSync(program, argv, { cwd, env, encoding: 'utf8', maxBuffer: 1 << 30, windowsHide: true });
  return {
    status: r.status ?? (r.error ? 127 : 1),
    stdout: r.stdout ?? '',
    stderr: `${r.stderr ?? ''}${r.error ? `\n${r.error.message}` : ''}`,
  };
}

async function defaultLoadYaml(text) {
  const { load } = await import('js-yaml');
  return load(text);
}

export function defaults(deps = {}) {
  return {
    exec: defaultExec,
    readText: (path) => readFileSync(path, 'utf8'),
    listDir: (path) => readdirSync(path),
    writeText: (path, text) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    },
    loadYaml: defaultLoadYaml,
    now: () => Date.now(),
    log: (line) => process.stderr.write(`${line}\n`),
    out: (line) => process.stdout.write(`${line}\n`),
    ...deps,
  };
}

const display = (cmd, args) => [cmd, ...args].join(' ');

// The report never names the promotion card (Z4-9); scrub any echo of it from captured output.
const scrub = (text) => text.replace(/\b(?:M4-)?D01\b/g, '[promotion card]');

function excerpt(output, lines = 15) {
  const tail = output.split(/\r?\n/).map((line) => line.trimEnd()).filter(Boolean).slice(-lines).join('\n');
  return scrub(tail.length > 4000 ? tail.slice(-4000) : tail);
}

/** Sum of every libtest summary line in `output` (null when there is none, e.g. harness = false). */
export function testCounts(output) {
  const counts = { suites: 0, passed: 0, failed: 0, ignored: 0, filtered: 0 };
  const re = /test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored; \d+ measured; (\d+) filtered out/g;
  for (const m of output.matchAll(re)) {
    counts.suites += 1;
    counts.passed += Number(m[1]);
    counts.failed += Number(m[2]);
    counts.ignored += Number(m[3]);
    counts.filtered += Number(m[4]);
  }
  return counts.suites ? counts : null;
}

function context(options, deps) {
  const memo = new Map();
  let logIndex = 0;
  // Identical commands run once per invocation (e.g. hygiene in V3-11 / V3-12); `fresh` bypasses the memo.
  // `env` adds child-process variables; it is part of the memo key so it never reuses a run without it.
  const run = async (cmd, args, { fresh = false, env } = {}) => {
    const key = JSON.stringify([cmd, args, env ?? null]);
    if (!fresh && memo.has(key)) return { ...memo.get(key), reused: true };
    const started = deps.now();
    const r = await deps.exec(cmd, args, env ? { cwd: ROOT, env } : { cwd: ROOT });
    const output = `${r.stdout ?? ''}${r.stderr ? `\n${r.stderr}` : ''}`;
    const result = { status: r.status, stdout: r.stdout ?? '', output, durationMs: Math.max(0, deps.now() - started) };
    if (options.logDir) {
      logIndex += 1;
      deps.writeText(resolve(options.logDir, `${String(logIndex).padStart(3, '0')}-${cmd}.log`), `$ ${display(cmd, args)}\n${output}`);
    }
    if (!fresh) memo.set(key, result);
    return { ...result, reused: false };
  };
  return { options, run, readText: deps.readText, listDir: deps.listDir, loadYaml: deps.loadYaml, log: deps.log };
}

async function runBuiltin(step, ctx) {
  ctx.log(`${TAG}   * ${step.name}`);
  let r;
  try {
    r = await step.builtin(ctx);
  } catch (err) {
    r = { ok: false, detail: `error: ${err?.message ?? err}` };
  }
  return {
    name: step.name,
    command: r.command ?? null,
    ok: Boolean(r.ok),
    exitCode: r.exitCode ?? null,
    outputSha256: r.output ? sha256(r.output) : null,
    tests: r.output ? testCounts(r.output) : null,
    detail: scrub(String(r.detail ?? '')),
    excerpt: r.output ? excerpt(r.output) : null,
  };
}

async function runStep(step, ctx) {
  let resolved = step;
  if (step.expand) {
    try {
      resolved = step.expand(ctx);
    } catch (err) {
      // A step whose command cannot be resolved fails closed; nothing is run for it.
      const name = step.name ?? step.label ?? 'expanded step';
      ctx.log(`${TAG}   ! ${name}`);
      return { name, command: null, ok: false, exitCode: null, detail: scrub(`error: ${err?.message ?? err}`), excerpt: null };
    }
  }
  if (resolved.builtin) return runBuiltin(resolved, ctx);
  const command = display(resolved.cmd, resolved.args);
  ctx.log(`${TAG}   $ ${command}`);
  const r = await ctx.run(resolved.cmd, resolved.args, { env: resolved.env });
  const problems = [];
  if (r.status !== 0) problems.push(`exit ${r.status}`);
  if (/test result: FAILED/.test(r.output)) problems.push('test result: FAILED');
  if (resolved.require && !resolved.require.test(r.output)) problems.push(`missing ${resolved.require.source.replaceAll('\\', '')}`);
  return {
    name: step.name ?? command,
    command,
    ok: problems.length === 0,
    exitCode: r.status,
    durationMs: r.durationMs,
    reused: r.reused,
    outputBytes: Buffer.byteLength(r.output),
    outputSha256: sha256(r.output),
    tests: testCounts(r.output),
    detail: problems.join('; ') || null,
    excerpt: excerpt(r.output),
  };
}

async function runSteps(steps, ctx) {
  const results = [];
  for (const step of steps) results.push(await runStep(step, ctx));
  return results;
}

async function runItem(item, ctx) {
  if (item.kind === 'booked') {
    return { id: item.id, title: item.title, status: item.status, counted: false, note: item.note, steps: [] };
  }
  ctx.log(`${TAG} ${item.id} ${item.title}`);
  if (item.matrix) {
    const rows = [];
    for (const entry of V3_MATRIX) {
      const steps = await runSteps(entry.steps, ctx);
      rows.push({ id: entry.id, status: steps.every((s) => s.ok) ? 'pass' : 'fail', offHostLegs: entry.legs, steps });
    }
    return {
      id: item.id,
      title: item.title,
      status: rows.every((r) => r.status === 'pass') ? 'pass' : 'fail',
      counted: true,
      steps: [],
      matrix: { rows, deferredOrPending: V3_BOOKED },
    };
  }
  const steps = await runSteps(item.steps, ctx);
  const ok = steps.length > 0 && steps.every((s) => s.ok);
  return { id: item.id, title: item.title, status: ok ? 'pass' : 'fail', counted: true, steps };
}

/** Run the selected items and return the report object (all I/O goes through `deps`). */
export async function runAcceptance(options = {}, deps = {}) {
  const d = defaults(deps);
  const opts = { only: [], publicDocs: 'exclude', logDir: null, ...options };
  const ctx = context(opts, d);
  const selected = opts.only.length ? ITEMS.filter((item) => opts.only.includes(item.id)) : ITEMS;
  const head = await ctx.run('git', ['rev-parse', 'HEAD']);
  const items = [];
  for (const item of selected) {
    const result = await runItem(item, ctx);
    d.log(`${TAG} ${result.id} ${result.status}`);
    items.push(result);
  }
  const summary = Object.fromEntries(STATUSES.map((status) => [status, 0]));
  for (const item of items) summary[item.status] += 1;
  summary.local = items.filter((item) => item.counted).length;
  summary.exitCode = summary.fail > 0 ? 1 : 0;
  return {
    schema: SCHEMA,
    generatedAt: new Date(d.now()).toISOString(),
    commit: head.status === 0 ? head.stdout.trim() : null,
    host: { platform: process.platform, arch: process.arch, node: process.version },
    publicDocs: opts.publicDocs,
    selected: selected.map((item) => item.id),
    summary,
    items,
  };
}

export function parseCli(argv) {
  const opts = { only: [], json: null, logDir: null, publicDocs: 'exclude', help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) throw new Error(`${arg} needs a value`);
      i += 1;
      return next;
    };
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--only') opts.only.push(...value().split(',').map((id) => id.trim()).filter(Boolean));
    else if (arg === '--json') opts.json = value();
    else if (arg === '--log-dir') opts.logDir = value();
    else if (arg === '--public-docs') {
      opts.publicDocs = value();
      if (!['exclude', 'clean'].includes(opts.publicDocs)) throw new Error('--public-docs expects exclude|clean');
    } else throw new Error(`unknown argument ${arg}`);
  }
  for (const id of opts.only) {
    if (!ITEM_IDS.has(id)) throw new Error(`unknown item ${id}`);
  }
  return opts;
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const d = defaults(deps);
  let options;
  try {
    options = parseCli(argv);
  } catch (err) {
    d.log(`${TAG} ${err.message}`);
    d.log(USAGE);
    return 2;
  }
  if (options.help) {
    d.out(USAGE);
    return 0;
  }
  const report = await runAcceptance(options, d);
  if (options.json) d.writeText(resolve(process.cwd(), options.json), `${JSON.stringify(report, null, 2)}\n`);
  d.out(`${TAG} commit ${report.commit ?? 'unknown'}`);
  for (const item of report.items) d.out(`${item.id.padEnd(7)} ${item.status}`);
  const s = report.summary;
  d.out(`${TAG} local ${s.local}: pass ${s.pass}, fail ${s.fail}; booked: pending-remote ${s['pending-remote']}, `
    + `pending-signing ${s['pending-signing']}, pending-device ${s['pending-device']}, deferred-g4-4 ${s['deferred-g4-4']}`);
  return s.exitCode;
}

export const isBooked = (status) => BOOKED.has(status);

const invoked = import.meta.main ?? (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url));
if (invoked) process.exitCode = await main();
