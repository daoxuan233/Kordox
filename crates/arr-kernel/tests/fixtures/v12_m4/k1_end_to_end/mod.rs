//! V4-01 / K1 end-to-end fixture.
//!
//! Three concurrent cards share one disposable Git repository: A changes the
//! public signature of `calculate`, B has not been dispatched yet, and C is
//! already dispatched and edits a call site. The kernel is assembled only from
//! public builders and `TestOnly` entry points; no product code is replaced.

use crate::{
    engine::{self, git, oid, Barrier, Rig},
    fake_exec,
    support::{Lab, Result},
};
use arr_kernel::{
    approval::confirm,
    clock::now_utc_ms,
    ids::new_id,
    ipc::dto::{Effort, NodeStatus, ParserCapabilities, Role, RunTarget, TranscriptStream},
    kernel::{Kernel, KernelBuilder},
    orchestrator::{events::KernelEventSink, OrchestratorEngine},
    runner::contract::{
        AbortReason, AgentEvent, AgentEventStream, AgentInvokeRequest, ExecutionHandle, ExitInfo,
        RawLine, RunProfile, RunnerEvent, RunnerKind, RunnerSet, Transport,
    },
    runs::{RunService, StepSpawn, StepStarted},
    sandbox::SandboxSeed,
    storage::repo::{
        approval_audit::{self, AuditEntry},
        contracts,
        spans::NewSpan,
        verify_profiles::{mark_trusted, VerifyProfileSource},
    },
};
use arr_kernel_api::{
    contracts::{
        ContractDelta, ContractIndex, ContractIndexer, ContractInput, Coverage, SymbolChange,
        SymbolKind, CAP_CONTRACTS_INDEX,
    },
    exec::ProcessLauncher,
    verify::*,
    ActorContext, AppError, ConfirmReason, ErrorCode, EventBus, EventStream, Hook, HookCtx,
    HookOutcome, HookPoint, KernelEvent, KernelModule, ModuleManifest, Registrar, TestOnly, Tier,
    TopicPattern,
};
use async_trait::async_trait;
use rusqlite::{params, types::FromSql};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};
use tokio::sync::mpsc;

pub const MEDIATE: &str = "kordox.mediate.v1";
pub const SYMBOL: &str = "rust:src/api.rs#calculate";
pub const SIGNATURE: &str = "pub fn calculate(n: u32) -> u32";
pub const NOTICE: &str = "<contract-notices>\nchanged rust:src/api.rs#calculate";
pub const PROFILE: &str = "version = 1\n\n[[check]]\nid = \"build\"\nlevel = \"unit\"\nrun = [\"cargo\", \"build\"]\n\n[[check]]\nid = \"regression\"\nlevel = \"integration\"\nrun = [\"cargo\", \"test\"]\n";
pub const API_BEFORE: &str = "pub fn calculate() -> u32 {\n    42\n}\n";
pub const API_AFTER: &str = "pub fn calculate(n: u32) -> u32 {\n    n * 2\n}\n";
pub const CALLER_BASE: &str = "pub fn run() -> u32 {\n    0\n}\n";
pub const CALLER_C: &str =
    "use crate::api::calculate;\n\npub fn run() -> u32 {\n    calculate()\n}\n";
pub const CALLER_MEDIATED: &str =
    "use crate::api::calculate;\n\npub fn run() -> u32 {\n    calculate(21)\n}\n";

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// A deliberately tiny "compiler": every `calculate` call site must match the declared arity.
pub fn compiles(api: &str, caller: &str) -> bool {
    let nullary = caller.matches("calculate()").count();
    let unary = caller.matches("calculate(").count() - nullary;
    (nullary == 0 || api.contains("pub fn calculate()"))
        && (unary == 0 || api.contains("pub fn calculate(n: u32)"))
}

/// Injected regression guard: the shared helper stays public and imported where called.
pub fn exported(api: &str, caller: &str) -> bool {
    api.contains("pub fn calculate(")
        && (!caller.contains("calculate(") || caller.contains("use crate::api::calculate;"))
}

