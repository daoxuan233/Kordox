#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[path = "../../../tools/test_support/fixture_sandbox.rs"]
mod fixture_sandbox;

use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

use arr_kernel::{
    aliases::model::AliasConfig,
    approval::guard::desktop_owner,
    error::{AppError, ErrorCode},
    ipc::dto::*,
    orchestrator::{events::fold, workflow::*, OrchestratorEngine},
    paths::AppPaths,
    runner::contract::*,
    runs::RunService,
    storage::{repo::run_event_blobs, Storage},
};
use async_trait::async_trait;
use rusqlite::Connection;
use serde::Serialize;
use serde_json::{json, Value};
use tokio::sync::{mpsc, Notify};

type Test<T = ()> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

#[derive(Clone, Copy, Debug, Serialize)]
struct Scenario {
    level: usize,
    verdict: usize,
    choice: usize,
    failure: usize,
    fault_step: u32,
    restart: bool,
    custom: bool,
    large: bool,
}

impl Scenario {
    fn seeded(mut seed: u64) -> Self {
        let mut next = || {
            seed = seed.wrapping_add(0x9e37_79b9_7f4a_7c15);
            let mut z = seed;
            z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
            (z ^ (z >> 31)) as usize
        };
        let level = next() % 3;
        let verdict = next() % 3;
        let choice = next() % 5;
        let failure = next() % 5;
        let restart = matches!(failure, 1 | 2) && next().is_multiple_of(4);
        let custom = failure == 0 && next().is_multiple_of(16);
        let large = next().is_multiple_of(32);
        let fault_step = 1 + (next() % 2) as u32;
        Self {
            level,
            verdict,
            choice,
            failure,
            fault_step,
            restart,
            custom,
            large,
        }
    }
}

fn failed() -> AppError {
    AppError::new(ErrorCode::ProcessSpawnFailed, "Parity fixture failure")
}

struct Script {
    path: PathBuf,
    scenario: Scenario,
    requests: Mutex<BTreeMap<u32, Vec<Value>>>,
    held: Mutex<BTreeMap<String, WorkerSender>>,
    entered: Notify,
}

type WorkerSender = mpsc::Sender<Result<RunnerEvent, AppError>>;

#[async_trait]
impl Transport for Script {
    fn id(&self) -> &str {
        "local"
    }

    async fn health_check(&self) -> Result<Vec<NodeStatus>, AppError> {
        Ok(vec![])
    }

    async fn abort(&self, handle: &ExecutionHandle, _: AbortReason) -> Result<(), AppError> {
        self.held
            .lock()
            .map_err(|_| failed())?
            .remove(&handle.span_id);
        Ok(())
    }

