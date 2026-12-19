use arr_kernel::{kernel::Kernel, orchestrator::events::KernelEventSink};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::sync::Arc;

pub fn pair() -> Value {
    serde_json::from_str(include_str!("pair.json")).expect("candidate fixture")
}

pub fn rule() -> Value {
    json!({"kind":"ast_grep_rule","title":"Rule","rationale":"Never ignore errors.",
        "pathPrefix":"src/","payload":{"ruleYaml":"id: check-errors\nlanguage: rust\nrule: {}"}})
}

pub fn fence(value: Value) -> String {
    format!("```kordox.memory-candidates/1\n{value}\n```")
}

pub fn bus(kernel: Kernel) -> KernelEventSink {
    let kernel = Arc::new(tokio::sync::Mutex::new(kernel));
    KernelEventSink::new(tokio::runtime::Handle::current(), move |request| {
        let kernel = kernel.clone();
        async move { request.dispatch(kernel.lock().await.events()).await }
    })
}

// A recovered, completed distillation. Reconciliation still has to read the
// actual span, validate both drafts, and commit the proposal on the source run.
pub fn completed(c: &Connection, source: &str, id: &str, output: &str) -> rusqlite::Result<()> {
    let tx = c.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO decisions(id,run_id,kind,state,title,context_json,options_json,choice,note,actor,created_at,resolved_at)
        VALUES(?1,?2,'step_failure','resolved','Choose','{}','[]','stop','Review this','user',1,2)",
        params![id, source],
    )?;
    tx.execute(
        "INSERT INTO turns(id,session_id,seq,user_prompt,created_at)
        SELECT ?1,'p1',max(seq)+1,'Distill',2 FROM turns WHERE session_id='p1'",
        [id],
    )?;
    tx.execute(
        "INSERT INTO orchestration_runs(id,project_id,session_id,turn_id,state,route_mode,execution_mode,
        review_json,aliases_revision,created_at,updated_at,ended_at,origin_json)
        VALUES(?1,'p1','p1',?1,'completed','auto','plan_only','{}','test',2,3,3,
          json_object('kind','memory_distill','captureId',?1))",
        [id],
    )?;
    tx.execute(
        "INSERT INTO execution_spans(id,session_id,turn_id,role,provider,executable,model_alias,
        cli_model,effort,exec_node,runner,aliases_revision,state,queued_at,ended_at,final_text)
        VALUES(?1,'p1',?1,'controller','test','demo-cli','test','test','medium','local','local','test','done',2,3,?2)",
        params![id, output],
    )?;
    tx.execute(
        "INSERT INTO orchestration_steps(id,run_id,seq,phase,kind,role,span_id,state,created_at)
        VALUES(?1,?1,1,'execution','summary','controller',?1,'done',2)",
        [id],
    )?;
    tx.execute(
        "INSERT INTO repo_memory_captures(id,project_id,decision_id,run_id,note_sha256,state,distill_run_id,created_at,updated_at)
        VALUES(?1,'p1',?1,?2,hex(zeroblob(32)),'distilling',?1,2,2)",
        params![id, source],
    )?;
    tx.commit()
}
