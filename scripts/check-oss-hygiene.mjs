#!/usr/bin/env node
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { extname, join, posix, relative, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs, TextDecoder } from 'node:util';

const FORBIDDEN = new RegExp(
  [
    /sync-console|SyncConsole|syncConsole|sync_console|SYNC_CONSOLE/,
    /mac-bridge|MacBridge|macBridge|mac_bridge|MAC_BRIDGE|bridgeNode|bridge_node|bridgeAgent/,
    // X-30: no trailing \b, so compounds of the retired confirmation names (component and error code) match too.
    /\b(?:BridgeConfirm|BridgeConfirmation|BRIDGE_CONFIRM)\w*/,
    /\b(BridgeProjectUnmapped|BRIDGE_PROJECT_UNMAPPED|BridgeTaskFailed|BRIDGE_TASK_FAILED)\b/,
    /confirmNewRemoteTask|confirm_new_remote_task|ConfirmNewRemoteTask|CONFIRM_NEW_REMOTE_TASK/,
    /bridge_task_|bridgeTask|legacy_sync_pause|legacySyncPause|LegacySyncPause|LEGACY_SYNC_PAUSE/,
    // X-30 (M1-UD-11 / M1-UD-12): names retired by the Remote* / RemoteJob* rename, in every casing.
    /\b(?:Bridge[A-Z]|bridge[A-Z]|BRIDGE_[A-Z0-9])\w*|\bbridge_(?:iso|project)\w*|\bbridge-(?:iso|offline)\b/,
    /\b(?:RemoteTask|remoteTask|remote_task|REMOTE_TASK)\w*/,
    /\bU-01\b|LocalAnthropicForbidden|LOCAL_ANTHROPIC_FORBIDDEN|allow_local_anthropic|allowLocalAnthropic|AllowLocalAnthropic|ALLOW_LOCAL_ANTHROPIC/,
    /\bmac-[12]\b|\blocal-win\b|\b(D-06|P-13|M3-PROBE-02|Q-M3-01)\b/,
    /127\.0\.0\.1:18765|[A-Za-z]:(?:\\{1,2}|\/)[Uu]sers(?:\\{1,2}|\/)[0-9]+/,
  ]
    .map((rule) => rule.source)
    .join('|'),
  'g',
);

const SCAN_ROOTS = [
  'Cargo.toml',
  'package.json',
  'crates',
  'src',
  'src-tauri',
  'config',
  'tools',
  'scripts',
  '.github',
  'companion',
  'companion-shell',
  'relay',
  'index.html',
  'catalog',
  'guides',
  'sidecars',
  'CONTRIBUTING.md',
  'CLA.md',
  'TRADEMARK.md',
  'NOTICE',
  'LICENSE',
  // Count historical documentation against its UD-12 exemption, not as production code.
  'docs',
];
const SKIP_DIRS = new Set(['.git', 'target', 'node_modules', 'dist']);
const ANDROID_GENERATED = new Set([
  'build', '.gradle', '.kotlin', '.cxx', 'app/build', 'app/src/main/assets/public',
  'capacitor-cordova-android-plugins',
].map((path) => `companion-shell/android/${path}`));
const BINARY_EXTENSIONS = new Set(['.gif', '.icns', '.ico', '.jpeg', '.jpg', '.png', '.webp']);
const STAGED_SIDECAR = /^src-tauri\/binaries\/(?:kordox-ctx-mcp-(?:[a-z0-9_]+-){2,3}[a-z0-9_]+(?:\.exe)?|ast-grep-(?:x86_64-pc-windows-msvc\.exe|aarch64-apple-darwin|x86_64-unknown-linux-gnu))$/u;
const ALLOWLIST = 'scripts/oss-hygiene.allowlist.json';
const UTF8 = new TextDecoder('utf-8', { fatal: true });
const slash = (path) => path.replaceAll('\\', '/');
const ANDROID_CODE_PATHS = new Set(['android-shell', 'common', 'types'].map((name) => 'companion/src/platform/' + name + '.ts'));

export function scanText(path, content) {
  const hits = [];
  for (const [index, line] of content.replace(/^\uFEFF/, '').split(/\r?\n/).entries()) {
    for (const match of line.matchAll(FORBIDDEN)) {
      // This is a current Android error code; historical Rust aliases are still scanned.
      if (match[0] === 'BRIDGE_UNAVAILABLE' && ANDROID_CODE_PATHS.has(path)) continue;
      hits.push({ path, line: index + 1, column: match.index + 1, match: match[0] });
    }
  }
  return hits;
}

function* filesAt(root, path) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return;
  if (info.isDirectory()) {
    if (ANDROID_GENERATED.has(slash(relative(root, path)))) return;
    for (const name of readdirSync(path).sort()) {
      if (!SKIP_DIRS.has(name)) yield* filesAt(root, join(path, name));
    }
  } else if (info.isFile()) {
    yield [slash(relative(root, path)), path];
  }
}

function readText(path) {
  const bytes = readFileSync(path);
  if (bytes.includes(0)) return { reason: 'NUL byte' };
  try {
    return { content: UTF8.decode(bytes) };
  } catch (error) {
    if (error.code !== 'ERR_ENCODING_INVALID_ENCODED_DATA') throw error;
    return { reason: 'invalid UTF-8' };
  }
}

