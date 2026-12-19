//! Stages a WebView scenario client into a disposable copy of the built UI.
//! No new IPC command, debugger port or environment-triggered production hook.
#[cfg(test)]
#[test]
#[ignore = "called by zombie-check.ps1 for an isolated acceptance package"]
fn stage_driver() -> Result<(), Box<dyn std::error::Error>> {
    use std::env;
    let root = dunce::canonicalize(env::var("ARR_BE09_ROOT")?)?;
    let id = env::var("ARR_BE09_IDENTIFIER")?;
    assert!(id.starts_with("com.arrangement.be09."));
    assert!(root.starts_with(dunce::canonicalize(env::temp_dir())?));
    let spec = serde_json::json!({"root":root, "id":id});
    stage_script(&root.join("dist"), "be09.js", spec, DRIVER)
}

#[cfg(all(test, windows))]
#[test]
#[ignore = "called by verify-b14-p3.ps1 for an isolated acceptance package"]
fn stage_packaged_mcp_driver() -> Result<(), Box<dyn std::error::Error>> {
    use std::{env, path::PathBuf};
    let root = dunce::canonicalize(env::var("ARR_B14_P3_ROOT")?)?;
    assert_eq!(
        root.parent(),
        Some(dunce::canonicalize(env::temp_dir())?.as_path())
    );
    let data = PathBuf::from(env::var("ARR_B14_P3_DATA")?);
    assert!(data
        .file_name()
        .is_some_and(|name| name.to_string_lossy().starts_with("com.arrangement.b14p3.")));
    let spec = serde_json::json!({
        "db":data.join("arrangement.db"),
        "aliases":root.join("aliases.json"),
        "control":root.join("control"),
        "fake":root.join("fake-cli.exe"),
        "requestId":uuid::Uuid::now_v7(),
    });
    stage_script(&root.join("dist"), "b14-p3.js", spec, MCP_DRIVER)
}

#[cfg(test)]
fn stage_script(
    dist: &std::path::Path,
    name: &str,
    spec: serde_json::Value,
    driver: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    use std::fs;
    let index = dist.join("index.html");
    let html = fs::read_to_string(&index)?;
    assert!(html.contains("</body>"));
    let script = format!("const fixture = {spec};\n{driver}");
    fs::write(dist.join(name), script)?;
    fs::write(
        index,
        html.replace(
            "</body>",
            &format!("<script type=\"module\" src=\"/{name}\"></script></body>"),
        ),
    )?;
    Ok(())
}