fn signature(body: &[u8]) -> Option<String> {
    String::from_utf8_lossy(body)
        .lines()
        .find(|line| line.starts_with("pub fn calculate"))
        .map(|line| line.trim_end_matches('{').trim_end().to_owned())
}

fn sha256(body: &[u8]) -> String {
    hex::encode(Sha256::digest(body))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CheckRun {
    pub id: String,
    pub api: String,
    pub caller: String,
    pub passed: bool,
}

/// Contract indexer, BeforeDispatch observer and verifier for the fixture repository.
#[derive(Clone, Default)]
pub struct Module {
    pub observed: Arc<Mutex<Vec<String>>>,
    pub checks: Arc<Mutex<Vec<CheckRun>>>,
}

impl Module {
    pub fn observed(&self) -> Vec<String> {
        lock(&self.observed).clone()
    }

    pub fn checks(&self) -> Vec<CheckRun> {
        lock(&self.checks).clone()
    }
}

impl KernelModule for Module {
    fn manifest(&self) -> ModuleManifest {
        ModuleManifest {
            id: "k1-end-to-end-fixture",
            version: "1",
            api: arr_kernel_api::API_REQ,
            requires: &[],
            provides: &[CAP_CONTRACTS_INDEX, CAP_VERIFIER],
        }
    }

    fn register(&self, r: &mut dyn Registrar) -> std::result::Result<(), AppError> {
        let index: Arc<dyn ContractIndexer> = Arc::new(self.clone());
        let verifier: Arc<dyn VerifierProvider> = Arc::new(self.clone());
        r.provide_typed(CAP_CONTRACTS_INDEX, Arc::new(index))?;
        r.provide_typed(CAP_VERIFIER, Arc::new(verifier))?;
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
        for file in inputs.iter().filter(|file| file.path == "src/api.rs") {
            let (Some(before), Some(after)) = (file.before.as_deref(), file.after.as_deref())
            else {
                continue;
            };
            if signature(before) == signature(after) {
                continue;
            }
            deltas.push(ContractDelta {
                lang: file.lang,
                path: file.path.clone(),
                kind: SymbolKind::Fn,
                symbol: SYMBOL.into(),
                signature_after: signature(after),
                change: SymbolChange::Changed {
                    before_sha256: sha256(before),
                    after_sha256: sha256(after),
                },
            });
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
        "test.k1-dispatch-observer"
    }

    async fn call(&self, ctx: &mut HookCtx<'_>) -> std::result::Result<HookOutcome, AppError> {
        if let HookCtx::BeforeDispatch {
            task_card_id: Some(card),
            ..
        } = ctx
        {
            lock(&self.observed).push(card.to_string());
        }
        Ok(HookOutcome::Continue)
    }
}

#[async_trait]
impl VerifierProvider for Module {
    fn parse_profile(&self, config: &str) -> std::result::Result<VerifyProfileSpec, AppError> {
        let mut profile = VerifyProfileSpec {
            version: 1,
            defaults: Default::default(),
            checks: vec![],
            worktree: Default::default(),
        };
        if config == PROFILE {
            for (id, level, verb) in [
                ("build", VerifyLevel::Unit, "build"),
                ("regression", VerifyLevel::Integration, "test"),
            ] {
                profile.checks.push(VerifyCheckSpec {
                    id: id.into(),
                    level,
                    run: vec!["cargo".into(), verb.into()],
                    timeout_secs: Some(30),
                    when_changed: vec![],
                });
            }
        } else if config.contains("mode = \"skip\"") {
            // Only the detected empty manifest of a card run may reach here.
            profile.defaults.mode = VerifyMode::Skip;
        } else {
            return Err(AppError::new(
                ErrorCode::ConfigInvalid,
                "Unexpected K1 verify profile",
            ));
        }
        Ok(profile)
    }

    async fn run_check(
        &self,
        _: &dyn ProcessLauncher,
        request: VerifyInvocation<'_>,
        _: &mut VerifyLogSink<'_>,
    ) -> std::result::Result<VerifyCheckOutcome, AppError> {
        let read = |path: &str| {
            fs::read_to_string(request.worktree.join("src").join(path)).unwrap_or_default()
        };
        let (api, caller) = (read("api.rs"), read("caller.rs"));
        let passed = match request.check.id.as_str() {
            "build" => compiles(&api, &caller),
            "regression" => exported(&api, &caller),
            _ => false,
        };
        lock(&self.checks).push(CheckRun {
            id: request.check.id.clone(),
            api,
            caller,
            passed,
        });
        Ok(VerifyCheckOutcome {
            status: if passed {
                VerifyCheckStatus::Passed
            } else {
                VerifyCheckStatus::Failed
            },
            exit_code: Some(i32::from(!passed)),
        })
    }
}

#[derive(Clone, Debug)]
pub struct Prompt {
    pub card: Option<String>,
    pub workflow: Option<String>,
    pub text: String,
    pub delivered: bool,
}

/// Local agent transport. Only the mediation executor edits files: it adapts
/// the stale call site in its card worktree to the new signature.
pub struct Agent {
    db: PathBuf,
    prompts: Mutex<Vec<Prompt>>,
}

impl Agent {
    pub fn prompts(&self) -> Vec<Prompt> {
        lock(&self.prompts).clone()
    }
}

#[async_trait]
impl Transport for Agent {
    fn id(&self) -> &str {
        "local"
    }

    async fn health_check(&self) -> std::result::Result<Vec<NodeStatus>, AppError> {
        Ok(vec![])
    }

    async fn abort(
        &self,
        _: &ExecutionHandle,
        _: AbortReason,
    ) -> std::result::Result<(), AppError> {
        Ok(())
    }

    async fn invoke(
        &self,
        req: AgentInvokeRequest,
    ) -> std::result::Result<AgentEventStream, AppError> {
        let fail = || AppError::new(ErrorCode::DbError, "K1 agent fixture failed");
        let (card, kind, workflow, delivered): (Option<String>, String, Option<String>, bool) =
            rusqlite::Connection::open(&self.db)
                .and_then(|c| {
                    c.query_row(
                        "SELECT s.task_card_id,s.kind,json_extract(r.pins_json,'$.workflowId'),
                        EXISTS(SELECT 1 FROM contract_notices
                               WHERE status='delivered' AND delivered_span_id=s.span_id)
                     FROM orchestration_steps s JOIN orchestration_runs r ON r.id=s.run_id
                     WHERE s.span_id=?1",
                        [&req.span_id],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                    )
                })
                .map_err(|_| fail())?;
        let text = fs::read_to_string(&req.prompt_file).map_err(|_| fail())?;
        let mediation = kind == "execution" && workflow.as_deref() == Some(MEDIATE);
        if mediation {
            fs::write(req.cwd.join("src").join("caller.rs"), CALLER_MEDIATED)
                .map_err(|_| fail())?;
        }
        lock(&self.prompts).push(Prompt {
            card,
            workflow,
            text,
            delivered,
        });
        let body = if mediation {
            "Adapted run() to the new calculate(n) signature."
        } else {
            "done"
        };
        let (tx, events) = mpsc::channel(2);
        let parsed = RunnerEvent::Parsed {
            raw: RawLine {
                stream: TranscriptStream::Stdout,
                bytes: b"k1 fixture\n".to_vec(),
                received_at: now_utc_ms(),
            },
            events: vec![
                AgentEvent::Usage {
                    input: Some(0),
                    output: Some(0),
                    cached: None,
                },
                AgentEvent::Result {
                    final_text: Some(body.into()),
                    is_error: false,
                    duration_ms: None,
                },
            ],
        };
        for event in [parsed, RunnerEvent::Exited(ExitInfo { code: Some(0) })] {
            tx.try_send(Ok(event)).map_err(|_| fail())?;
        }
        Ok(AgentEventStream {
            cleanup: None,
            handle: ExecutionHandle {
                span_id: req.span_id,
            },
            events,
        })
    }
}

#[derive(Clone, Debug)]
pub struct Card {
    pub run: String,
    pub card: String,
    pub step: String,
    pub turn: String,
}

pub struct Case {
    pub lab: Lab,
    pub rig: Rig,
    pub module: Module,
    pub agent: Arc<Agent>,
    pub runs: RunService,
    pub runners: RunnerSet,
    pub sink: KernelEventSink,
    events: EventStream,
    _kernel: Arc<tokio::sync::Mutex<Kernel>>,
    pub base: String,
    pub a_tip: String,
    pub c_tip: String,
    pub a: Card,
    pub b: Card,
    pub c: Card,
}

fn repository(root: &Path) -> Result<(String, String, String)> {
    let run = |args: &[&str]| git(root, None, args);
    let put = |path: &str, body: &str| -> Result {
        let file = root.join(path);
        if let Some(dir) = file.parent() {
            fs::create_dir_all(dir)?;
        }
        fs::write(file, body)?;
        Ok(())
    };
    let head = || -> Result<String> { Ok(oid(run(&["rev-parse", "HEAD"])?)?) };
    run(&["init", "-q", "--template="])?;
    run(&["config", "--local", "core.autocrlf", "false"])?;
    put(".kordox/verify.toml", PROFILE)?;
    put("src/api.rs", API_BEFORE)?;
    put("src/caller.rs", CALLER_BASE)?;
    run(&["add", "."])?;
    run(&["commit", "-qm", "K1 base"])?;
    let base = head()?;
    put("src/api.rs", API_AFTER)?;
    run(&["commit", "-qam", "A: calculate takes an explicit input"])?;
    let a_tip = head()?;
    run(&["checkout", "-q", "--detach", &base])?;
    put("src/caller.rs", CALLER_C)?;
    run(&["commit", "-qam", "C: route run() through calculate"])?;
    let c_tip = head()?;
    run(&["checkout", "-q", "--detach", &base])?;
    Ok((base, a_tip, c_tip))
}

fn seed(lab: &Lab, a: &Card, b: &Card, c: &Card) -> Result {
    lab.sql.execute_batch(
        "UPDATE orchestration_runs SET event_authority='primary',events_schema=1,project_id='p1',
            pins_json='{}',write_isolation='git_worktree',
            isolation_json=json_object('mode','worktree','repoKind','git');
         UPDATE sessions SET project_id='p1';
         INSERT INTO verify_detected_preferences(project_id,skip) VALUES('p1',1);",
    )?;
    // Mediation spends from the culprit run's budget.
    let budget = json!({"v":2,"maxTokens":100,"maxCostMicros":0,"warnRatio":0.8,"source":"desktop",
        "layer":"run","pricing":"v1","raised":[],"warnedAt":{},"exceededAt":{},
        "used":{"tokens":0,"costNanos":0,"costUnknown":false}});
    lab.sql.execute(
        "UPDATE orchestration_runs SET budget_v2_json=?1 WHERE id=?2",
        params![budget.to_string(), c.run],
    )?;
    for (card, title, goal, scope) in [
        (
            a,
            "Change calculate",
            "Give the shared helper an explicit input",
            "src/api.rs",
        ),
        (
            c,
            "Wire run",
            "Route run() through the shared helper",
            "src/caller.rs",
        ),
    ] {
        lab.sql.execute(
            "UPDATE task_cards SET title=?2,goal=?3,write_scope_json=json_array(?4),attempts=1,
             exec_state='passed' WHERE id=?1",
            params![card.card, title, goal, scope],
        )?;
    }
    lab.sql.execute(
        "INSERT INTO turns(id,session_id,seq,user_prompt,created_at) VALUES(?1,'p1',2,'K1 consumer',0)",
        [&b.turn],
    )?;
    lab.sql.execute(
        "INSERT INTO orchestration_runs(id,project_id,session_id,turn_id,state,route_mode,execution_mode,
            review_json,aliases_revision,created_at,updated_at,ended_at,event_authority,events_schema,
            pins_json,write_isolation,isolation_json)
         SELECT ?1,project_id,session_id,?2,'completed',route_mode,execution_mode,review_json,
            aliases_revision,0,0,1,event_authority,events_schema,pins_json,write_isolation,isolation_json
         FROM orchestration_runs WHERE id=?3",
        params![b.run, b.turn, a.run],
    )?;
    lab.sql.execute(
        "INSERT INTO task_cards(id,run_id,card_key,seq,title,goal,write_scope_json,acceptance_json,
            stage,r3_limit,created_at,updated_at,attempts)
         VALUES(?1,?2,'TC-01',1,'Report usage','Document every calculate() call site',
            json_array('docs/report.md'),'[]','dispatched',2,0,0,1)",
        params![b.card, b.run],
    )?;
    lab.sql.execute(
        "INSERT INTO orchestration_steps(id,run_id,task_card_id,seq,phase,kind,role,attempt,state,created_at)
         VALUES(?1,?2,?3,1,'execution','execution','codex',1,'pending',0)",
        params![b.step, b.run, b.card],
    )?;
    Ok(())
}

