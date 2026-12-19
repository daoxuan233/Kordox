#[allow(dead_code)]
#[path = "fixtures/v12_m2/engine.rs"]
mod engine;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
pub mod support;

pub mod harness {
    use super::{
        engine, fake_exec,
        support::{Lab, Result},
    };
    use arr_kernel::{
        clock::now_utc_ms, ipc::dto::*, kernel::KernelBuilder, orchestrator::OrchestratorEngine,
        runner::contract::*, runs::RunService, storage::repo::spans::SessionBinding,
    };
    use arr_kernel_api::{
        exec::ProcessLauncher,
        isolation::*,
        sandbox::{FsStrength, NetEnforce, SandboxCaps, SandboxKind},
        AppError, ErrorCode, KernelModule, ModuleManifest, Registrar,
    };
    use serde_json::json;
    use std::{
        fs,
        path::PathBuf,
        sync::{
            atomic::{AtomicUsize, Ordering},
            Arc, Mutex,
        },
        time::Duration,
    };
    use tokio::sync::mpsc;

    #[derive(Clone, Copy)]
    pub enum Target {
        Local,
        Legacy,
        Modern,
        LateCaps,
        Cooled,
    }

    #[derive(Default)]
    pub struct Calls(pub Mutex<Vec<(String, String)>>);

    #[derive(Clone, Copy)]
    pub enum Writer {
        Dirty,
        Clean,
        Direct,
        NonQuota,
        Dropped,
    }

    #[derive(Default)]
    pub struct Retention {
        pub discards: AtomicUsize,
        pub limit_at: Mutex<Option<i64>>,
        pub resumed: Mutex<Option<(String, i64)>>,
    }

    #[derive(Clone)]
    struct IsolationFixture {
        inner: engine::Fixture,
        retention: Arc<Retention>,
    }

    #[async_trait::async_trait]
    impl IsolationProvider for IsolationFixture {
        async fn provision_card_worktree(
            &self,
            process: &dyn ProcessLauncher,
            req: &ProvisionCard,
        ) -> std::result::Result<ProvisionedCard, AppError> {
            if let Some(reference) = req.checkout.shadow_ref() {
                let checkout = CardCheckout {
                    harvest_ref: reference,
                    ..req.checkout.clone()
                };
                let snapshot = self.inner.harvest_card_worktree(process, &checkout).await?;
                return Ok(ProvisionedCard {
                    base_sha: snapshot.sha,
                    notice: None,
                });
            }
            self.inner.provision_card_worktree(process, req).await
        }

        async fn harvest_card_worktree(
            &self,
            process: &dyn ProcessLauncher,
            card: &CardCheckout,
        ) -> std::result::Result<CardHarvest, AppError> {
            self.inner.harvest_card_worktree(process, card).await
        }

        async fn merge_to_run(
            &self,
            process: &dyn ProcessLauncher,
            request: &RunMerge,
        ) -> std::result::Result<(), AppError> {
            self.inner.merge_to_run(process, request).await
        }

        async fn discard_or_retain(
            &self,
            process: &dyn ProcessLauncher,
            card: &CardCheckout,
            retain: bool,
        ) -> std::result::Result<(), AppError> {
            if !retain {
                self.retention.discards.fetch_add(1, Ordering::SeqCst);
            }
            self.inner.discard_or_retain(process, card, retain).await
        }

        async fn reconcile_orphans(
            &self,
            process: &dyn ProcessLauncher,
            request: &OrphanScan,
        ) -> std::result::Result<Vec<PathBuf>, AppError> {
            self.inner.reconcile_orphans(process, request).await
        }
    }

    impl KernelModule for IsolationFixture {
        fn manifest(&self) -> ModuleManifest {
            self.inner.manifest()
        }

        fn register(&self, r: &mut dyn Registrar) -> std::result::Result<(), AppError> {
            use arr_kernel_api::exec::{DriverRegistry, CAP_DRIVERS, CAP_PROCESS};
            let launcher = fake_exec::fixtures(None).process()?.clone();
            let drivers: Arc<dyn DriverRegistry> = Arc::new(fake_exec::FakeDriverRegistry);
            let isolation: Arc<dyn IsolationProvider> = Arc::new(self.clone());
            r.provide_typed(CAP_PROCESS, Arc::new(launcher))?;
            r.provide_typed(CAP_DRIVERS, Arc::new(drivers))?;
            r.provide_typed(CAP_ISOLATION, Arc::new(isolation))?;
            Ok(())
        }
    }

