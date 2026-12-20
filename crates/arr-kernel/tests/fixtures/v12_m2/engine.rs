use super::{
    fake_exec,
    support::{Lab, Result as Test},
};
use arr_kernel::{
    aliases::model::AliasConfig,
    clock::now_utc_ms,
    companion::router::MethodServices,
    ipc::dto::*,
    kernel::KernelBuilder,
    orchestrator::{workflow::*, OrchestratorEngine},
    projects::write_lock::ProjectWriteLock,
    runner::contract::{
        AbortReason, AgentEvent, AgentEventStream, AgentInvokeRequest, ExecutionHandle, ExitInfo,
        RawLine, RunnerEvent, RunnerSet, Transport,
    },
    runs::{RunEvent, RunService},
    sandbox::worktree::WorktreeManager,
};
use arr_kernel_api::{
    exec::*, isolation::*, ActorContext, AppError, ErrorCode, KernelModule, ModuleManifest,
    Registrar,
};
use async_trait::async_trait;
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::{mpsc, Notify};

#[derive(Default, Clone)]
pub struct Fixture {
    pub paths: Arc<Mutex<Vec<PathBuf>>>,
    pub entered: Arc<Notify>,
    pub release: Arc<Notify>,
    pub block: bool,
}

fn failed() -> AppError {
    AppError::new(ErrorCode::SandboxViolation, "Harvest test fixture failed")
}