/// Trust the repository profile exactly like a desktop T2 confirmation would.
async fn trust(lab: &mut Lab, run: &str) -> Result {
    let profile = lab
        .db
        .insert_verify_profile_snapshot("p1", VerifyProfileSource::RepoFile, PROFILE)
        .await?;
    let actor = ActorContext::desktop().fill_request_id("k1-trust".into());
    let gate = confirm::issue(
        ConfirmReason::VerifyTrust,
        Tier::T2,
        &json!({"decisionId":"k1-verify-trust","rev":"0","profileId":profile.id,
            "configSha256":profile.config_sha256,"commandDetails":"Verify","channel":"desktop"}),
    )?;
    let tx = lab.sql.transaction()?;
    tx.execute(
        "UPDATE orchestration_runs SET verify_profile_id=?1 WHERE id=?2",
        params![profile.id, run],
    )?;
    tx.execute(
        "INSERT INTO decisions(id,run_id,kind,state,title,context_json,options_json,choice,
            choice_json,actor,actor_channel,request_id,created_at,resolved_at,rev)
         VALUES ('k1-verify-trust',?2,'verify_untrusted','resolved','Confirm',json_quote('Verify'),'[]',
            'trust_and_run',?1,'user','desktop','k1-trust',1,2,1)",
        params![json!({ "confirm": gate }).to_string(), run],
    )?;
    let seq = approval_audit::append(
        &tx,
        &AuditEntry {
            action: "verify.trust".into(),
            target_id: profile.id.clone(),
            tier: "t2".into(),
            actor_kind: "user".into(),
            channel: "desktop".into(),
            actor_device_id: None,
            webauthn_used: false,
            request_id: Some("k1-trust".into()),
            outcome: "succeeded".into(),
            detail: json!({"config_sha256":profile.config_sha256,"runId":run,
                "decisionId":"k1-verify-trust","confirm":gate}),
            occurred_at: 2,
        },
    )?;
    mark_trusted(&tx, "p1", &profile.id, &actor, seq)?;
    tx.commit()?;
    Ok(())
}