    async fn invoke(&self, req: AgentInvokeRequest) -> Result<AgentEventStream, AppError> {
        let conn = Connection::open(&self.path).map_err(|_| failed())?;
        let (run, seq, kind, attempt, round): (String, u32, String, u32, u32) = conn
            .query_row(
                "SELECT run_id,seq,kind,attempt,round FROM orchestration_steps WHERE span_id=?1",
                [&req.span_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .map_err(|_| failed())?;
        let first_attempt = {
            let mut requests = self.requests.lock().map_err(|_| failed())?;
            let attempts = requests.entry(seq).or_default();
            attempts.push(json!({
                "kind":kind,"attempt":attempt,"round":round,"role":req.resolved.role,
                "profile":req.profile,"alias":req.resolved.alias,"effort":req.resolved.effort,
                "model":req.resolved.cli_model,"node":req.resolved.node,
            }));
            attempts.len() == 1
        };
        let (tx, events) = mpsc::channel(2);
        let trial = self.scenario;
        if trial.failure == 3 {
            self.held
                .lock()
                .map_err(|_| failed())?
                .insert(req.span_id.clone(), tx);
            self.entered.notify_one();
            return Ok(AgentEventStream {
                cleanup: None,
                handle: ExecutionHandle {
                    span_id: req.span_id,
                },
                events,
            });
        }
        let broken =
            trial.failure == 2 && seq == trial.fault_step && first_attempt && kind == "proposal";
        let malformed =
            trial.failure == 1 && seq == trial.fault_step && first_attempt && kind == "proposal";
        let verdict = if round > 1 {
            "pass"
        } else {
            ["pass", "changes_requested", "blocking"][trial.verdict]
        };
        let plan = json!({"summary":"plan","approach":["inspect"],"risks":[],"openQuestions":[],
            "taskCards":[{"key":"TC-01","title":"one card","goal":"inspect","writeScope":["source.txt"],
                "acceptance":["done"],"dependsOn":[]}]});
        let block = |kind, value| format!("```json arrangement-{kind}/v1\n{value}\n```");
        let mut body = match kind.as_str() {
            _ if malformed => "not a structured plan".into(),
            "triage_review" => {
                json!({"level":(["L1","L2","L3"][trial.level]),"reason":"fixture"}).to_string()
            }
            "proposal" | "synthesis" | "card_revision" => block("plan", plan),
            "r1_review" => block("review", json!({"verdict":verdict,"points":[]})),
            "r2_review" => block(
                "review",
                json!({"verdict":verdict,"points":[],
                "cards":[{"key":"TC-01","verdict": if verdict == "pass" {"pass"} else {"returned"},"note":""}]}),
            ),
            _ => "fixture summary".into(),
        };
        if trial.large && kind == "proposal" && !malformed {
            body.push_str(&" ".repeat(17 * 1024));
        }
        let path = self.path.clone();
        tokio::spawn(async move {
            if let Ok(conn) = Connection::open(path) {
                // Admit both seats, then release model results in logical step order.
                while !tx.is_closed()
                    && conn
                        .query_row(
                            "SELECT EXISTS(SELECT 1 FROM orchestration_steps
                     WHERE run_id=?1 AND kind=?2 AND round=?3
                       AND (state='pending' OR (seq<?4 AND state='running')))",
                            rusqlite::params![run, kind, round, seq],
                            |row| row.get::<_, bool>(0),
                        )
                        .unwrap_or(false)
                {
                    tokio::time::sleep(Duration::from_millis(2)).await;
                }
            }
            if !broken {
                let _ = tx
                    .send(Ok(RunnerEvent::Parsed {
                        raw: RawLine {
                            stream: TranscriptStream::Stdout,
                            bytes: b"fixture\n".to_vec(),
                            received_at: 0,
                        },
                        events: vec![AgentEvent::Result {
                            final_text: Some(body),
                            is_error: false,
                            duration_ms: None,
                        }],
                    }))
                    .await;
            }
            let _ = tx
                .send(Ok(RunnerEvent::Exited(ExitInfo {
                    code: Some(i32::from(broken)),
                })))
                .await;
        });
        Ok(AgentEventStream {
            cleanup: None,
            handle: ExecutionHandle {
                span_id: req.span_id,
            },
            events,
        })
    }
}

struct Lab {
    db: Storage,
    paths: AppPaths,
    config: Arc<AliasConfig>,
    project: String,
    _dir: tempfile::TempDir,
}

impl Lab {
    async fn new() -> Test<Self> {
        let dir = tempfile::tempdir()?;
        let root = dunce::canonicalize(dir.path())?;
        let paths = AppPaths {
            data_dir: root.join("data"),
            db_path: root.join("data/db.sqlite"),
            log_dir: root.join("log"),
            config_dir: root.join("config"),
            aliases_path: root.join("aliases.json"),
            temp_dir: root.join("temp"),
            sandbox_work_dir: root.join("work"),
        };
        let repo = root.join("project");
        fs::create_dir(&repo)?;
        let db = Storage::init(&paths)?;
        fixture_sandbox::seed_codex(&Connection::open(&paths.db_path)?)?;
        let project = db
            .create_project("parity".into(), repo.to_string_lossy().into())
            .await?
            .id;
        let mut raw: Value =
            serde_json::from_str(include_str!("../../../config/model-aliases.e2e.json"))?;
        raw["executables"]["codex"]["command"] = json!(std::env::current_exe()?);
        raw["executables"]["codex"]["maxConcurrent"] = json!(2);
        raw["routing"]["tiers"] = json!({});
        for role in ["controller", "claude", "gemini"] {
            raw["roles"][role] = raw["roles"]["codex"].clone();
        }
        let mut template = builtin_layout_design_template();
        template.id = "parity-custom".into();
        template.builtin = false;
        template.dispatcher.enabled = false;
        template.edges.clear();
        template.gates.clear();
        template
            .nodes
            .retain(|node| node.kind == WorkflowNodeKind::Summarize);
        template.nodes[0].role_slot = Some("codex".into());
        db.save_workflow_template(template).await?;
        Ok(Self {
            db,
            paths,
            config: Arc::new(serde_json::from_value(raw)?),
            project,
            _dir: dir,
        })
    }

