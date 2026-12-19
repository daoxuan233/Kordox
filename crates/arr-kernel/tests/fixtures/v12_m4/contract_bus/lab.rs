pub use crate::support::Result;
use crate::{
    engine::{self, Barrier, Rig},
    fake_exec,
    support::Lab,
};
use arr_kernel::{
    ids::new_id,
    ipc::dto::{Effort, NodeStatus, ParserCapabilities, Role},
    kernel::{Kernel, KernelBuilder},
    runner::contract::{
        AbortReason, AgentEventStream, AgentInvokeRequest, ExecutionHandle, RunnerKind, RunnerSet,
        Transport,
    },
    runs::RunService,
    storage::repo::{contracts, spans::NewSpan},
};
use arr_kernel_api::{
    contracts::*, AppError, ErrorCode, Hook, HookCtx, HookOutcome, HookPoint, KernelModule,
    ModuleManifest, Registrar, TestOnly,
};
use async_trait::async_trait;
use rusqlite::params;
use serde_json::Value;
use std::{
    fs,
    sync::{Arc, Mutex},
    time::Duration,
};

#[derive(Default, Clone)]
pub struct Module {
    pub proposal: Option<Value>,
    pub extra_symbols: usize,
    pub observed: Arc<Mutex<Vec<String>>>,
}

impl KernelModule for Module {
    fn manifest(&self) -> ModuleManifest {
        ModuleManifest {
            id: "contracts-fixture",
            version: "1",
            api: arr_kernel_api::API_REQ,
            requires: &[],
            provides: &[CAP_CONTRACTS_INDEX],
        }
    }
    fn register(&self, r: &mut dyn Registrar) -> std::result::Result<(), AppError> {
        let index: Arc<dyn ContractIndexer> = Arc::new(self.clone());
        r.provide_typed(CAP_CONTRACTS_INDEX, Arc::new(index))?;
        r.hook(
            HookPoint::BeforeDispatch,
            1,
            Duration::from_secs(1),
            Arc::new(self.clone()),
        );
        Ok(())
    }
}

impl ContractIndexer for Module {
    fn index(&self, inputs: &[ContractInput]) -> ContractIndex {
        let mut deltas = vec![];
        for file in inputs {
            if file.path == "src/api.rs" {
                assert_eq!(file.lang, ContractLanguage::Rust);
                assert_eq!(file.status, FileStatus::Modified);
                assert_eq!(
                    file.before.as_deref(),
                    Some(b"pub fn calculate() {}\n".as_slice())
                );
                assert_eq!(
                    file.after.as_deref(),
                    Some(b"pub fn calculate(n: u32) {}\n".as_slice())
                );
                deltas.push(ContractDelta {
                    lang: file.lang,
                    path: file.path.clone(),
                    kind: SymbolKind::Fn,
                    symbol: "rust:src/api.rs#calculate".into(),
                    signature_after: Some("pub fn calculate(n: u32)".into()),
                    change: SymbolChange::Changed {
                        before_sha256: "a".repeat(64),
                        after_sha256: "b".repeat(64),
                    },
                });
                for i in 0..self.extra_symbols {
                    let mut delta = deltas[0].clone();
                    delta.symbol = format!("rust:src/api.rs#helper{i}");
                    delta.signature_after = Some("x".repeat(900));
                    deltas.push(delta);
                }
            }
        }
        ContractIndex {
            deltas,
            coverage: Coverage::Full,
            partial_reasons: vec![],
        }
    }
}

#[async_trait]
impl Hook for Module {
    fn id(&self) -> &'static str {
        "test.contract-observer"
    }
    async fn call(&self, ctx: &mut HookCtx<'_>) -> std::result::Result<HookOutcome, AppError> {
        if let HookCtx::BeforeDispatch {
            task_card_id: Some(card),
            ..
        } = ctx
        {
            self.observed
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(card.to_string());
        }
        Ok(self
            .proposal
            .clone()
            .map_or(HookOutcome::Continue, HookOutcome::Amend))
    }
}