pub fn git(root: &Path, index: Option<&Path>, args: &[&str]) -> Result<Vec<u8>, AppError> {
    let mut cmd = Command::new("git");
    cmd.current_dir(root);
    for (key, _) in std::env::vars_os()
        .filter(|(key, _)| key.to_string_lossy().to_uppercase().starts_with("GIT_"))
    {
        cmd.env_remove(key);
    }
    if let Some(index) = index {
        cmd.env("GIT_INDEX_FILE", index);
    }
    let hooks = "core.hooksPath=disabled-hooks";
    let output = cmd
        .args([
            "-c",
            hooks,
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@localhost",
            "-c",
            "commit.gpgSign=false",
            "-c",
            "core.autocrlf=false",
        ])
        .args(args)
        .output()
        .map_err(|_| failed())?;
    if !output.status.success() {
        eprintln!(
            "Fixture Git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        return Err(failed());
    }
    Ok(output.stdout)
}

pub fn oid(bytes: Vec<u8>) -> Result<String, AppError> {
    String::from_utf8(bytes)
        .map(|value| value.trim_end().to_owned())
        .map_err(|_| failed())
}

#[async_trait]
impl IsolationProvider for Fixture {
    async fn provision_card_worktree(
        &self,
        _: &dyn ProcessLauncher,
        req: &ProvisionCard,
    ) -> Result<ProvisionedCard, AppError> {
        let card = &req.checkout;
        git(
            &card.project,
            None,
            &[
                "worktree",
                "add",
                "--detach",
                card.path.to_str().ok_or_else(failed)?,
                &card.base_sha,
            ],
        )?;
        self.paths
            .lock()
            .map_err(|_| failed())?
            .push(card.path.clone());
        self.entered.notify_one();
        if self.block {
            self.release.notified().await;
        }
        Ok(ProvisionedCard {
            base_sha: card.base_sha.clone(),
            notice: None,
        })
    }

    async fn harvest_card_worktree(
        &self,
        _: &dyn ProcessLauncher,
        card: &CardCheckout,
    ) -> Result<CardHarvest, AppError> {
        let temp = tempfile::tempdir().map_err(|_| failed())?;
        let index_path = temp.path().join("index");
        let index = Some(index_path.as_path());
        git(&card.path, index, &["read-tree", &card.base_sha])?;
        git(&card.path, index, &["add", "-A", "--", "."])?;
        let tree = oid(git(&card.path, index, &["write-tree"])?)?;
        let sha = oid(git(
            &card.path,
            index,
            &[
                "commit-tree",
                &tree,
                "-p",
                &card.base_sha,
                "-m",
                "Harvest fixture",
            ],
        )?)?;
        git(
            &card.path,
            None,
            &["update-ref", &card.harvest_ref, &sha, ""],
        )?;
        let diff = git(
            &card.path,
            None,
            &[
                "diff",
                "--binary",
                &format!("{}..{sha}", card.base_sha),
                "--",
            ],
        )?;
        Ok(CardHarvest {
            sha,
            diff,
            name_status: Vec::new(),
        })
    }

    async fn merge_to_run(&self, _: &dyn ProcessLauncher, req: &RunMerge) -> Result<(), AppError> {
        git(
            &req.checkout,
            None,
            &["cherry-pick", "-x", &req.harvest_sha],
        )?;
        Ok(())
    }

    async fn discard_or_retain(
        &self,
        _: &dyn ProcessLauncher,
        card: &CardCheckout,
        retain: bool,
    ) -> Result<(), AppError> {
        if !retain {
            // On Windows the verifier's first remove can unregister the worktree
            // but fail while deleting its admin directory. Check both postconditions.
            #[cfg(windows)]
            if matches!(fs::symlink_metadata(&card.path), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
            {
                let list = git(
                    &card.project,
                    None,
                    &["worktree", "list", "--porcelain", "-z"],
                )?;
                let path = card.path.to_str().ok_or_else(failed)?.replace('\\', "/");
                let registered = std::str::from_utf8(&list)
                    .map_err(|_| failed())?
                    .split('\0')
                    .filter_map(|field| field.strip_prefix("worktree "))
                    .any(|entry| entry.replace('\\', "/").eq_ignore_ascii_case(&path));
                if !registered {
                    return Ok(());
                }
            }
            git(
                &card.project,
                None,
                &[
                    "worktree",
                    "remove",
                    "--force",
                    card.path.to_str().ok_or_else(failed)?,
                ],
            )?;
        }
        Ok(())
    }

    async fn reconcile_orphans(
        &self,
        _: &dyn ProcessLauncher,
        _: &OrphanScan,
    ) -> Result<Vec<PathBuf>, AppError> {
        Ok(Vec::new())
    }
}

impl KernelModule for Fixture {
    fn manifest(&self) -> ModuleManifest {
        ModuleManifest {
            id: "harvest-fixture",
            version: "1",
            api: arr_kernel_api::API_REQ,
            requires: &[],
            provides: &[CAP_PROCESS, CAP_DRIVERS, CAP_ISOLATION],
        }
    }

    fn register(&self, r: &mut dyn Registrar) -> Result<(), AppError> {
        let launcher = fake_exec::fixtures(None).process()?.clone();
        let drivers: Arc<dyn DriverRegistry> = Arc::new(fake_exec::FakeDriverRegistry);
        let isolation: Arc<dyn IsolationProvider> = Arc::new(self.clone());
        r.provide_typed(CAP_PROCESS, Arc::new(launcher))?;
        r.provide_typed(CAP_DRIVERS, Arc::new(drivers))?;
        r.provide_typed(CAP_ISOLATION, Arc::new(isolation))?;
        Ok(())
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Barrier {
    Summary,
    Proposals,
    Slot,
    ParallelWrites,
    Checkout,
    None,
}

pub struct Replay {
    db: PathBuf,
    barrier: Barrier,
    pub calls: Mutex<Vec<(String, String)>>,
    pub started: Notify,
    pub release: Notify,
    pub writers: tokio::sync::Barrier,
}

#[async_trait]
impl Transport for Replay {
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
        let (id, kind): (String, String) = rusqlite::Connection::open(&self.db)
            .and_then(|db| {
                db.query_row(
                    "SELECT id,kind FROM orchestration_steps WHERE span_id=?1",
                    [&req.span_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
            })
            .map_err(|_| failed())?;
        let first = {
            let mut calls = self.calls.lock().map_err(|_| failed())?;
            calls.push((id, req.span_id.clone()));
            calls.len() == 1
        };
        let n = match self.barrier {
            Barrier::Summary if kind == "summary" => 10,
            Barrier::Proposals if !first && kind == "proposal" => 10,
            Barrier::Slot if first => {
                self.started.notify_one();
                self.release.notified().await;
                10
            }
            _ => 0,
        };
        let plan = json!({"summary":"plan","approach":[],"risks":[],"openQuestions":[],
            "taskCards":[{"key":"TC-01","title":"edit","goal":"edit","writeScope":["source.txt"],
            "acceptance":["done"],"dependsOn":[]} ]});
        let body = match kind.as_str() {
            "synthesis" | "proposal" => format!("```json arrangement-plan/v1\n{plan}\n```"),
            "execution" => {
                let path = req.cwd.join("source.txt");
                if self.barrier == Barrier::ParallelWrites {
                    fs::write(path, &req.span_id).map_err(|_| failed())?;
                    // Both writers must be live while the test inspects their checkouts.
                    self.writers.wait().await;
                    self.writers.wait().await;
                } else {
                    fs::write(path, "edited\n").map_err(|_| failed())?;
                }
                "edited".into()
            }
            _ => "done".into(),
        };
        let (tx, events) = mpsc::channel(2);
        let result = RunnerEvent::Parsed {
            raw: RawLine {
                stream: TranscriptStream::Stdout,
                bytes: b"budget fixture\n".to_vec(),
                received_at: now_utc_ms(),
            },
            events: vec![
                AgentEvent::Usage {
                    input: Some(0),
                    output: Some(n),
                    cached: None,
                },
                AgentEvent::Result {
                    final_text: Some(body),
                    is_error: false,
                    duration_ms: None,
                },
            ],
        };
        for event in [result, RunnerEvent::Exited(ExitInfo { code: Some(0) })] {
            tx.try_send(Ok(event)).map_err(|_| failed())?;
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

pub struct Rig {
    pub config: Arc<AliasConfig>,
    pub engine: Arc<OrchestratorEngine>,
    pub replay: Arc<Replay>,
    pub locks: ProjectWriteLock,
    pub fixture: Fixture,
    pub spans: Arc<Mutex<Vec<(String, SpanState)>>>,
    runs: RunService,
    runners: RunnerSet,
}

impl Rig {
    pub fn new(lab: &Lab, barrier: Barrier) -> Test<Self> {
        let mut caps = ExeCaps::default();
        caps.headless_edit.declared = Some(true);
        caps.headless_edit.verified = Some(arr_types::VerifiedBy {
            via: "probe:local".into(),
            at: 1,
            probe_version: ExeCaps::PROBE_VERSION,
        });
        caps.sandbox.declared = Some(arr_types::SandboxCap::Native {
            name: "workspace-write".into(),
            flags: vec!["--sandbox".into(), "workspace-write".into()],
        });
        caps.sandbox.verified = caps.headless_edit.verified.clone();
        lab.sql.execute(
            "INSERT OR IGNORE INTO exe_caps(executable_id,device_id,caps_json,probe_version,verified_via,verified_at)
             VALUES ('codex','local',?1,?2,'probe:local',1)",
            rusqlite::params![serde_json::to_string(&caps)?, ExeCaps::PROBE_VERSION],
        )?;

        let mut raw: Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../config/model-aliases.e2e.json"
        )))?;
        raw["executables"]["codex"]["command"] = json!(std::env::current_exe()?);
        raw["executables"]["agy"]["command"] = json!(std::env::current_exe()?);
        raw["executables"]["codex"]["maxConcurrent"] =
            json!(if barrier == Barrier::ParallelWrites {
                2
            } else {
                1
            });
        raw["routing"]["tiers"] = json!({});
        for role in ["controller", "claude", "gemini"] {
            raw["roles"][role] = raw["roles"]["codex"].clone();
        }
        let config = Arc::new(serde_json::from_value(raw)?);
        let fixture = Fixture {
            block: barrier == Barrier::Checkout,
            ..Default::default()
        };
        let kernel = KernelBuilder::new(lab.db.clone())
            .with_module(Arc::new(fixture.clone()))
            .build()?;
        let replay = Arc::new(Replay {
            db: lab.paths.db_path.clone(),
            barrier,
            calls: Mutex::default(),
            started: Notify::new(),
            release: Notify::new(),
            writers: tokio::sync::Barrier::new(3),
        });
        let spans = Arc::new(Mutex::new(Vec::new()));
        let stream = spans.clone();
        let runs = RunService::new(&lab.paths, move |event| {
            if let RunEvent::Span(span) = event {
                stream
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .push((span.id, span.state));
            }
        })
        .with_kernel(&kernel);
        let runners = RunnerSet::with_local(replay.clone()).with_exec(fake_exec::fake());
        let locks = ProjectWriteLock::default();
        let engine = Arc::new(
            OrchestratorEngine::new(lab.db.clone(), runs.clone(), runners.clone())
                .with_write_locks(locks.clone()),
        );
        Ok(Self {
            config,
            engine,
            replay,
            locks,
            fixture,
            spans,
            runs,
            runners,
        })
    }

    pub fn services(&self, lab: &Lab) -> MethodServices {
        MethodServices {
            config: self.config.clone(),
            engine: self.engine.clone(),
            runs: self.runs.clone(),
            runners: self.runners.clone(),
            locks: self.locks.clone(),
            worktrees: WorktreeManager::new(&lab.paths.data_dir)
                .with_exec(fake_exec::fixtures(None)),
        }
    }

    pub async fn start(&self, lab: &Lab, dag: bool, parallel: bool, writer: bool) -> Test<String> {
        let workflow_id = if dag {
            let mut template = builtin_layout_design_template();
            template.id = "budget-fixture".into();
            template.builtin = false;
            template.edges.clear();
            template.gates.clear();
            template.dispatcher.enabled = false;
            template
                .nodes
                .retain(|n| n.id == if writer { "executor" } else { "summarize" });
            let node = template.nodes.first_mut().ok_or("fixture node")?;
            node.role_slot = Some("codex".into());
            node.binding = Some(NodeBinding {
                driver_id: Some("codex".into()),
                ..Default::default()
            });
            if parallel {
                let mut second = node.clone();
                second.id = "second".into();
                template.nodes.push(second);
            }
            lab.db.save_workflow_template(template.clone()).await?;
            Some(template.id)
        } else {
            None
        };
        let req = OrchStartReq {
            session_id: "p1".into(),
            workflow_id,
            prompt: "Review.".into(),
            refs: vec![],
            mode: RouteMode::Auto,
            pins: Default::default(),
            review: Some(ReviewConfig {
                master: false,
                ..Default::default()
            }),
            budget: Some(RunBudgetReq { max_tokens: 10 }),
            confirm: None,
            execution: if writer {
                ExecutionMode::Sandbox
            } else {
                ExecutionMode::PlanOnly
            },
            write_isolation: None,
            isolation: None,
        };
        Ok(self.engine.start(self.config.clone(), req).await?.run_id)
    }

    pub async fn until(
        &self,
        run: &str,
        done: impl Fn(&OrchestrationRunView) -> bool,
    ) -> Test<OrchestrationRunView> {
        let mut last = String::new();
        for _ in 0..1500 {
            let view = self.engine.get(OrchGetReq { run_id: run.into() }).await?;
            if done(&view) {
                return Ok(view);
            }
            last = format!(
                "{:?} {:?} {:?}",
                view.state,
                view.error_message,
                view.steps
                    .iter()
                    .map(|s| (s.kind, s.state))
                    .collect::<Vec<_>>()
            );
            if view.ended_at.is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        Err(format!("run {run}: {last}").into())
    }

    pub async fn summary(&self, run: &str) -> Test<OrchestrationRunView> {
        self.until(run, |v| {
            v.state == OrchestrationState::AwaitingDecision
                && v.steps
                    .iter()
                    .any(|s| s.kind == StepKind::Summary && s.state == StepState::Done)
        })
        .await
    }

    pub async fn decide(&self, req: OrchDecideReq) -> Test<OrchestrationRunView> {
        Ok(self
            .engine
            .decide_as(ActorContext::desktop(), Some(self.config.clone()), req)
            .await?)
    }
}

pub fn decision(view: &OrchestrationRunView, choice: &str) -> Test<OrchDecideReq> {
    let d = view
        .decisions
        .iter()
        .find(|d| d.state == DecisionState::Pending)
        .ok_or("pending")?;
    let mut raw = json!({"runId":view.id,"decisionId":d.id,"rev":d.rev,
        "requestId":arr_kernel::ids::new_id(),"choice":choice});
    if choice == "raise_budget" {
        raw["options"] = json!({"newMaxTokens":20});
        let payload = json!({"runId":view.id,"decisionId":d.id,"rev":d.rev.to_string(),
            "choice":choice,"newMaxTokens":20,"note":null});
        raw["confirm"] = json!(arr_kernel::approval::confirm::issue(
            arr_kernel_api::ConfirmReason::BudgetOverride,
            arr_kernel_api::Tier::T2,
            &payload
        )?);
    }
    Ok(serde_json::from_value(raw)?)
}
