use std::{
    fs,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use arr_kernel::{
    approval::confirm,
    ipc::dto::*,
    kernel::{Kernel, KernelBuilder},
    orchestrator::OrchestratorEngine,
    runner::contract::{
        AbortReason, AgentEventStream, AgentInvokeRequest, ExecutionHandle, RunnerSet, Transport,
    },
    runs::RunService,
    storage::repo::{
        approval_audit::{self, AuditEntry},
        verify_profiles::{mark_trusted, VerifyProfileSource},
    },
};
use arr_kernel_api::{
    exec::{ProcessLauncher, SpawnSpec},
    verify::*,
    ActorContext, AppError, ConfirmReason, ErrorCode, KernelModule, ModuleManifest, Registrar,
    TestOnly, Tier,
};
use arr_types::{runner::contract::RawLine, types::TranscriptStream};
use async_trait::async_trait;
use rusqlite::params;
use serde_json::{json, Value};

use crate::{
    engine::{self, Barrier, Rig},
    fake_exec, race,
    support::{Lab, Result as Test},
};

pub const PROFILE: &str =
    "version = 1\n[[check]]\nid = \"edges\"\nlevel = \"unit\"\nrun = [\"edge-runner\"]\n";
pub const DIR: &str = ".kordox/race/tests";

struct Cli(Arc<engine::Replay>, &'static [&'static str]);
#[async_trait]
impl Transport for Cli {
    fn id(&self) -> &str {
        self.0.id()
    }
    async fn health_check(&self) -> Result<Vec<NodeStatus>, AppError> {
        self.0.health_check().await
    }
    async fn abort(&self, h: &ExecutionHandle, r: AbortReason) -> Result<(), AppError> {
        self.0.abort(h, r).await
    }
    async fn invoke(&self, req: AgentInvokeRequest) -> Result<AgentEventStream, AppError> {
        let root = req.cwd.clone();
        let stream = self.0.invoke(req).await?;
        let author = self
            .1
            .iter()
            .enumerate()
            .find(|(i, _)| root.ends_with(format!("TC-{:02}-a1", i + 1)))
            .map(|(_, seat)| *seat)
            .expect("unknown race seat");
        let tests = root.join(DIR).join(author);
        fs::create_dir_all(&tests)
            .and_then(|_| {
                if author == "w" {
                    return fs::write(tests.join("fresh.txt"), author);
                }
                fs::write(tests.join("z.txt"), b"last")?;
                fs::write(tests.join("edge.txt"), author)
            })
            .and_then(|_| fs::rename(root.join("source.txt"), root.join(format!("impl-{author}"))))
            .map_err(|_| AppError::new(ErrorCode::InvalidArgument, "test CLI"))?;
        Ok(stream)
    }
}

#[derive(Default)]
pub struct Probe {
    pub launcher: Arc<fake_exec::FakeProcessLauncher>,
    pub calls: AtomicUsize,
    pub direct: AtomicUsize,
    pub malformed: bool,
    seats: &'static [&'static str],
    pub seen: Mutex<Vec<(String, String)>>,
}

#[derive(Clone)]
struct Module(Arc<Probe>);
impl KernelModule for Module {
    fn manifest(&self) -> ModuleManifest {
        ModuleManifest {
            id: "race-check",
            version: "1",
            api: arr_kernel_api::API_REQ,
            requires: &[],
            provides: &[CAP_VERIFIER],
        }
    }
    fn register(&self, r: &mut dyn Registrar) -> Result<(), AppError> {
        let verifier: Arc<dyn VerifierProvider> = self.0.clone();
        r.provide_typed(CAP_VERIFIER, Arc::new(verifier))
    }
}

