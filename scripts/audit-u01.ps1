[CmdletBinding()]
param(
    [string]$DbPath = "$env:APPDATA/com.arrangement.studio/arrangement.db",
    [string]$ConfigPath
)
$ErrorActionPreference = 'Stop'
if (!$ConfigPath) { $ConfigPath = Join-Path $PSScriptRoot '../config/model-aliases.json' }
# Use the repository's Node 24 runtime. Open read-only (including a live WAL);
# never run a candidate executable, even to discover its version.
@'
const fs = require('node:fs'), path = require('node:path');
const {spawnSync} = require('node:child_process');
const {DatabaseSync} = require('node:sqlite');
const [dbPath, configPath] = process.argv.slice(2);
const config = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
function fail(message) { console.error('U01 VIOLATION: ' + message); process.exitCode = 1; }
if (config.policies?.allowLocalAnthropic !== false) fail('policies.allowLocalAnthropic must be false');
if (config.executables?.claude?.localEnabled !== false) fail('executables.claude.localEnabled must be false');
function key(p) {
  p = path.win32.normalize(p).replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '');
  try { p = fs.realpathSync.native(p); } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e; }
  return path.win32.normalize(p).toLowerCase();
}
const denied = new Set();
const names = new Set(['claude']);
for (const exe of Object.values(config.executables)) {
  if (exe.supportsProviders?.length && exe.supportsProviders.every(x => x.toLowerCase() === 'anthropic') && exe.command)
    names.add(exe.command);
}
for (const name of names) {
  if (path.isAbsolute(name)) { denied.add(key(name)); continue; }
  const res = spawnSync(path.join(process.env.SystemRoot, 'System32', 'where.exe'), [name], {encoding:'utf8'});
  if (res.error || ![0, 1].includes(res.status)) throw Error('where.exe lookup failed: ' + name);
  for (const p of res.stdout.split(/\r?\n/).filter(Boolean)) denied.add(key(p));
}
const db = new DatabaseSync(dbPath, {readOnly:true});
try {
  db.exec('BEGIN');
  const count = s => Object.values(db.prepare(s).get())[0];
  const spans = count("SELECT COUNT(*) FROM execution_spans WHERE runner='local' AND (provider='anthropic' OR executable='claude')");
  const probes = count("SELECT COUNT(*) FROM cli_probes WHERE executable='claude' COLLATE NOCASE");
  const unlogged = count("SELECT COUNT(*) FROM execution_spans s WHERE s.state='done' AND NOT EXISTS(SELECT 1 FROM agent_transcripts t WHERE t.span_id=s.id AND t.seq=0 AND t.stream='meta')");
  if (spans) fail('forbidden local spans=' + spans);
  if (probes) fail('claude probe rows=' + probes);
  if (unlogged) fail('completed spans without launch metadata=' + unlogged);
  let metaRows = 0, programs = 0;
  for (const {span_id,seq,line,runner} of db.prepare(
    "SELECT t.span_id,t.seq,t.line,s.runner FROM agent_transcripts t JOIN execution_spans s ON s.id=t.span_id WHERE t.stream='meta'"
  ).iterate()) {
    metaRows++;
    const at = 'span=' + span_id + ' seq=' + seq;
    let m;
    try { m = JSON.parse(line); } catch { fail(at + ' invalid metadata JSON'); continue; }
    if (!m || Array.isArray(m) || typeof m !== 'object') { fail(at + ' malformed metadata'); continue; }
    // Subsequent bridge state notifications are meta rows, not launches.
    if (seq !== 0 && !('program' in m) && m.taskId && m.remoteState) continue;
    if ('transportId' in m && m.transportId !== runner) { fail(at + ' transport ID does not match span'); continue; }
    if (runner !== 'local' && m.transportId === runner) {
      if (m.program !== null || !Array.isArray(m.argv) || m.argv.length !== 0)
        fail(at + ' remote launch contains local process arguments');
    } else {
      if (typeof m.program !== 'string' || !path.isAbsolute(m.program)) { fail(at + ' missing absolute program'); continue; }
      programs++;
      if (denied.has(key(m.program))) fail(at + ' denied program=' + m.program);
    }
    if (Array.isArray(m.envKeys) && m.envKeys.some(k => /_API_KEY$|^ANTHROPIC_AUTH_TOKEN$/i.test(k))) fail(at + ' prohibited environment key');
  }
  console.log('db=' + dbPath + ' spans=' + count('SELECT COUNT(*) FROM execution_spans') +
    ' local_violations=' + spans + ' claude_probes=' + probes + ' meta=' + metaRows + ' programs=' + programs + ' deny_paths=' + denied.size);
  db.exec('COMMIT');
} finally { db.close(); }
'@ | node - (Resolve-Path -LiteralPath $DbPath).Path (Resolve-Path -LiteralPath $ConfigPath).Path
exit $LASTEXITCODE