function milestoneNumber(value) {
  return typeof value === 'string' && /^M\d+$/.test(value) ? Number(value.slice(1)) : NaN;
}

function expired(expires, today, milestone) {
  if (expires === 'never') return false;
  const deadline = milestoneNumber(expires);
  if (Number.isSafeInteger(deadline)) return milestone >= deadline;
  if (typeof expires === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(expires)) {
    const date = new Date(expires);
    if (!Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === expires) {
      return expires < today;
    }
  }
  throw new Error(
    `Invalid expires value: ${JSON.stringify(expires)} (expected never, YYYY-MM-DD or M<n>)`,
  );
}

function loadAllowlist(root, today, milestone) {
  const entries = JSON.parse(readFileSync(join(root, ALLOWLIST), 'utf8').replace(/^\uFEFF/, ''));
  if (!Array.isArray(entries)) throw new Error(`${ALLOWLIST} must contain an array`);

  const seen = new Set();
  return entries.map((entry, index) => {
    if (
      typeof entry?.path_glob !== 'string' ||
      !entry.path_glob.trim() ||
      typeof entry.reason !== 'string' ||
      !entry.reason.trim()
    ) {
      throw new Error(`${ALLOWLIST} entry ${index + 1} requires a nonempty path_glob and reason`);
    }
    const path_glob = slash(entry.path_glob);
    if (seen.has(path_glob)) throw new Error(`Duplicate allowlist glob: ${path_glob}`);
    seen.add(path_glob);
    return { ...entry, path_glob, expired: expired(entry.expires, today, milestone), hits: 0 };
  });
}

function audit(root, milestone) {
  const today = new Date().toISOString().slice(0, 10);
  const allowlist = loadAllowlist(root, today, milestone);
  const hits = [];
  const skipped = [];
  const paths = [...SCAN_ROOTS, ...readdirSync(root).filter((name) => /^README.*\.md$/.test(name))];
  for (const path of paths.sort()) {
    for (const [name, fullPath] of filesAt(root, join(root, path))) {
      const { content, reason } = readText(fullPath);
      if (reason) {
        // This walk also sees Git-ignored build outputs. Do not exempt text or other files here.
        if (reason === 'NUL byte' && STAGED_SIDECAR.test(name)) continue;
        if (!BINARY_EXTENSIONS.has(extname(name).toLowerCase())) skipped.push({ path: name, reason });
        continue;
      }
      const matches = scanText(name, content);
      if (!matches.length) continue;
      const entries = allowlist.filter((entry) => posix.matchesGlob(name, entry.path_glob));
      for (const entry of entries) entry.hits += matches.length;
      const allowed = entries.some((entry) => !entry.expired);
      for (const hit of matches) hits.push({ ...hit, allowed });
    }
  }

  const violations = hits.filter((hit) => !hit.allowed);
  return {
    hits,
    allowlist,
    skipped,
    summary: {
      hits: hits.length,
      files: new Set(hits.map((hit) => hit.path)).size,
      violations: violations.length,
      violatingFiles: new Set(violations.map((hit) => hit.path)).size,
      expired: allowlist.filter((entry) => entry.expired).length,
      stale: allowlist.filter((entry) => entry.hits === 0).length,
      skipped: skipped.length,
    },
  };
}

function main() {
  const { values } = parseArgs({
    options: {
      root: { type: 'string', default: fileURLToPath(new URL('..', import.meta.url)) },
      milestone: { type: 'string', default: 'M0' },
      json: { type: 'boolean' },
    },
  });
  const milestone = milestoneNumber(values.milestone);
  if (!Number.isSafeInteger(milestone)) throw new Error('--milestone must be M<n>');
  const result = audit(resolve(values.root), milestone);
  const { hits, allowlist, skipped, summary } = result;
  if (values.json) {
    console.log(JSON.stringify(result));
  } else {
    for (const hit of hits) {
      if (!hit.allowed) console.log(`${hit.path}:${hit.line}:${hit.column}: ${hit.match}`);
    }
    for (const entry of allowlist) {
      if (entry.expired) {
        console.log(`Expired allowlist entry: ${entry.path_glob} (${entry.expires})`);
      }
      if (!entry.hits) console.log(`Stale allowlist entry (zero hits): ${entry.path_glob}`);
    }
    for (const { path, reason } of skipped) console.log(`Skipped ${path}: ${reason}`);
    console.log(
      `OSS hygiene: ${summary.hits} hits in ${summary.files} files; ` +
      `${summary.violations} unallowlisted hits in ${summary.violatingFiles} files; ` +
      `${summary.expired} expired and ${summary.stale} stale allowlist entries; ` +
      `${summary.skipped} skipped files without known binary extensions.`,
    );
  }
  process.exitCode = Number(
    summary.violations > 0 || summary.expired > 0 || summary.stale > 0 || summary.skipped > 0,
  );
}

const entry = process.argv[1];
const isMain = import.meta.main ?? (
  entry !== undefined && existsSync(entry) &&
  realpathSync.native(entry) === realpathSync.native(fileURLToPath(import.meta.url))
);
if (isMain) {
  try {
    main();
  } catch (error) {
    console.error(`OSS hygiene: ${error.message}`);
    process.exitCode = 1;
  }
}