#[async_trait]
impl VerifierProvider for Probe {
    fn parse_profile(&self, config: &str) -> Result<VerifyProfileSpec, AppError> {
        assert_eq!(
            config.replace("\r\n", "\n"),
            PROFILE,
            "not the anchor check"
        );
        Ok(VerifyProfileSpec {
            version: 1,
            defaults: Default::default(),
            worktree: Default::default(),
            checks: vec![VerifyCheckSpec {
                id: "edges".into(),
                level: VerifyLevel::Unit,
                run: vec!["edge-runner".into()],
                timeout_secs: Some(41),
                when_changed: vec![],
            }],
        })
    }
    async fn run_check(
        &self,
        process: &dyn ProcessLauncher,
        request: VerifyInvocation<'_>,
        log: &mut VerifyLogSink<'_>,
    ) -> Result<VerifyCheckOutcome, AppError> {
        let root = request.worktree;
        if !std::ptr::addr_eq(process, self.launcher.as_ref() as &dyn ProcessLauncher) {
            self.direct.fetch_add(1, Ordering::SeqCst);
            return Err(AppError::new(ErrorCode::GuardForbidden, "wrong launcher"));
        }
        let mut child = process
            .spawn(SpawnSpec::new(
                "edge-runner".into(),
                root.into(),
                request.env,
            ))
            .await?;
        child.wait().await?;
        if root.ends_with("checkout") && root.ancestors().any(|p| p.ends_with("verifier-worktrees"))
        {
            assert_eq!(request.check.id, "edges");
            assert_eq!(request.timeout, Duration::from_secs(41));
            assert!(!root.join("poison").exists());
            fs::write(root.join("poison"), b"check residue").unwrap();
            let implementation = self
                .seats
                .iter()
                .copied()
                .find(|seat| root.join(format!("impl-{seat}")).exists())
                .expect("missing implementation");
            let tests = root.join(DIR);
            assert!(!tests.join("w/old.txt").exists());
            let names: Vec<_> = fs::read_dir(&tests)
                .unwrap()
                .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
                .collect();
            if self.seats.len() == 3 && !names.contains(&implementation.to_owned()) {
                assert_eq!(names.len(), 2);
            } else {
                assert_eq!(names.len(), 1);
            }
            self.calls.fetch_add(1, Ordering::SeqCst);
            let mut report = String::from("<testsuites>");
            for author in &names {
                let file = if author == "w" {
                    "fresh.txt"
                } else {
                    "edge.txt"
                };
                assert_eq!(
                    &fs::read_to_string(tests.join(author).join(file)).unwrap(),
                    author
                );
                let mut seen = self.seen.lock().unwrap();
                let pair = (implementation.into(), author.clone());
                let second = seen.contains(&pair);
                seen.push(pair);
                let fail = "<failure message=\"bounds\"/>";
                let bad = implementation == "b" && author == "a";
                let xml = if self.malformed && bad {
                    "<testsuite><testcase name='truncated'/>".to_string()
                } else if author == "c" {
                    format!(
                        "<testsuite name='c'><testcase name='single'>{}</testcase></testsuite>",
                        if implementation == "c" { "" } else { fail }
                    )
                } else {
                    include_str!("cases.xml")
                        .replace("AUTHOR", author)
                        .replace(
                            "FLAKY",
                            if second && implementation != author {
                                fail
                            } else {
                                ""
                            },
                        )
                        .replace("SELF", if implementation == author { fail } else { "" })
                        .replace("ONE", if bad { fail } else { "" })
                        .replace("TWO", if bad { fail } else { "" })
                };
                report.push_str(&xml);
            }
            report.push_str("</testsuites>");
            for chunk in report.as_bytes().chunks(37) {
                log(RawLine {
                    stream: TranscriptStream::Stdout,
                    bytes: chunk.to_vec(),
                    received_at: 1,
                })?;
            }
        }
        Ok(VerifyCheckOutcome {
            status: VerifyCheckStatus::Passed,
            exit_code: Some(0),
        })
    }
}

async fn trust(lab: &mut Lab, project: &str) -> Test {
    let profile = lab
        .db
        .insert_verify_profile_snapshot(project, VerifyProfileSource::RepoFile, PROFILE)
        .await?;
    let actor = ActorContext::desktop().fill_request_id("race-trust".into());
    let gate = confirm::issue(
        ConfirmReason::VerifyTrust,
        Tier::T2,
        &json!({"decisionId":"verify-trust","rev":"0","profileId":profile.id,"configSha256":profile.config_sha256,
        "commandDetails":"Verify","channel":"desktop"}),
    )?;
    let tx = lab.sql.transaction()?;
    tx.execute(
        "UPDATE orchestration_runs SET verify_profile_id=?1 WHERE id=?2",
        params![profile.id, lab.runs[0]],
    )?;
    tx.execute("INSERT INTO decisions(id,run_id,kind,state,title,context_json,options_json,choice,
            choice_json,actor,actor_channel,request_id,created_at,resolved_at,rev)
         VALUES ('verify-trust',?2,'verify_untrusted','resolved','Confirm',json_quote('Verify'),'[]',
            'trust_and_run',?1,'user','desktop','race-trust',1,2,1)",params![json!({"confirm":gate}).to_string(),lab.runs[0]])?;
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
            request_id: Some("race-trust".into()),
            outcome: "succeeded".into(),
            detail: json!({"config_sha256":profile.config_sha256,"runId":lab.runs[0],"decisionId":"verify-trust","confirm":gate}),
            occurred_at: 2,
        },
    )?;
    mark_trusted(&tx, project, &profile.id, &actor, seq)?;
    tx.commit()?;
    Ok(())
}