    struct Replay {
        local: bool,
        modern: bool,
        late_caps: bool,
        scope: Option<String>,
        calls: Arc<Calls>,
        writer: Option<(Writer, Arc<Retention>, PathBuf)>,
    }

    #[async_trait::async_trait]
    impl Transport for Replay {
        fn id(&self) -> &str {
            if self.local {
                "local"
            } else {
                "lan"
            }
        }
        fn cached_sandbox_caps(&self, _: &str) -> Option<SandboxCaps> {
            if self.late_caps && self.calls.0.lock().ok()?.is_empty() {
                return None;
            }
            self.modern.then_some(SandboxCaps {
                kind: SandboxKind::Seatbelt,
                fs: FsStrength::Standard,
                net: NetEnforce::ProxyOnly,
                local_sockets: false,
                userns: false,
                landlock_abi: None,
                probe_version: 3,
            })
        }
        fn cached_node_quota_scope(&self, _: &str, _: &str, _: &str, _: &str) -> Option<String> {
            self.scope.clone()
        }
        async fn health_check(&self) -> std::result::Result<Vec<NodeStatus>, AppError> {
            panic!("hot switch must not check live device health");
        }
        async fn probe_live(
            &self,
            _: &str,
            _: arr_cnp::node::LiveProbeRequest,
        ) -> std::result::Result<arr_cnp::node::LiveProbeResult, AppError> {
            panic!("hot switch must not probe live quotas");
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
            let bad = || AppError::new(ErrorCode::InvalidArgument, "Invalid switch fixture");
            let first = {
                let mut calls = self.calls.0.lock().map_err(|_| bad())?;
                let first = calls.is_empty();
                calls.push((
                    req.resolved.node,
                    std::fs::read_to_string(req.prompt_file).map_err(|_| bad())?,
                ));
                first
            };
            let (tx, events) = mpsc::channel(2);
            let event = if first {
                let mut value = json!({
                    "kind":"error","code":"PROCESS_EXIT_NONZERO","message":"limited",
                    "provider":{"origin":{"parser":"codex-exec-json","record":"turn.failed",
                        "parser_version":1,"text_source":"terminal"},
                        "http_status":429,"rule_id":"structured.v1.http_429"}
                });
                if let Some((writer, trace, _)) = &self.writer {
                    assert_eq!(req.profile, RunProfile::SandboxWrite);
                    if !matches!(writer, Writer::Clean) {
                        fs::write(req.cwd.join("partial.txt"), b"partial\n").map_err(|_| bad())?;
                    }
                    match writer {
                        Writer::NonQuota => value["provider"] = serde_json::Value::Null,
                        Writer::Direct => {
                            value["provider"]["provider_code"] = json!("quota_exhausted");
                            value["provider"]["rule_id"] = json!("structured.v1.quota_exhausted");
                        }
                        _ => (),
                    }
                    *trace.limit_at.lock().map_err(|_| bad())? = Some(now_utc_ms());
                }
                serde_json::from_value(value).map_err(|_| bad())?
            } else {
                if let Some((writer, trace, db_path)) = &self.writer {
                    assert_eq!(req.profile, RunProfile::SandboxWrite);
                    assert_eq!(trace.discards.load(Ordering::SeqCst), 0);
                    assert_eq!(
                        fs::read(req.cwd.join("partial.txt")).map_err(|_| bad())?,
                        if matches!(writer, Writer::Clean) {
                            b"before\n".as_slice()
                        } else {
                            b"partial\n"
                        },
                    );
                    let conn = rusqlite::Connection::open(db_path).map_err(|_| bad())?;
                    let checkpoint = conn.query_row(
                        "SELECT w.harvest_sha,w.updated_at FROM orchestration_steps s
                         JOIN card_worktrees w ON w.task_card_id=s.task_card_id AND w.attempt=s.attempt-1
                         WHERE s.span_id=?1 AND w.state='harvested' AND w.discarded_at IS NULL",
                        [&req.span_id], |r| Ok((r.get(0)?, r.get(1)?)),
                    ).map_err(|_| bad())?;
                    *trace.resumed.lock().map_err(|_| bad())? = Some(checkpoint);
                    fs::write(req.cwd.join("finished.txt"), b"finished\n").map_err(|_| bad())?;
                }
                AgentEvent::Result {
                    final_text: Some("Complete".into()),
                    is_error: false,
                    duration_ms: None,
                }
            };
            tx.try_send(Ok(RunnerEvent::Parsed {
                raw: RawLine {
                    stream: TranscriptStream::Stdout,
                    bytes: if first {
                        b"Progress marker\naccount_id=private-account\ntoken=private-token\n"
                            .to_vec()
                    } else {
                        b"Complete\n".to_vec()
                    },
                    received_at: 1,
                },
                events: vec![event],
            }))
            .map_err(|_| bad())?;
            if !first || !matches!(self.writer, Some((Writer::Dropped, _, _))) {
                tx.try_send(Ok(RunnerEvent::Exited(ExitInfo {
                    code: Some(i32::from(first)),
                })))
                .map_err(|_| bad())?;
            }
            Ok(AgentEventStream {
                handle: ExecutionHandle {
                    span_id: req.span_id,
                },
                events,
                cleanup: None,
            })
        }
    }