struct Capture {
    replay: Arc<engine::Replay>,
    db: std::path::PathBuf,
    prompts: Arc<Mutex<Vec<(String, bool)>>>,
}

#[async_trait]
impl Transport for Capture {
    fn id(&self) -> &str {
        "local"
    }
    async fn health_check(&self) -> std::result::Result<Vec<NodeStatus>, AppError> {
        Ok(vec![])
    }
    async fn abort(
        &self,
        h: &ExecutionHandle,
        reason: AbortReason,
    ) -> std::result::Result<(), AppError> {
        self.replay.abort(h, reason).await
    }
    async fn invoke(
        &self,
        req: AgentInvokeRequest,
    ) -> std::result::Result<AgentEventStream, AppError> {
        let fail = || AppError::new(ErrorCode::DbError, "capture");
        let delivered=rusqlite::Connection::open(&self.db).and_then(|c|c.query_row(
            "SELECT EXISTS(SELECT 1 FROM contract_notices WHERE status='delivered' AND delivered_span_id=?1)",
            [&req.span_id],|r|r.get(0))).map_err(|_|fail())?;
        let prompt = fs::read_to_string(&req.prompt_file).map_err(|_| fail())?;
        self.prompts
            .lock()
            .map_err(|_| fail())?
            .push((prompt, delivered));
        self.replay.invoke(req).await
    }
}

pub struct Case {
    pub lab: Lab,
    pub rig: Rig,
    pub runners: RunnerSet,
    pub base: String,
    pub head: String,
    pub prompts: Arc<Mutex<Vec<(String, bool)>>>,
}