/// Host aliases for the mediation launcher: the shipped table with a resolvable executable.
fn aliases(lab: &Lab) -> Result {
    let mut raw: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../config/model-aliases.json"
    )))?;
    raw["executables"]["codex"]["command"] = json!(std::env::current_exe()?);
    fs::write(
        lab.paths.data_dir.join("model-aliases.json"),
        serde_json::to_vec(&raw)?,
    )?;
    Ok(())
}

impl Case {
    pub async fn new() -> Result<Self> {
        let mut lab = Lab::new()?;
        let rig = Rig::new(&lab, Barrier::None)?;
        let (base, a_tip, c_tip) = repository(&lab.root)?;
        let card = |i: usize, turn: &str| Card {
            run: lab.runs[i].clone(),
            card: lab.cards[i].clone(),
            step: lab.steps[i].clone(),
            turn: turn.into(),
        };
        let (a, c) = (card(0, "p1"), card(1, "p2"));
        let b = Card {
            run: new_id(),
            card: new_id(),
            step: new_id(),
            turn: "k1b".into(),
        };
        seed(&lab, &a, &b, &c)?;
        trust(&mut lab, &a.run).await?;
        aliases(&lab)?;
        let module = Module::default();
        let kernel = KernelBuilder::new(lab.db.clone())
            .with_module(Arc::new(engine::Fixture::default()))
            .with_module(Arc::new(module.clone()))
            .build()?;
        let launcher: Arc<dyn ProcessLauncher> =
            Arc::new(fake_exec::FakeProcessLauncher::default());
        let runs = RunService::new(&lab.paths, |_| {})
            .with_kernel(&kernel)
            .with_contracts(&kernel, &lab.db)
            .with_verifier_launcher(launcher);
        let events = kernel.events().subscribe(TopicPattern::new("*"));
        let kernel = Arc::new(tokio::sync::Mutex::new(kernel));
        let sink = KernelEventSink::new(tokio::runtime::Handle::current(), {
            let kernel = kernel.clone();
            move |request| {
                let kernel = kernel.clone();
                async move { request.dispatch(kernel.lock().await.events()).await }
            }
        });
        let runs = runs.with_kernel_events(sink.clone());
        let agent = Arc::new(Agent {
            db: lab.paths.db_path.clone(),
            prompts: Mutex::default(),
        });
        let runners = RunnerSet::with_local(agent.clone()).with_exec(fake_exec::fake());
        Ok(Self {
            lab,
            rig,
            module,
            agent,
            runs,
            runners,
            sink,
            events,
            _kernel: kernel,
            base,
            a_tip,
            c_tip,
            a,
            b,
            c,
        })
    }