    pub async fn run(lab: &Lab, target: Target) -> Result<(OrchestrationRunView, Arc<Calls>)> {
        run_mode(lab, target, None).await
    }

    pub async fn run_writer(
        lab: &Lab,
        target: Target,
        writer: Writer,
    ) -> Result<(OrchestrationRunView, Arc<Calls>, Arc<Retention>)> {
        // libtest runs this shared harness concurrently. Avoid competing Git
        // processes from the other writer fixtures in the V3-07 samples.
        static WRITERS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let _writer = WRITERS.lock().await;
        let trace = Arc::new(Retention::default());
        let (view, calls) = run_mode(lab, target, Some((writer, trace.clone()))).await?;
        Ok((view, calls, trace))
    }

    async fn run_mode(
        lab: &Lab,
        target: Target,
        writer: Option<(Writer, Arc<Retention>)>,
    ) -> Result<(OrchestrationRunView, Arc<Calls>)> {
        let rig = engine::Rig::new(lab, engine::Barrier::None)?;
        let mut config = (*rig.config).clone();
        config.aliases.get_mut("sol").ok_or("sol")?.account =
            (!matches!(target, Target::Cooled)).then(|| "private-account".into());
        let calls = Arc::new(Calls::default());
        let writer_replay = writer
            .as_ref()
            .map(|(mode, trace)| (*mode, trace.clone(), lab.paths.db_path.clone()));
        let mut runners = RunnerSet::with_local(Arc::new(Replay {
            local: true,
            modern: false,
            late_caps: false,
            scope: None,
            calls: calls.clone(),
            writer: writer_replay.clone(),
        }))
        .with_exec(fake_exec::fake());
        if matches!(target, Target::Local) {
            let mut alias = config.aliases["sol"].clone();
            alias.account = Some("other-account".into());
            config.aliases.insert("alternate".into(), alias);
            for role in config.roles.values_mut() {
                role.aliases.push("alternate".into());
            }
        } else {
            let peer =
                arr_cnp::crypto::Identity::from_pkcs8(&arr_cnp::crypto::Identity::generate()?)?;
            let peer_id = peer.fingerprint();
            config.runners.insert(
                "lan".into(),
                serde_json::from_value(json!({"display":"LAN","enabled":true}))?,
            );
            if writer.is_none() {
                config.nodes.insert(peer_id.clone(), serde_json::from_value(json!({
                    "display":"Peer","runner":"lan","enabled":true,"providers":["openai"],"agents":["codex"]
                }))?);
                for role in config.roles.values_mut() {
                    role.nodes.push(peer_id.clone());
                }
            }
            lab.db
                .upsert_device(
                    serde_json::from_value(json!({
                        "id":peer_id,"displayName":"Peer","os":"linux","arch":"x86_64",
                        "pubkey":peer.public_key(),
                        "endpoint":{"kind":"lan","address":"127.0.0.1:12345"},
                        "enabled":true,"lastSeenAt":arr_kernel::clock::now_utc_ms()
                    }))?,
                    writer.as_ref().map(|_| {
                        vec![arr_cnp::node::DriverProbeResult {
                            driver_id: "codex".into(),
                            resolved_path: "/fixture/codex".into(),
                            version: None,
                            models: vec!["gpt-6.2-sol".into()],
                            providers: vec!["openai".into()],
                            last_probed_at: now_utc_ms(),
                        }]
                    }),
                )
                .await?;
            if writer.is_some() {
                lab.db
                    .record_cnp_protocol(&peer_id, arr_cnp::rpc::SANDBOX_PROTOCOL_VERSION)
                    .await?;
            }
            lab.sql.execute(
                "INSERT INTO exe_caps(executable_id,device_id,caps_json,probe_version,verified_via,verified_at)
                 SELECT executable_id,?1,json_set(caps_json,'$.sandbox.verified.via',?2,'$.headlessEdit.verified.via',?2),
                        probe_version,?2,verified_at FROM exe_caps WHERE device_id='local'
                 ON CONFLICT(executable_id,device_id) DO UPDATE SET caps_json=excluded.caps_json,
                     probe_version=excluded.probe_version,verified_via=excluded.verified_via,
                     verified_at=excluded.verified_at",
                rusqlite::params![peer_id, format!("probe:remote:{peer_id}")],
            )?;
            runners.register(Arc::new(Replay {
                local: false,
                modern: !matches!(target, Target::Legacy),
                late_caps: matches!(target, Target::LateCaps),
                scope: Some(SessionBinding::node_quota_scope(
                    &lab.paths.data_dir,
                    "openai",
                    Some("peer-account"),
                )?),
                calls: calls.clone(),
                writer: writer_replay,
            }))?;
        }
        let mut runs = RunService::new(&lab.paths, |_| {});
        if let Some((_, trace)) = &writer {
            engine::git(&lab.root, None, &["init", "-q"])?;
            engine::git(
                &lab.root,
                None,
                &["config", "--local", "core.autocrlf", "false"],
            )?;
            fs::write(lab.root.join("partial.txt"), b"before\n")?;
            fs::write(lab.root.join("finished.txt"), b"pending\n")?;
            engine::git(&lab.root, None, &["add", "."])?;
            engine::git(&lab.root, None, &["commit", "-qm", "base"])?;
            let kernel = KernelBuilder::new(lab.db.clone())
                .with_module(Arc::new(IsolationFixture {
                    inner: rig.fixture.clone(),
                    retention: trace.clone(),
                }))
                .build()?;
            runs = runs.with_kernel(&kernel);
        }
        let (tx, mut rx) = mpsc::unbounded_channel();
        let app = OrchestratorEngine::new(lab.db.clone(), runs, runners).with_emitter(move |e| {
            let _ = tx.send(e.data);
        });
        let mut template = arr_kernel::orchestrator::workflow::builtin_layout_design_template();
        template.id = "switch-fixture".into();
        template.builtin = false;
        template.edges.clear();
        template.gates.clear();
        template.dispatcher.enabled = false;
        template.nodes.retain(|n| {
            n.id == if writer.is_some() {
                "executor"
            } else {
                "summarize"
            }
        });
        template.nodes[0].role_slot = Some("codex".into());
        template.nodes[0].binding = Some(arr_kernel::orchestrator::workflow::NodeBinding {
            driver_id: Some("codex".into()),
            ..Default::default()
        });
        lab.db.save_workflow_template(template.clone()).await?;
        let config = Arc::new(config);
        let mut request = OrchStartReq {
            session_id: "p1".into(),
            workflow_id: Some(template.id),
            prompt: concat!(
                "Original task\nAdd OAuth login with token refresh\n",
                "Test using account private-account.\nAPI_TOKEN=prompt-credential-fixture"
            )
            .into(),
            refs: if writer.is_some() {
                vec!["partial.txt".into(), "finished.txt".into()]
            } else {
                vec![]
            },
            mode: RouteMode::Auto,
            pins: Default::default(),
            review: Some(ReviewConfig {
                master: false,
                ..Default::default()
            }),
            budget: None,
            confirm: None,
            execution: if writer.is_some() {
                ExecutionMode::Sandbox
            } else {
                ExecutionMode::PlanOnly
            },
            write_isolation: None,
            isolation: writer
                .as_ref()
                .filter(|(mode, _)| matches!(mode, Writer::Direct))
                .map(|_| RunIsolationReq {
                    mode: IsolationMode::Direct,
                    ..Default::default()
                }),
        };
        if request.isolation.is_some() {
            let challenge = app
                .start(config.clone(), request.clone())
                .await
                .err()
                .ok_or("Direct confirmation challenge")?;
            assert_eq!(challenge.code, ErrorCode::ConfirmationRequired);
            let detail = challenge.detail.ok_or("Direct confirmation details")?;
            request
                .isolation
                .as_mut()
                .ok_or("Direct isolation")?
                .confirm = Some(serde_json::from_value(
                json!({"reason": detail["reason"], "digest": detail["digest"]}),
            )?);
        }
        let run = app.start(config, request).await?;
        let view = loop {
            let view = tokio::time::timeout(Duration::from_secs(30), rx.recv())
                .await?
                .ok_or("scheduler closed")?;
            if view.id == run.run_id
                && (view.ended_at.is_some() || view.state == OrchestrationState::AwaitingDecision)
            {
                break view;
            }
        };
        app.stop().await;
        Ok((view, calls))
    }

