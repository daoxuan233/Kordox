use arr_kernel::{paths::AppPaths, storage::Storage};
use rusqlite::{params, Connection};
use std::path::Path;

pub type TestResult<T = ()> = Result<T, Box<dyn std::error::Error>>;

pub fn database(dir: &Path, repo: &Path) -> TestResult<(AppPaths, Storage, Connection)> {
    let paths = AppPaths {
        data_dir: dir.into(),
        db_path: dir.join("db"),
        log_dir: dir.join("log"),
        config_dir: dir.join("config"),
        aliases_path: dir.join("aliases.json"),
        temp_dir: dir.join("temp"),
        sandbox_work_dir: dir.join("work"),
    };
    let db = Storage::init(&paths)?;
    let sql = Connection::open(&paths.db_path)?;
    sql.pragma_update(None, "foreign_keys", true)?;
    sql.execute(
        "INSERT INTO projects(id,name,root_path,created_at) VALUES('p','queue',?1,1)",
        [repo.to_string_lossy()],
    )?;
    sql.execute_batch("INSERT INTO sessions(id,project_id,title,status,created_at,updated_at) VALUES('s','p','queue','done',1,2);
        INSERT INTO turns(id,session_id,seq,user_prompt,created_at) VALUES('t','s',1,'one',1),('other','s',2,'two',1);
        INSERT INTO orchestration_runs(id,project_id,session_id,turn_id,state,route_mode,execution_mode,review_json,aliases_revision,
            created_at,updated_at,ended_at,write_isolation,event_authority,events_schema,pins_json)
        SELECT 'r'||seq,'p','s',id,'completed','auto','sandbox','{}','fixture',1,2,2,'git_worktree','primary',1,'{}' FROM turns;")?;
    Ok((paths, db, sql))
}

pub fn card(
    sql: &Connection,
    run: &str,
    id: &str,
    deps: &[&str],
    base: &str,
    harvest: &str,
) -> TestResult {
    sql.execute("INSERT INTO task_cards(id,run_id,card_key,seq,title,goal,write_scope_json,acceptance_json,
        depends_on_json,stage,r3_limit,created_at,updated_at,exec_state,attempts)
        VALUES(?1,?2,?1,(SELECT count(*)+1 FROM task_cards),'title','goal','[]','[]',?3,'issued',2,1,2,'passed',1)",
        params![id,run,serde_json::to_string(deps)?])?;
    sql.execute("INSERT INTO card_worktrees(id,run_id,task_card_id,attempt,path,base_sha,harvest_sha,state,created_at,updated_at)
        VALUES('w'||?1,?2,?1,1,'path'||?1,?3,?4,'harvested',1,2)",params![id,run,base,harvest])?;
    sql.execute(
        "INSERT INTO run_events(run_id,seq,kind,schema_version,payload_json,idempotency_key,created_at)
         SELECT ?1,COALESCE(MAX(seq),0)+1,'contract.gate',1,
            json_object('taskCardId',?2,'attempt',1,'state','clean'),'contract.gate:'||?2||':1',2
         FROM run_events WHERE run_id=?1",
        params![run, id],
    )?;
    Ok(())
}