    pub fn value<T: FromSql>(&self, sql: &str) -> Result<T> {
        Ok(self.lab.sql.query_row(sql, [], |r| r.get(0))?)
    }

    pub fn row<T: FromSql>(&self, sql: &str, arg: &str) -> Result<T> {
        Ok(self.lab.sql.query_row(sql, [arg], |r| r.get(0))?)
    }

    pub fn gate(&self, card: &Card) -> Result<String> {
        Ok(contracts::gate_state(&self.lab.sql, &card.run, &card.card, 1)?.unwrap_or_default())
    }

    /// `(status, reason)` of the single notice addressed to `card`.
    pub fn notice(&self, card: &Card) -> Result<(String, String)> {
        Ok(self.lab.sql.query_row(
            "SELECT status,reason FROM contract_notices WHERE target_task_card_id=?1",
            [&card.card],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?)
    }

    pub fn harvested(&self, card: &Card, sha: &str) -> Result {
        self.lab.sql.execute(
            "INSERT INTO card_worktrees(id,run_id,task_card_id,attempt,path,base_sha,harvest_sha,state,
                created_at,updated_at)
             VALUES(?1,?2,?3,1,?4,?5,?6,'harvested',1,2)",
            params![
                new_id(),
                card.run,
                card.card,
                format!("k1-{}", card.card),
                self.base,
                sha
            ],
        )?;
        Ok(())
    }