    pub async fn assert_writer_continuity(
        lab: &Lab,
        view: &OrchestrationRunView,
        trace: &Retention,
        writer: Writer,
    ) -> Result<i64> {
        use arr_kernel::storage::repo::card_worktrees::State;

        assert_eq!(
            view.state,
            OrchestrationState::Completed,
            "{:?}",
            view.error_message
        );
        let rows = lab.db.card_worktrees(&view.id).await?;
        let [prior, last] = rows.as_slice() else {
            return Err("two card checkouts expected".into());
        };
        assert_eq!(prior.task_card_id, last.task_card_id);
        assert_eq!(last.state, State::MergedToRun);
        let prior_sha = prior.harvest_sha.as_deref().ok_or("quota harvest")?;
        let prior_ref = prior.harvest_ref.as_deref().ok_or("quota harvest ref")?;
        let last_sha = last.harvest_sha.as_deref().ok_or("final harvest")?;
        let (observed, harvested_at) = trace
            .resumed
            .lock()
            .map_err(|_| "retention trace")?
            .clone()
            .ok_or("checkpoint observed before second dispatch")?;
        assert_eq!(observed, prior_sha);
        assert_eq!(
            last.integrity["continuedFrom"],
            json!({"sha": prior_sha, "ref": prior_ref})
        );
        assert_eq!(
            engine::oid(engine::git(
                &lab.root,
                None,
                &["rev-parse", "--verify", prior_ref]
            )?)?,
            prior_sha
        );
        let read = |commit: &str, file: &str| {
            engine::git(&lab.root, None, &["show", &format!("{commit}:{file}")])
        };
        let partial = if matches!(writer, Writer::Clean) {
            b"before\n".as_slice()
        } else {
            b"partial\n"
        };
        assert_eq!(read(prior_sha, "partial.txt")?, partial);
        assert_eq!(read(last_sha, "partial.txt")?, partial);
        assert_eq!(read(last_sha, "finished.txt")?, b"finished\n");
        if matches!(writer, Writer::Direct) {
            assert_eq!(fs::read(lab.root.join("partial.txt"))?, partial);
            assert_eq!(fs::read(lab.root.join("finished.txt"))?, b"finished\n");
            assert!(engine::git(&lab.root, None, &["diff", "--cached", "--quiet"]).is_ok());
            assert_eq!(trace.discards.load(Ordering::SeqCst), 0);
        } else {
            let head = last.integrity["runHead"]
                .as_str()
                .ok_or("integrated run head")?;
            assert_eq!(read(head, "partial.txt")?, partial);
            assert_eq!(read(head, "finished.txt")?, b"finished\n");
        }
        let limit_at = trace
            .limit_at
            .lock()
            .map_err(|_| "limit trace")?
            .ok_or("limited at")?;
        Ok(harvested_at.saturating_sub(limit_at).max(0))
    }
}