    fn engine(&self, script: Arc<Script>) -> OrchestratorEngine {
        OrchestratorEngine::new(
            self.db.clone(),
            RunService::new(&self.paths, |_| {}),
            RunnerSet::with_local(script).with_exec(fake_exec::fake()),
        )
    }

    async fn drive(&mut self, trial: Scenario) -> Test<Value> {
        let script = Arc::new(Script {
            path: self.paths.db_path.clone(),
            scenario: trial,
            requests: Mutex::default(),
            held: Mutex::default(),
            entered: Notify::new(),
        });
        let mut engine = self.engine(script.clone());
        let session = self
            .db
            .create_session(&self.project, "parity".into())
            .await?;
        let run = engine.start(self.config.clone(), OrchStartReq {
            session_id:session.id, workflow_id:trial.custom.then(|| "parity-custom".into()),
            prompt: ["typo", "Inspect the implementation and propose a validation plan.", "Refactor architecture migration database concurrency performance worktree authentication protocol across modules."][trial.level].into(),
            budget:None, refs:vec![], review:None, mode:RouteMode::Auto, pins:Default::default(),
            execution:ExecutionMode::PlanOnly, write_isolation:None, isolation:None, confirm:None,
        }).await?.run_id;
        if trial.failure == 3 {
            while script.held.lock().unwrap().len() < 2 {
                script.entered.notified().await;
            }
            engine
                .cancel(OrchCancelReq {
                    run_id: run.clone(),
                    reason: Some("fixture cancellation".into()),
                })
                .await?;
        }
        let mut restarted = false;
        let mut decisions = 0;
        let view = loop {
            let view = self.db.get_run_view(&run).await?;
            if matches!(
                view.state,
                OrchestrationState::Completed
                    | OrchestrationState::Failed
                    | OrchestrationState::Cancelled
            ) {
                break view;
            }
            if let Some(decision) = view
                .decisions
                .iter()
                .find(|decision| decision.state == DecisionState::Pending)
            {
                if decision.kind != DecisionKind::AppRestarted
                    && view
                        .steps
                        .iter()
                        .any(|step| step.state == StepState::Running)
                {
                    tokio::time::sleep(Duration::from_millis(2)).await;
                    continue;
                }
                if trial.restart && !restarted {
                    engine.shutdown().await;
                    self.db = Storage::init(&self.paths)?;
                    engine = self.engine(script.clone());
                    restarted = true;
                    continue;
                }
                let options = decision
                    .options
                    .iter()
                    .filter(|opt| !opt.requires_confirm && opt.disabled_reason.is_none())
                    .collect::<Vec<_>>();
                let choice = if decision.kind == DecisionKind::AppRestarted {
                    DecisionChoiceKind::Resume
                } else if decisions > 4 {
                    DecisionChoiceKind::Stop
                } else {
                    options[trial.choice % options.len()].choice
                };
                engine
                    .decide_as(
                        desktop_owner(),
                        Some(self.config.clone()),
                        OrchDecideReq {
                            request_id: format!("{run}-{}-{}", decision.id, decision.rev),
                            confirm: None,
                            run_id: run.clone(),
                            decision_id: decision.id.clone(),
                            rev: decision.rev,
                            choice,
                            options: None,
                            note: None,
                        },
                    )
                    .await?;
                if decision.kind != DecisionKind::AppRestarted {
                    decisions += 1;
                }
            } else {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        };
        engine.shutdown().await;
        let events = self.db.events_since(&run, 0, 10_000).await?;
        assert_eq!(
            events[0].payload["host"],
            if trial.custom { "dag" } else { "unified" }
        );
        let conn = Connection::open(&self.paths.db_path)?;
        let authority: (String, Option<String>) = conn.query_row(
            "SELECT event_authority,engine FROM orchestration_runs WHERE id=?1",
            [&run],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        assert_eq!(
            authority,
            (
                "primary".into(),
                Some(if trial.custom { "graph" } else { "standard" }.into())
            )
        );
        if trial.large && !trial.custom && trial.failure != 3 {
            assert!(
                events.iter().any(|event| {
                    event.kind == "plan.event" && event.payload["blob"].is_string()
                }),
                "large plan body was not stored as a checked blob"
            );
        }
        let mut events = events;
        for event in &mut events {
            if let Some(sha) = event.payload["blob"].as_str() {
                let bytes = run_event_blobs::get(&conn, &run, sha)?.ok_or("missing event blob")?;
                assert_eq!(Some(bytes.len() as u64), event.payload["bytes"].as_u64());
                event.payload = serde_json::from_slice(&bytes)?;
            }
        }
        let folded = fold(None, &events).map_err(|err| format!("fold: {err:?}"))?;
        assert_eq!(folded.state, view.state);
        if let Some(standard) = folded.standard {
            let journal: String = conn.query_row(
                "SELECT json_extract(output_json,'$._runtime') FROM orchestration_steps WHERE run_id=?1 AND seq=1",
                [&run], |r| r.get(0),
            )?;
            let journal: Value = serde_json::from_str(&journal)?;
            assert_eq!(journal["version"], 1);
            assert_eq!(journal["initial"], json!(standard.initial()));
            assert_eq!(journal["decision_ids"], json!(standard.decision_ids()));
            let entries = journal["events"].as_array().ok_or("checkpoint entries")?;
            let plans = events
                .iter()
                .filter(|event| event.kind == "plan.event")
                .collect::<Vec<_>>();
            assert_eq!(plans.len(), entries.len());
            for (event, logged) in plans.into_iter().zip(entries) {
                for key in [
                    "at",
                    "prereg",
                    "assessed",
                    "max_allowed",
                    "max_verified",
                    "action",
                ] {
                    assert_eq!(event.payload[key], logged[key], "journal field {key}");
                }
            }
            assert_eq!(standard.snapshot().state, view.state);
            assert_eq!(standard.snapshot().steps.len(), view.steps.len());
            for (step, projected) in standard.snapshot().steps.iter().zip(&view.steps) {
                assert_eq!(step.spawn.spec.kind, projected.kind);
                assert_eq!(step.state, projected.state);
            }
        }
        let mut ids = BTreeMap::from([(run.clone(), "run".to_owned())]);
        for step in &view.steps {
            ids.insert(step.id.clone(), format!("step-{}", step.seq));
            if let Some(span) = &step.span_id {
                ids.insert(span.clone(), format!("span-{}", step.seq));
            }
        }
        for event in &events {
            let bind = &event.payload["action"]["Bind"];
            if let (Some(span), Some(step), Some(dispatch)) = (
                bind["span_id"].as_str(),
                bind["step"][0].as_u64(),
                bind["step"][1].as_u64(),
            ) {
                ids.insert(span.into(), format!("span-{step}-{dispatch}"));
            }
        }
        for card in &view.task_cards {
            ids.insert(card.id.clone(), card.card_key.clone());
        }
        for (i, decision) in view.decisions.iter().enumerate() {
            ids.insert(decision.id.clone(), format!("decision-{i}"));
        }
        let reply = self
            .db
            .get_turn(&view.turn_id)
            .await?
            .and_then(|turn| turn.reply_text);
        let usage = self
            .db
            .list_spans(&view.session_id)
            .await?
            .into_iter()
            .filter(|span| span.view.turn_id == view.turn_id && span.view.usage.is_some())
            .map(|span| (span.view.id, span.view.usage))
            .collect::<Vec<_>>();
        // Worker writes and actor commits are independently scheduled. Preserve
        // the complete actor order and each worker's own order, not their race.
        let mut ledger = Vec::new();
        let mut worker_sequences = BTreeMap::<&str, Vec<&str>>::new();
        for event in &events {
            if event.payload.get("quota_scope").is_some() {
                let span = event.payload["span"]
                    .as_str()
                    .ok_or("worker event has no span")?;
                let slot = ids.get(span).ok_or("worker span has no logical binding")?;
                worker_sequences.entry(slot).or_default().push(&event.kind);
            } else {
                ledger.push(&event.kind);
            }
        }
        let mut projection = json!({
            "states": events.iter().filter(|e| e.kind.starts_with("run.")).map(|e| &e.payload["state"]).collect::<Vec<_>>(),
            "steps": view.steps,
            "cards": view.task_cards,
            "decisions": view.decisions,
            "spawn": *script.requests.lock().unwrap(),
            "events": {"ledger": ledger, "workers": worker_sequences},
            "final": {"state":view.state,"triage":view.triage,"error":view.error_code,
                "replans":view.replan_count,"reply":reply,"usage":usage},
        });
        normalize(&mut projection, &ids);
        assert_eq!(
            restarted, trial.restart,
            "fixture did not hit its restart point"
        );
        Ok(projection)
    }
}

fn normalize(value: &mut Value, ids: &BTreeMap<String, String>) {
    match value {
        Value::Object(map) => {
            for key in [
                "createdAt",
                "updatedAt",
                "startedAt",
                "endedAt",
                "resolvedAt",
                "queuedAt",
            ] {
                map.remove(key);
            }
            map.values_mut().for_each(|value| normalize(value, ids));
        }
        Value::Array(list) => list.iter_mut().for_each(|value| normalize(value, ids)),
        Value::String(text) => {
            if let Some(id) = ids.get(text) {
                text.clone_from(id);
            }
        }
        _ => {}
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn parity() -> Test {
    let one_seed = std::env::var("M3_PARITY_SEED")
        .ok()
        .map(|s| s.parse())
        .transpose()?;
    let seeds = one_seed.map_or(0..1024u64, |seed| seed..seed + 1);
    let mut differences = Vec::new();
    let approved: Vec<Value> =
        serde_json::from_str(include_str!("fixtures/v12_m3/parity/approved-diffs.json"))?;
    for entry in &approved {
        assert!(entry["receipt"]
            .as_str()
            .is_some_and(|s| !s.trim().is_empty()));
        assert!(entry["path"]
            .as_str()
            .is_some_and(|s| !s.is_empty() && !s.contains('*')));
        assert!(entry["scenario"].is_object());
    }
    let workers = if one_seed.is_some() { 1 } else { 16 };
    let golden: Arc<Value> = Arc::new(serde_json::from_str(include_str!(
        "fixtures/legacy/golden/parity.json"
    ))?);
    assert_eq!(golden["seeds"].as_array().unwrap().len(), 1024);
    let mut tasks = tokio::task::JoinSet::new();
    for worker in 0..workers {
        let golden = golden.clone();
        let shard = seeds.clone().skip(worker).step_by(workers);
        tasks.spawn(async move {
            let mut lab = Lab::new().await?;
            let mut differences = Vec::new();
            for seed in shard {
                let index = golden["seeds"][seed as usize]
                    .as_u64()
                    .ok_or("no archived seed")?;
                differences
                    .extend(compare(&mut lab, seed, &golden["projections"][index as usize]).await);
            }
            Ok::<_, Box<dyn std::error::Error + Send + Sync>>(differences)
        });
    }
    while let Some(result) = tasks.join_next().await {
        differences.extend(result??);
    }
    differences.sort_by_key(|diff| diff["seed"].as_u64());
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target/v12_m3_parity");
    fs::create_dir_all(&dir)?;
    fs::write(
        dir.join("diff-table.json"),
        serde_json::to_vec_pretty(&differences)?,
    )?;
    let unapproved = differences.iter().find(|diff| {
        !approved
            .iter()
            .any(|entry| entry["path"] == diff["path"] && entry["scenario"] == diff["scenario"])
    });
    assert!(unapproved.is_none(), "unapproved difference: {unapproved:?}\nReproduce with M3_PARITY_SEED=<seed> cargo test -p arr-kernel --test v12_m3_dual_host_parity");
    Ok(())
}

async fn compare(lab: &mut Lab, seed: u64, legacy: &Value) -> Vec<Value> {
    let scenario = Scenario::seeded(seed);
    let unified = tokio::time::timeout(Duration::from_secs(120), async {
        let unified = lab.drive(scenario).await?;
        if scenario.restart {
            let uninterrupted = lab
                .drive(Scenario {
                    restart: false,
                    ..scenario
                })
                .await?;
            assert_eq!(
                uninterrupted["final"], unified["final"],
                "cross-host recovery diverged; seed={seed}"
            );
        }
        Ok::<_, Box<dyn std::error::Error + Send + Sync>>(unified)
    })
    .await
    .unwrap_or_else(|_| panic!("timeout seed={seed}: {scenario:?}"))
    .unwrap_or_else(|e| panic!("seed={seed}: {scenario:?}: {e}"));
    [
            "states",
            "steps",
            "cards",
            "decisions",
            "spawn",
            "events",
            "final",
        ].into_iter().filter(|path| legacy[*path] != unified[*path]).map(|path|
            json!({"seed":seed,"scenario":scenario,"path":path,"legacy":legacy[path],"unified":unified[path]})
        ).collect()
}
