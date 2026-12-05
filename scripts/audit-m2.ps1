[CmdletBinding()]
param(
    [string]$DbPath = "$env:APPDATA/com.arrangement.studio/arrangement.db",
    [string]$ProjectRoot,
    [string]$ConfigPath,
    [string]$ProjectStampPath,
    [switch]$SnapshotOnly
)

$ErrorActionPreference = 'Stop'
if (!$ConfigPath) { $ConfigPath = Join-Path $PSScriptRoot '../config/model-aliases.json' }
if (($SnapshotOnly -and (!$ProjectRoot -or !$ProjectStampPath)) -or ($ProjectStampPath -and !$ProjectRoot)) {
    throw 'A project stamp requires -ProjectRoot; -SnapshotOnly also requires -ProjectStampPath.'
}

$failed = $false
if (!$SnapshotOnly) {
    $DbPath = (Resolve-Path -LiteralPath $DbPath).Path
    & "$PSScriptRoot/audit-u01.ps1" -DbPath $DbPath -ConfigPath $ConfigPath
    $failed = $LASTEXITCODE -ne 0
}

# Convert arguments to explicit strings so Windows PowerShell 5.1 cannot drop
# empty positional arguments when passing them to Node.
$argsJson = @{ db = $DbPath; project = $ProjectRoot; stamp = $ProjectStampPath; snapshot = [bool]$SnapshotOnly } |
    ConvertTo-Json -Compress
$options = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($argsJson))
@'
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {execFileSync} = require('node:child_process');
const {DatabaseSync} = require('node:sqlite');
const {db, project, stamp, snapshot} = JSON.parse(Buffer.from(process.argv[2], 'base64'));
function fail(message) { console.error('M2 VIOLATION: ' + message); process.exitCode = 1; }
const key = p => path.normalize(p.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')).toLowerCase();
const digest = data => createHash('sha256').update(data).digest('hex');

if (project) {
  const root = fs.realpathSync.native(project);
  const git = (...args) => execFileSync('git', ['--no-optional-locks', '-C', root, ...args]);
  if (key(git('rev-parse', '--show-toplevel').toString().trim()) !== key(root))
    throw Error('-ProjectRoot must be the root of the registered Git working tree.');
  if (stamp) {
    const absolute = path.resolve(stamp);
    const stampPath = path.join(fs.realpathSync.native(path.dirname(absolute)), path.basename(absolute));
    const relative = path.relative(key(root), key(stampPath));
    if (!relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)))
      throw Error('Store the project stamp outside the registered working tree.');
  }
  const status = git('status', '--porcelain=v1', '-z', '--untracked-files=all');
  if (status.length) fail('registered project git status is not clean');
  const tree = createHash('sha256');
  let entries = 0;
  function scan(dir, relative = '') {
    for (const name of fs.readdirSync(dir).sort()) {
      if (!relative && name.toLowerCase() === '.git') continue; // Isolation refs are allowed.
      const full = path.join(dir, name);
      const rel = relative + name;
      const stat = fs.lstatSync(full);
      let entry;
      if (stat.isSymbolicLink()) entry = ['link', fs.readlinkSync(full)];
      else if (stat.isDirectory()) entry = ['dir'];
      else if (stat.isFile()) entry = ['file', digest(fs.readFileSync(full))];
      else throw Error('Unsupported filesystem entry: ' + rel);
      tree.update(JSON.stringify([rel, ...entry]) + '\n');
      entries++;
      if (stat.isDirectory()) scan(full, rel + '/');
    }
  }
  scan(root);
  const index = git('rev-parse', '--path-format=absolute', '--git-path', 'index').toString().trim();
  const record = {
    root, entries, treeSha256: tree.digest('hex'),
    gitStatusSha256: digest(status),
    head: git('rev-parse', 'HEAD').toString().trim(),
    branch: git('symbolic-ref', '--quiet', 'HEAD').toString().trim(),
    indexSha256: fs.existsSync(index) ? digest(fs.readFileSync(index)) : null,
  };
  if (snapshot && !process.exitCode)
    fs.writeFileSync(stamp, JSON.stringify(record, null, 2) + '\n', {flag: 'wx'});
  if (!snapshot && stamp) {
    const before = JSON.parse(fs.readFileSync(stamp, 'utf8'));
    for (const [field, value] of Object.entries(record))
      if (before[field] !== value) fail('project before/after mismatch: ' + field);
  }
  console.log('PROJECT_STAMP ' + JSON.stringify(record));
  console.log('PROJECT_COMPARE=' + (stamp && !snapshot ? (process.exitCode ? 'FAIL' : 'PASS') : 'NOT_REQUESTED'));
}