#[tokio::test]
async fn old_protocol_and_cross_device_cooldowns_stay_parked() -> support::Result {
    for target in [harness::Target::Legacy, harness::Target::Cooled] {
        let lab = support::Lab::new()?;
        let (view, calls) = harness::run(&lab, target).await?;
        assert_eq!(
            view.state,
            arr_kernel::ipc::dto::OrchestrationState::AwaitingDecision
        );
        assert_eq!(
            view.decisions[0].kind,
            arr_kernel::ipc::dto::DecisionKind::CapacityExhausted
        );
        assert_eq!(calls.0.lock().map_err(|_| "calls")?.len(), 1);
    }
    Ok(())
}

#[tokio::test]
async fn negotiated_peer_receives_a_fresh_continuation() -> support::Result {
    let lab = support::Lab::new()?;
    let (view, calls) = harness::run(&lab, harness::Target::Modern).await?;
    assert_eq!(
        view.state,
        arr_kernel::ipc::dto::OrchestrationState::Completed
    );
    let calls = calls.0.lock().map_err(|_| "calls")?;
    assert_eq!(calls.len(), 2);
    assert_ne!(calls[1].0, "local");
    assert_eq!(calls[1].0, view.route[0].node);
    assert!(calls[1].1.contains("Progress marker"));
    Ok(())
}