impl Case {
    pub fn new() -> Result<Self> {
        let lab = Lab::new()?;
        let rig = Rig::new(&lab, Barrier::None)?;
        let git = |args: &[&str]| engine::git(&lab.root, None, args);
        git(&["init", "-q", "--template="])?;
        fs::create_dir(lab.root.join("src"))?;
        fs::write(lab.root.join("src/api.rs"), "pub fn calculate() {}\n")?;
        fs::write(lab.root.join("source.txt"), "base\n")?;
        git(&["add", "."])?;
        git(&["commit", "-qm", "base"])?;
        let base = engine::oid(git(&["rev-parse", "HEAD"])?)?;
        fs::write(lab.root.join("src/api.rs"), "pub fn calculate(n: u32) {}\n")?;
        git(&["commit", "-qam", "new signature"])?;
        let head = engine::oid(git(&["rev-parse", "HEAD"])?)?;
        git(&["checkout", "-q", "--detach", &base])?;
        lab.sql.execute_batch("UPDATE orchestration_runs SET event_authority='primary',events_schema=1,project_id='p1',
            write_isolation='git_worktree',isolation_json=json_object('mode','worktree','repoKind','git');
            UPDATE sessions SET project_id='p1';
            UPDATE task_cards SET write_scope_json=json_array('source.txt'),goal='call calculate()',attempts=1,exec_state='passed';
            UPDATE orchestration_steps SET state='pending' WHERE run_id=(SELECT id FROM orchestration_runs WHERE turn_id='p2');")?;
        let prompts = Arc::default();
        let runners = RunnerSet::with_local(Arc::new(Capture {
            db: lab.paths.db_path.clone(),
            prompts: Arc::clone(&prompts),
            replay: rig.replay.clone(),
        }))
        .with_exec(fake_exec::fake());
        Ok(Self {
            lab,
            rig,
            runners,
            base,
            head,
            prompts,
        })
    }

    pub fn kernel(&self, module: Option<Module>) -> Result<Kernel> {
        let builder = KernelBuilder::new(self.lab.db.clone())
            .with_module(Arc::new(engine::Fixture::default()));
        Ok(match module {
            Some(m) => builder.with_module(Arc::new(m)),
            None => builder,
        }
        .build()?)
    }
    pub fn service(&self, k: &Kernel) -> RunService {
        RunService::new(&self.lab.paths, |_| {})
            .with_kernel(k)
            .with_contracts(k, &self.lab.db)
    }
    pub fn queue(&self) -> Result {
        self.lab.sql.execute("INSERT INTO merge_queues(id,project_id,target_key,target_path,base_commit,head_commit,state,created_at,updated_at)
            VALUES('queue','p1','root',?1,?2,?2,'active',0,0)",params![self.lab.root.to_str(),self.base])?;
        Ok(())
    }
    pub fn harvested(&self, i: usize, sha: &str) -> Result {
        self.lab.sql.execute("INSERT INTO card_worktrees(id,run_id,task_card_id,attempt,path,base_sha,harvest_sha,state,created_at,updated_at)
            VALUES(?1,?2,?3,1,?4,?5,?6,'harvested',1,2)",params![new_id(),self.lab.runs[i],self.lab.cards[i],format!("old-{i}"),self.base,sha])?;
        Ok(())
    }
    pub fn state(&self, i: usize, attempt: u32) -> Result<String> {
        Ok(contracts::gate_state(
            &self.lab.sql,
            &self.lab.runs[i],
            &self.lab.cards[i],
            attempt,
        )?
        .unwrap_or_default())
    }
    pub fn value<T: rusqlite::types::FromSql>(&self, sql: &str) -> Result<T> {
        Ok(self.lab.sql.query_row(sql, [], |r| r.get(0))?)
    }
    pub fn enqueue(&self, i: usize) -> Result<bool> {
        let tx = self.lab.sql.unchecked_transaction()?;
        let admitted = contracts::enqueue_for_test(TestOnly::new(), &tx, &self.lab.cards[i])?;
        tx.commit()?;
        Ok(admitted)
    }
    pub async fn drift(&self, runs: &RunService, call: &str) -> Result {
        let span = self
            .lab
            .db
            .create_span(NewSpan {
                turn_id: "p2".into(),
                parent_span_id: None,
                role: Role::Codex,
                slot: None,
                seat: None,
                provider: "openai".into(),
                executable: "codex".into(),
                model_alias: "sol".into(),
                cli_model: "gpt-6.2-sol".into(),
                effort: Effort::High,
                exec_node: "local".into(),
                runner: RunnerKind::Local,
                aliases_revision: "fixture".into(),
                parser_caps: ParserCapabilities::default(),
            })
            .await?
            .view
            .id;
        self.lab.sql.execute("UPDATE execution_spans SET state='done',dispatched_at=1,started_at=1,ended_at=2 WHERE id=?1",[&span])?;
        self.lab.sql.execute(
            "UPDATE orchestration_steps SET span_id=?1,state='done' WHERE id=?2",
            params![span, self.lab.steps[1]],
        )?;
        self.harvested(0, &self.head)?;
        runs.recover_contracts(&self.lab.db).await?;
        assert_eq!(
            self.value::<String>("SELECT status FROM contract_notices")?,
            "stale"
        );
        fs::write(self.lab.root.join("source.txt"), call)?;
        engine::git(&self.lab.root, None, &["commit", "-qam", "consumer"])?;
        let sha = engine::oid(engine::git(&self.lab.root, None, &["rev-parse", "HEAD"])?)?;
        engine::git(
            &self.lab.root,
            None,
            &["checkout", "-q", "--detach", &self.base],
        )?;
        self.harvested(1, &sha)?;
        runs.recover_contracts(&self.lab.db).await?;
        Ok(())
    }

    pub async fn resolve(&self, choice: &str) -> Result {
        let view = self.lab.db.get_run_view(&self.lab.runs[1]).await?;
        self.rig.decide(engine::decision(&view, choice)?).await?;
        Ok(())
    }
}