if (!snapshot) {
  const conn = new DatabaseSync(db, {readOnly: true, timeout: 5000});
  try {
    conn.exec('BEGIN');
    const count = sql => conn.prepare(sql).get().n;
    const tables = {
      orchestration_runs: "state IS NULL OR state NOT IN ('planning','assign_tasks','execution','awaiting_decision','reporting','completed','failed','cancelled')",
      orchestration_steps: "state IS NULL OR state NOT IN ('pending','running','done','failed','skipped','cancelled')",
      decisions: "state IS NULL OR state NOT IN ('pending','resolved','superseded')",
      sandbox_outputs: "change_kind IS NULL OR change_kind NOT IN ('added','modified','deleted')",
      task_cards: "exec_state IS NULL OR exec_state NOT IN ('pending','running','reviewing','passed','fused','accepted','failed','cancelled','not_run')",
      review_rounds: "gate IS NULL OR gate NOT IN ('r1','r2','r3')",
      span_usage: "origin IS NULL OR origin NOT IN ('parser','m1_tool_event')",
      bridge_isolation_refs: "state IS NULL OR state NOT IN ('held','released','gc_deleted','kept_uncertain','kept_unknown','kept_moved')",
    };
    const integrity = conn.prepare('PRAGMA integrity_check').all();
    const foreignKeys = conn.prepare('PRAGMA foreign_key_check').all().length;
    if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok') fail('SQLite integrity_check failed');
    if (foreignKeys) fail('foreign_key_check rows=' + foreignKeys);
    let illegal = 0;
    for (const [table, where] of Object.entries(tables)) {
      const rows = count('SELECT count(*) AS n FROM ' + table);
      const invalid = count('SELECT count(*) AS n FROM ' + table + ' WHERE ' + where);
      illegal += invalid;
      console.log('TABLE ' + table + ' rows=' + rows + ' illegal=' + invalid);
    }
    if (illegal) fail('M2 illegal state rows=' + illegal);
    const dbProjects = conn.prepare('SELECT root_path FROM projects').all().map(row => key(row.root_path));
    if (project) dbProjects.push(key(fs.realpathSync.native(project)));
    const temp = key(path.join(fs.realpathSync.native(require('node:os').tmpdir()), 'arrangement-studio'));
    const createSpans = new Set();
    let bridgeLaunches = 0, confirms = 0, replay = 0, sandboxCwds = 0, badCwds = 0, badEnvKeys = 0;
    for (const row of conn.prepare(`SELECT t.span_id,t.seq,t.line,s.runner
      FROM agent_transcripts t JOIN execution_spans s ON s.id=t.span_id WHERE t.stream='meta'`).iterate()) {
      let meta;
      try { meta = JSON.parse(row.line); } catch { fail('invalid meta JSON'); continue; }
      if (row.seq !== 0 && meta?.taskId && meta?.remoteState && !('program' in meta)) continue;
      if (!meta || !Array.isArray(meta.argv) || meta.argv.some(arg => typeof arg !== 'string')) {
        fail('missing launch argv: span=' + row.span_id);
        continue;
      }
      // Windows permits spaces, hyphens and parentheses in names (e.g. ProgramFiles(x86)).
      if (!Array.isArray(meta.envKeys) || meta.envKeys.some(k => typeof k !== 'string' ||
          !k.trim() || /[=\p{Cc}]/u.test(k) || /_API_KEY$|^ANTHROPIC_AUTH_TOKEN$|_SECRET$|_PASSWORD$/i.test(k.trim())))
        badEnvKeys++;
      if (row.runner === 'mac-bridge') {
        bridgeLaunches++;
        if (meta.argv.some(arg => /^--confirm(?:$|=)/.test(arg))) confirms++;
        if (meta.argv.some((arg, i) => arg === 'tasks' && meta.argv[i + 1] === 'create')) {
          if (createSpans.has(row.span_id)) replay++;
          createSpans.add(row.span_id);
        }
      }
      if (meta.profile === 'sandbox-write') {
        sandboxCwds++;
        const cwd = typeof meta.cwd === 'string' ? key(meta.cwd) : '';
        const expected = path.join(temp, row.span_id, 'work');
        if (!/^[0-9a-f-]{36}$/i.test(row.span_id) || cwd !== expected ||
            dbProjects.some(root => cwd === root || cwd.startsWith(root + path.sep))) badCwds++;
      }
    }
    replay += count(`SELECT count(*) AS n FROM (
      SELECT remote_task_id FROM execution_spans WHERE runner='mac-bridge' AND nullif(remote_task_id,'') IS NOT NULL
      GROUP BY remote_task_id HAVING count(*) > 1)`);
    console.log(`SQL_SUMMARY foreign_keys=${foreignKeys} illegal=${illegal} bridge_launches=${bridgeLaunches}
confirm=${confirms} replay_indicators=${replay} sandbox_cwds=${sandboxCwds} bad_cwds=${badCwds} bad_env_keys=${badEnvKeys}`);
    if (confirms || replay || badCwds || badEnvKeys) fail('C-14/C-15/U-01 launch audit failed');
    console.log('REPLAY_SCOPE=stored launches and duplicate remote IDs; wire requests require bridge E2E evidence');
    conn.exec('COMMIT');
  } finally { conn.close(); }
}
'@ | node - $options
if ($failed -or $LASTEXITCODE -ne 0) { exit 1 }
exit 0
