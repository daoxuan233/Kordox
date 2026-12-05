[CmdletBinding()]
param(
    [string]$DbPath = "$env:APPDATA/com.arrangement.studio/arrangement.db",
    [string]$ProjectRoot,
    [string]$ConfigPath
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (!$ConfigPath) { $ConfigPath = Join-Path $root 'config/model-aliases.json' }

$DbPath = (Resolve-Path -LiteralPath $DbPath).Path
$ConfigPath = (Resolve-Path -LiteralPath $ConfigPath).Path

$options = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((@{
    root = $root
    db = $DbPath
    project = $ProjectRoot
} | ConvertTo-Json -Compress)))

@'
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { root, db, project } = JSON.parse(Buffer.from(process.argv[2], 'base64'));
function fail(msg) { console.error('M4 VIOLATION: ' + msg); process.exitCode = 1; }

// 1. Version 1.0.0 parity across package.json, Cargo.toml, tauri.conf.json
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const tauri = JSON.parse(fs.readFileSync(path.join(root, 'src-tauri/tauri.conf.json'), 'utf8'));
const cargoToml = fs.readFileSync(path.join(root, 'src-tauri/Cargo.toml'), 'utf8');
const caps = JSON.parse(fs.readFileSync(path.join(root, 'src-tauri/capabilities/default.json'), 'utf8'));

if (pkg.version !== '1.0.0') fail('package.json version must be 1.0.0, got ' + pkg.version);
if (tauri.version !== '1.0.0') fail('tauri.conf.json version must be 1.0.0, got ' + tauri.version);
if (tauri.bundle?.windows?.wix?.version !== '1.0.0.0') fail('wix.version must be 1.0.0.0');
if (!/^version\s*=\s*"1\.0\.0"$/m.test(cargoToml)) fail('src-tauri/Cargo.toml version must be 1.0.0');
if (!Array.isArray(caps.permissions) || !caps.permissions.includes('dialog:allow-save') || !caps.permissions.includes('dialog:allow-open')) {
  fail('capabilities/default.json must allow both dialog:allow-open and dialog:allow-save');
}

// 2. C-14 check: zero '--confirm' flag leaks anywhere in production frontend UI source
function walk(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === '__tests__' || ent.name === 'mock') continue;
      walk(full, out);
    } else if (/\.(ts|tsx)$/.test(ent.name) && !ent.name.endsWith('.test.ts') && !ent.name.endsWith('.test.tsx')) {
      out.push(full);
    }
  }
  return out;
}
const uiFiles = walk(path.join(root, 'src'));
const confirmFlagHits = [];
for (const file of uiFiles) {
  const raw = fs.readFileSync(file, 'utf8');
  if (file.endsWith(path.join('common', 'confirmationCopy.ts'))) continue;
  if (file.endsWith(path.join('chat', 'DecisionCard.tsx'))) continue;
  // Strip block and line comments; allow the regex guard in isBlockedBridgeActionLabel (orchMeta.ts).
  const codeOnly = raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split(/\r?\n/)
    .filter((line) => !/^\s*\/\//.test(line) && !/isBlockedBridgeActionLabel|\/--confirm/.test(line))
    .join('\n');
  if (/--confirm/.test(codeOnly)) confirmFlagHits.push(path.relative(root, file));
}
if (confirmFlagHits.length) fail('C-14 UI --confirm string leak in: ' + confirmFlagHits.join(', '));

// 3. M4 SQLite schema & integrity verification
const conn = new DatabaseSync(db, { readOnly: true, timeout: 5000 });
try {
  conn.exec('BEGIN');
  const integrity = conn.prepare('PRAGMA integrity_check').all();
  const foreignKeys = conn.prepare('PRAGMA foreign_key_check').all().length;
  if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok') fail('SQLite integrity_check failed');
  if (foreignKeys) fail('foreign_key_check rows=' + foreignKeys);

  const expectedTables = ['project_worktrees', 'sandbox_merges', 'audit_logs', 'orchestration_runs', 'decisions'];
  for (const tbl of expectedTables) {
    const exists = conn.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name=?").get(tbl).n;
    if (exists !== 1) fail('Missing table: ' + tbl);
  }
  const worktrees = conn.prepare('SELECT count(*) AS n FROM project_worktrees').get().n;
  const merges = conn.prepare('SELECT count(*) AS n FROM sandbox_merges').get().n;
  const audits = conn.prepare('SELECT count(*) AS n FROM audit_logs').get().n;
  console.log(`M4_AUDIT_OK version=1.0.0 foreign_keys=${foreignKeys} ui_files=${uiFiles.length} confirm_leaks=${confirmFlagHits.length} worktrees=${worktrees} merges=${merges} audits=${audits}`);
  conn.exec('COMMIT');
} finally {
  conn.close();
}
'@ | node - $options

exit $LASTEXITCODE