    /// Record a finished, already dispatched execution span for `card`.
    pub async fn dispatched(&self, card: &Card) -> Result {
        let span = self
            .lab
            .db
            .create_span(NewSpan {
                turn_id: card.turn.clone(),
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
        self.lab.sql.execute(
            "UPDATE execution_spans SET state='done',dispatched_at=1,started_at=1,ended_at=2 WHERE id=?1",
            [&span],
        )?;
        self.lab.sql.execute(
            "UPDATE orchestration_steps SET span_id=?1,state='done' WHERE id=?2",
            params![span, card.step],
        )?;
        Ok(())
    }

    /// Dispatch the pending card through the real admission path.
    pub async fn dispatch(&self, card: &Card, scope: &str) -> Result<StepStarted> {
        self.lab.sql.execute(
            "UPDATE orchestration_runs SET state='execution',ended_at=NULL WHERE id=?1",
            [&card.run],
        )?;
        let spawn = StepSpawn {
            output_schema: None,
            turn_id: card.turn.clone(),
            parent_span_id: None,
            target: RunTarget {
                role: Role::Codex,
                alias: None,
                effort: None,
                node: None,
            },
            prompt: "Document every calculate() call site.".into(),
            refs: vec![],
            profile: RunProfile::SandboxWrite,
            seed: Some(SandboxSeed {
                run_id: card.run.clone(),
                project_root: self.lab.root.clone(),
                card_key: "TC-01".into(),
                attempt: 1,
                base_head: None,
                write_scope: vec![scope.into()],
            }),
        };
        Ok(self
            .runs
            .queue_contract_step_for_test(
                TestOnly::new(),
                &self.lab.db,
                self.rig.config.clone(),
                &self.runners,
                spawn,
                card.step.clone(),
            )
            .await?)
    }

    pub fn settle(&self, card: &Card) -> Result {
        self.lab.sql.execute(
            "UPDATE orchestration_runs SET state='completed',ended_at=2 WHERE id=?1",
            [&card.run],
        )?;
        Ok(())
    }

    pub fn enqueue(&self, card: &Card) -> Result<bool> {
        let tx = self.lab.sql.unchecked_transaction()?;
        let admitted = contracts::enqueue_for_test(TestOnly::new(), &tx, &card.card)?;
        tx.commit()?;
        Ok(admitted)
    }

    /// A queue host: scheduler, bisection, mediation and evidence loops on the same services.
    pub fn engine(&self) -> OrchestratorEngine {
        OrchestratorEngine::new(self.lab.db.clone(), self.runs.clone(), self.runners.clone())
            .with_write_locks(self.rig.locks.clone())
            .with_kernel_events(self.sink.clone())
    }

    pub async fn until(&self, condition: &str, seconds: u64) -> Result {
        let query = format!("SELECT ({condition})");
        for _ in 0..seconds * 20 {
            if self.value::<bool>(&query)? {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        Err(format!("Timed out waiting for {condition}\n{}", self.diagnostics()?).into())
    }

    pub fn diagnostics(&self) -> Result<String> {
        let mut out = String::new();
        for sql in [
            "SELECT group_concat(seq||':'||task_card_id||':'||source||':'||state,' | ') FROM merge_queue_entries",
            "SELECT group_concat(id||':'||state,' | ') FROM merge_queue_batches",
            "SELECT group_concat(COALESCE(result,'-')||':'||state||':'||COALESCE(mediation_run_id,'-'),' | ') FROM merge_queue_bisections",
            "SELECT group_concat(check_id||':'||state||':'||substr(integration_commit,1,8),' | ') FROM merge_queue_checks",
            "SELECT group_concat(kind||':'||state||':'||run_id,' | ') FROM decisions",
            "SELECT group_concat(id||':'||state||':'||COALESCE(error_message,''),' | ') FROM orchestration_runs",
            "SELECT group_concat(id||':'||exec_state||':'||run_id,' | ') FROM task_cards",
            "SELECT group_concat(state||':'||COALESCE(pause_reason,''),' | ') FROM merge_queues",
        ] {
            let line = self
                .value::<Option<String>>(sql)
                .unwrap_or_else(|e| Some(format!("<{e}>")));
            out.push_str(&format!("{sql}\n  => {}\n", line.unwrap_or_default()));
        }
        Ok(out)
    }

    /// Drain every kernel event published so far.
    pub async fn drain(&mut self) -> Vec<KernelEvent> {
        let mut seen = vec![];
        while let Ok(Some(event)) =
            tokio::time::timeout(Duration::from_millis(500), self.events.recv()).await
        {
            seen.push(event.payload);
        }
        seen
    }
}