#[tokio::test]
async fn cooldown_write_refreshes_candidates_from_new_cached_caps() -> support::Result {
    let lab = support::Lab::new()?;
    // The peer has no cached caps at scheduler startup. The W6 cooldown
    // commit is the first notification after the fixture makes them available.
    let (view, calls) = harness::run(&lab, harness::Target::LateCaps).await?;
    assert_eq!(
        view.state,
        arr_kernel::ipc::dto::OrchestrationState::Completed
    );
    {
        let calls = calls.0.lock().map_err(|_| "calls")?;
        assert_eq!(calls.len(), 2);
        assert_ne!(calls[0].0, calls[1].0);
    }
    let events = lab.db.events_since(&view.id, 0, 200).await?;
    let cooled = events
        .iter()
        .find(|e| e.kind == "quota.cooled")
        .ok_or("cooldown write")?;
    let switched = events
        .iter()
        .find(|e| e.kind == "seat.switched")
        .ok_or("seat switch")?;
    assert!(cooled.seq < switched.seq);
    let latency = switched.payload["latency_ms"].as_u64().ok_or("latency")?;
    assert!(latency <= 5_000, "switch took {latency} ms");
    Ok(())
}

#[tokio::test]
async fn writer_retains_work_when_only_cnp_03_can_take_over() -> support::Result {
    use arr_kernel::{
        ipc::dto::{DecisionKind, OrchestrationState},
        storage::repo::card_worktrees::State,
    };
    use std::sync::atomic::Ordering;
    let lab = support::Lab::new()?;
    let (view, calls, trace) =
        harness::run_writer(&lab, harness::Target::Modern, harness::Writer::Dirty).await?;
    assert_eq!(view.state, OrchestrationState::AwaitingDecision);
    assert_eq!(view.decisions[0].kind, DecisionKind::CapacityExhausted);
    assert_eq!(calls.0.lock().map_err(|_| "calls")?.len(), 1);
    assert_eq!(trace.discards.load(Ordering::SeqCst), 0);
    let rows = lab.db.card_worktrees(&view.id).await?;
    let [row] = rows.as_slice() else {
        return Err("only the retained source expected".into());
    };
    assert_eq!(row.state, State::Harvested);
    let sha = row.harvest_sha.as_deref().ok_or("retained SHA")?;
    assert_eq!(
        engine::git(&lab.root, None, &["show", &format!("{sha}:partial.txt")])?,
        b"partial\n"
    );
    Ok(())
}

#[tokio::test]
async fn non_quota_writer_failure_does_not_publish_a_harvest() -> support::Result {
    use arr_kernel::{ipc::dto::DecisionKind, storage::repo::card_worktrees::State};
    let lab = support::Lab::new()?;
    let (view, calls, _) =
        harness::run_writer(&lab, harness::Target::Local, harness::Writer::NonQuota).await?;
    assert_eq!(view.decisions[0].kind, DecisionKind::StepFailure);
    assert_eq!(calls.0.lock().map_err(|_| "calls")?.len(), 1);
    let rows = lab.db.card_worktrees(&view.id).await?;
    let [row] = rows.as_slice() else {
        return Err("only the failed source expected".into());
    };
    assert_eq!(row.state, State::Failed);
    assert!(row.harvest_sha.is_none() && row.harvest_ref.is_none());
    Ok(())
}

#[tokio::test]
async fn quota_evidence_without_an_exit_does_not_publish_a_harvest() -> support::Result {
    use arr_kernel::storage::repo::card_worktrees::State;
    let lab = support::Lab::new()?;
    let (view, calls, _) =
        harness::run_writer(&lab, harness::Target::Local, harness::Writer::Dropped).await?;
    assert_eq!(calls.0.lock().map_err(|_| "calls")?.len(), 1);
    let rows = lab.db.card_worktrees(&view.id).await?;
    let [row] = rows.as_slice() else {
        return Err("only the failed source expected".into());
    };
    assert_eq!(row.state, State::Failed);
    assert!(row.harvest_sha.is_none() && row.harvest_ref.is_none());
    Ok(())
}