#[cfg(test)]
const DRIVER: &str = r#"
const call = (name, req) => window.__TAURI_INTERNALS__.invoke(name, req ? {req} : {});
const delay = ms => new Promise(ok => setTimeout(ok, ms));
const path = name => fixture.root + '\\' + name;
async function register(name) {
  const p = (await call('project_list')).find(p => p.rootPath === path(name));
  return p || call('project_register', {path:path(name), name});
}
async function read(p, relPath) {
  return (await call('artifact_read', {projectId:p.id, relPath})).content;
}
async function session(p) { return call('session_create', {projectId:p.id}); }
async function start(s) {
  return call('run_start', {sessionId:s.id, prompt:'Reply with only: OK', refs:['reply.jsonl'],
    target:{role:'controller',alias:'hydrogen',effort:'low'}});
}
async function finished(s, run) {
  for (let i=0;i<900;i++) {
    const d = await call('session_detail', {sessionId:s.id});
    const span = d.turns.flatMap(t=>t.spans).find(x=>x.id===run.spanId);
    if (span?.endedAt != null) return span;
    await delay(100);
  }
  throw Error('span did not finish: '+run.spanId);
}
async function tree(projects) {
  const result=[];
  for (const p of projects) {
    const sessions=await call('session_list',{projectId:p.id});
    const project=(await call('project_list')).find(item=>item.id===p.id);
    result.push({project,sessions,details:await Promise.all(sessions.map(s=>call('session_detail',{sessionId:s.id})))});
  }
  return result;
}
async function waitFor(check) {
  for (let i=0;i<100;i++) {
    const result=await check();
    if (result) return result;
    await delay(100);
  }
  throw Error('UI did not settle: '+check);
}
async function plus(p) {
  const header=await waitFor(()=>[...document.querySelectorAll('.proj-header')].find(h=>h.title===p.rootPath));
  header.querySelector('.proj-actions button:not([aria-haspopup])').click();
  return waitFor(async()=>(await call('session_list',{projectId:p.id}))[0]);
}
async function layout() {
  await waitFor(()=>document.querySelector('#app-root[data-app-state="ready"][data-screen-ready="true"]'));
  const sidebar=document.querySelector('#app-sidebar'), main=document.querySelector('.wb-main');
  const widths=()=>[sidebar.clientWidth,main.clientWidth];
  const result={};
  for (const mode of ['dark','light']) {
    document.querySelector('[data-theme-option="'+mode+'"]').click();
    await waitFor(()=>document.documentElement.dataset.theme===mode);
    result[mode]=widths();
  }
  document.querySelector('#sidebar-toggle').click();
  await waitFor(()=>sidebar.inert && sidebar.clientWidth<2);
  result.collapsed=widths();
  document.querySelector('#sidebar-toggle').click();
  await waitFor(()=>!sidebar.inert && sidebar.clientWidth===result.light[0]);
  result.reopened=widths();
  return result;
}
async function scenario(c, p, q, job) {
  if (job.op==='seed') return true;
  if (job.op==='watch') {
    (await waitFor(()=>document.querySelector('[data-node-tone]'))).click();
    (await waitFor(()=>document.querySelector('[data-tab="aliases"]'))).click();
    const revision=()=>document.querySelector('[data-field="revision"]')?.textContent.trim();
    await waitFor(()=>revision()==='be09-offline');
    const ack=tag=>call('session_create',{projectId:c.id,title:job.nonce+':'+tag});
    await ack('watching');
    await waitFor(()=>revision()==='be09-hot');
    const painted=Date.now();
    await ack('painted');
    await waitFor(()=>document.querySelector('tr[data-rule="V-19"]'));
    return {painted,revision:revision(),backend:(await call('aliases_snapshot')).revision};
  }
  if (job.op==='recover') return tree([p,q]);
  if (job.op==='suite') {
    const geometry=await layout();
    const sessions=[await plus(p),await plus(q)];
    const runs=await Promise.all(sessions.map(start));
    const local=await Promise.all(runs.map((r,i)=>finished(sessions[i],r)));
    const artifact=await call('artifact_read',{projectId:p.id,relPath:'reply.jsonl'});
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(artifact.content));
    return {geometry,local,tree:await tree([p,q]),backend:artifact.sha256,
      browser:Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('')};
  }
  const s=await session(p), run=await start(s);
  if (job.op==='cancel') {
    while ((await read(c,'go.txt'))!==job.nonce) await delay(80);
    await call('run_cancel',{spanId:run.spanId});
  }
  return finished(s,run);
}
const info=await call('app_info');
if (!info.dbPath.toLowerCase().endsWith('\\'+fixture.id+'\\arrangement.db') ||
    info.aliasesPath !== path('aliases.json') || (await call('aliases_snapshot')).revision!=='be09-offline')
  throw Error('Refusing non-isolated scenario');
const control=await register('control');
const job=JSON.parse(await read(control,'scenario.json'));
let result;
try { result={value:await scenario(control,await register('one'),await register('two'),job)}; }
catch(e) { result={error:String(e?.message || JSON.stringify(e))}; }
// The observer reads this dedicated mailbox read-only through SQLite, even
// after the GUI exits. Never write to a user database or an HTTP endpoint.
await call('session_create',{projectId:control.id,title:'be09:'+job.nonce+':'+JSON.stringify(result)});
"#;

#[cfg(all(test, windows))]
const MCP_DRIVER: &str = r#"
const call = (name, req) => window.__TAURI_INTERNALS__.invoke(name, req ? {req} : {});
const windowsPath = path => path.replaceAll('/', '\\').toLowerCase();
const info = await call('app_info');
if (windowsPath(info.dbPath) !== windowsPath(fixture.db) ||
    windowsPath(info.aliasesPath) !== windowsPath(fixture.aliases))
  throw Error('Refusing to probe outside the isolated application data directory');

const control = await call('project_register', {path:fixture.control, name:'B14-P3 acceptance'});
const id = 'b14-p3-fixture';
let result;
try {
  await call('driver_upsert', {enabled:true, spec:{
    id, displayName:'Packaged MCP fixture', command:fixture.fake, defaultModel:'sample',
    mcpInjection:{configFlag:'--mcp-config', serverName:'kordox'},
    invoke:{baseArgs:[], promptDelivery:{mode:'stdin'}, outputParser:'plain-text'},
    profiles:{readonly:{extraArgs:[]}},
  }});
  const entry = await call('exe_caps_probe', {
    requestId:fixture.requestId, executableId:id, deviceId:'local', aliasId:null, kind:'mcp',
  });
  if (entry.executableId !== id || entry.deviceId !== 'local') throw Error('Wrong probe seat');
  result = {via:entry.caps.supportsMcp.verified?.via ?? null};
} catch (error) {
  result = {error:String(error?.message || JSON.stringify(error))};
}
// Use the same read-only SQLite mailbox as the other packaged scenario.
await call('session_create', {projectId:control.id, title:'b14-p3:'+JSON.stringify(result)});
"#;