pub struct Match {
    pub lab: Lab,
    pub rig: Rig,
    pub probe: Arc<Probe>,
    pub id: String,
    pub kernel: Kernel,
    pub runs: RunService,
    pub runners: RunnerSet,
}
impl Match {
    pub async fn start(malformed: bool) -> Test<Self> {
        Self::launch(malformed, false).await
    }
    pub async fn launch(malformed: bool, three_seats: bool) -> Test<Self> {
        let seats: &[&str] = if three_seats {
            &["a", "b", "c"]
        } else {
            &["a", "b"]
        };
        Self::with_seats(malformed, seats, &[]).await
    }
    pub async fn with_seats(
        malformed: bool,
        seats: &'static [&'static str],
        baseline: &[(&str, &str)],
    ) -> Test<Self> {
        let mut lab = Lab::new()?;
        engine::git(&lab.root, None, &["init"])?;
        engine::git(
            &lab.root,
            None,
            &["config", "--local", "core.autocrlf", "false"],
        )?;
        fs::create_dir(lab.root.join(".kordox"))?;
        fs::write(lab.root.join(".kordox/verify.toml"), PROFILE)?;
        for (name, bytes) in baseline {
            let path = lab.root.join(DIR).join(name);
            fs::create_dir_all(path.parent().unwrap())?;
            fs::write(path, bytes)?;
        }
        engine::git(&lab.root, None, &["add", "."])?;
        engine::git(&lab.root, None, &["commit", "-m", "base"])?;
        let project = arr_kernel::ids::new_id();
        let tx = lab.sql.transaction()?;
        tx.pragma_update(None, "defer_foreign_keys", true)?;
        tx.execute("UPDATE projects SET id=?1 WHERE id='p1'", [&project])?;
        tx.execute(
            "UPDATE sessions SET project_id=?1 WHERE project_id='p1'",
            [&project],
        )?;
        tx.execute(
            "UPDATE orchestration_runs SET project_id=?1 WHERE project_id='p1'",
            [&project],
        )?;
        tx.commit()?;
        trust(&mut lab, &project).await?;
        let mut rig = Rig::new(&lab, Barrier::None)?;
        let probe = Arc::new(Probe {
            malformed,
            seats,
            ..Default::default()
        });
        let kernel = KernelBuilder::new(lab.db.clone())
            .with_module(Arc::new(rig.fixture.clone()))
            .with_module(Arc::new(Module(probe.clone())))
            .build()?;
        let runs = RunService::new(&lab.paths, |_| {})
            .with_kernel(&kernel)
            .with_verifier_launcher(probe.launcher.clone());
        let runners = RunnerSet::with_local(Arc::new(Cli(rig.replay.clone(), seats)))
            .with_exec(fake_exec::fake());
        rig.engine = Arc::new(
            OrchestratorEngine::new(lab.db.clone(), runs.clone(), runners.clone())
                .with_write_locks(rig.locks.clone()),
        );
        let mut spec = race::request()?.spec;
        spec.project_id = project;
        spec.adversarial.enabled = true;
        spec.adversarial.check_id = Some("edges".into());
        spec.seats = seats
            .iter()
            .map(|&seat| arr_ccp::wire::RaceSeat {
                seat_id: seat.into(),
                model: "sol".into(),
            })
            .collect();
        let launched = rig.engine.race_start(rig.config.clone(), spec).await?;
        assert_ne!(launched.workflow_id, race::HASH);
        let id = launched.run_id;
        let view = rig
            .until(&id, |v| {
                v.ended_at.is_some() || v.state == OrchestrationState::AwaitingDecision
            })
            .await?;
        assert_eq!(
            view.state,
            OrchestrationState::Completed,
            "{:?}, {:?}",
            view.error_message,
            view.decisions.iter().map(|d| &d.title).collect::<Vec<_>>()
        );
        assert_eq!(view.task_cards.len(), seats.len());
        for card in &view.task_cards {
            assert!(card.goal.contains(&format!("{DIR}/{}/", card.title)));
            assert_eq!(card.verify_state, Some(VerifyState::Passed));
        }
        // The actor has finished; the judge must not depend on its checkout.
        if seats.len() == 2 {
            rig.engine.stop().await;
            rig.engine = Arc::new(OrchestratorEngine::new(
                lab.db.clone(),
                runs.clone(),
                runners.clone(),
            ));
        }
        probe.launcher.calls.store(0, Ordering::SeqCst);
        Ok(Self {
            lab,
            rig,
            probe,
            id,
            kernel,
            runs,
            runners,
        })
    }
    pub async fn tick(&self) -> Test {
        self.rig
            .engine
            .reconcile_races_for_test(TestOnly::new(), 1000, false)
            .await?;
        Ok(())
    }
    pub fn count(&self, q: &str) -> Test<i64> {
        race::count(&self.lab, q)
    }
    pub fn event(&self) -> Test<Value> {
        Ok(serde_json::from_str(&self.lab.sql.query_row(
            "SELECT payload_json FROM run_events WHERE kind='race.scored' AND run_id=?1",
            [&self.id],
            |r| r.get::<_, String>(0),
        )?)?)
    }
}
