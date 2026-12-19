#[path = "../merge_queue/database.rs"]
pub mod database;

use arr_kernel::{
    ids::new_id,
    ipc::dto::*,
    kernel::{Kernel, KernelBuilder},
    orchestrator::OrchestratorEngine,
    runner::contract::RunnerSet,
    runs::RunService,
};
use arr_kernel_api::{KernelModule, TestOnly};
use database::TestResult;
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::{path::PathBuf, sync::Arc};

pub const FILES: [&str; 3] = ["AGENTS.md", "CLAUDE.md", "GEMINI.md"];

pub struct Rig {
    pub sql: Connection,
    pub engine: OrchestratorEngine,
    pub root: PathBuf,
    _kernel: Kernel,
    _temp: tempfile::TempDir,
}

impl Rig {
    pub fn new(module: Option<Arc<dyn KernelModule>>) -> TestResult<Self> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().join("repo");
        std::fs::create_dir(&root)?;
        #[cfg(unix)]
        let root = root.canonicalize()?;
        let (paths, db, sql) = database::database(temp.path(), &root)?;
        let mut builder = KernelBuilder::new(db.clone());
        if let Some(module) = module {
            builder = builder.with_module(module);
        }
        let kernel = builder.build()?;
        let runs = RunService::new(&paths, |_| {}).with_kernel(&kernel);
        kernel.execution_hooks().bind_reviews(&runs);
        kernel.bind_memory();
        let engine = OrchestratorEngine::new(db, runs, RunnerSet::default());
        Ok(Self {
            sql,
            engine,
            root,
            _kernel: kernel,
            _temp: temp,
        })
    }

    pub async fn accept(&self, kind: &str, payload: Value) -> TestResult<String> {
        let id = new_id();
        self.sql.execute(
            "INSERT INTO decisions(id,run_id,kind,state,title,context_json,options_json,choice,actor,created_at,resolved_at)
             VALUES(?1,'r1','step_failure','resolved','Review','{}','[]','stop','user',1,2)", [&id])?;
        self.sql.execute(
            "INSERT INTO repo_memory_captures(id,project_id,decision_id,run_id,note_sha256,state,created_at,updated_at)
             VALUES(?1,'p',?1,'r1',hex(zeroblob(32)),'captured',1,2)", [&id])?;
        self.sql.execute(
            "INSERT INTO repo_memory_candidates(id,capture_id,ordinal,kind,title,rationale,path_prefix,payload_json,payload_sha256,validation,created_at)
             VALUES(?1,?1,1,?2,'Test','Review','src/',?3,hex(zeroblob(32)),'valid',1)",
            params![id,kind,payload.to_string()])?;
        Ok(self
            .engine
            .memory_candidate_resolve(MemoryCandidateResolveReq {
                candidate_id: id,
                scope: MemoryScope::Dir,
                request_id: new_id(),
            })
            .await?
            .item_id
            .ok_or("no item")?)
    }

    pub async fn soft(&self, text: &str) -> TestResult<String> {
        self.accept("soft_rule", json!({"markdown":text})).await
    }

    pub async fn regression(&self, path: &str) -> TestResult<String> {
        self.accept(
            "regression_test",
            json!({"path":path,"language":"rust","content":"fn retry() {}"}),
        )
        .await
    }

    pub async fn tick(&self, now: i64) -> TestResult {
        self.engine
            .memory_maintenance_for_test(TestOnly::new(), now)
            .await?;
        Ok(())
    }

    pub async fn list(&self) -> TestResult<MemoryItemsPage> {
        Ok(self
            .engine
            .memory_items_list(MemoryItemsListReq {
                project_id: "p".into(),
                state: None,
                cursor: None,
            })
            .await?)
    }

    pub async fn sync(&self, id: &str) -> TestResult<MemoryItemView> {
        Ok(self.engine.memory_item_sync(req(id)).await?)
    }

    pub async fn retire(&self, id: &str) -> TestResult<MemoryRetireReceipt> {
        Ok(self.engine.memory_item_retire(req(id)).await?)
    }
}

pub fn req(id: &str) -> MemoryItemReq {
    MemoryItemReq { item_id: id.into() }
}
