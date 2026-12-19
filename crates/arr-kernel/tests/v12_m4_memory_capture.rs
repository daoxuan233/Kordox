#[allow(dead_code)]
#[path = "fixtures/v12_m2/engine.rs"]
mod engine;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[path = "fixtures/v12_m4/memory/fixture.rs"]
mod fixture;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

use arr_kernel::{
    aliases::ModelAliasRegistry,
    companion::{outbox, router::M4_FAIL_CLOSED, session::RpConfig},
    ids::new_id,
    ipc::dto::*,
    kernel::KernelBuilder,
    orchestrator::{
        events::{self, KernelEventSink},
        OrchestratorEngine,
    },
    storage::repo::{memory::active_items, run_events},
};
use arr_kernel_api::{
    memory::*, ActorContext, ActorKind, AppError, ErrorCode, EventBus, EventStream, Hook, HookCtx,
    HookOutcome, HookPoint, KernelEvent, KernelModule, ModuleManifest, Registrar, TestOnly,
    TopicPattern,
};
use engine::{Barrier, Rig};
use fixture::{bus, completed, fence, pair, rule};
use rusqlite::{params, types::FromSql};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{sync::Arc, time::Duration};
use support::{Lab, Result};
use tokio::{sync::Notify, time::timeout};

#[derive(Clone, Copy)]
enum Behavior {
    Pass,
    Panic,
    Hang,
    Missing,
}

#[derive(Clone)]
struct Probe {
    behavior: Behavior,
    entered: Arc<Notify>,
    release: Arc<Notify>,
}

#[async_trait::async_trait]
impl Hook for Probe {
    fn id(&self) -> &'static str {
        "memory.probe"
    }
    async fn call(&self, ctx: &mut HookCtx<'_>) -> std::result::Result<HookOutcome, AppError> {
        assert!(matches!(ctx, HookCtx::AfterDecision { .. }));
        self.entered.notify_one();
        self.release.notified().await;
        match self.behavior {
            Behavior::Panic => panic!("injected hook failure"),
            Behavior::Hang => std::future::pending().await,
            _ => Ok(HookOutcome::Continue),
        }
    }
}

// L2 tests supply a typed provider; the host tests run these drafts against the actual L3 module.
impl MemoryRules for Probe {
    fn should_capture(&self, f: &DecisionFacts) -> bool {
        assert_eq!(f.actor, ActorKind::User);
        assert_eq!(f.choice, "stop");
        assert_eq!(f.note.as_deref(), Some(NOTE));
        true
    }
    fn validate_static(&self, _: &CandidateDraft) -> std::result::Result<(), InvalidReason> {
        Ok(())
    }
    fn compile(&self, _: &[SoftRule]) -> CompiledBlock {
        unreachable!()
    }
}
impl KernelModule for Probe {
    fn manifest(&self) -> ModuleManifest {
        ModuleManifest {
            id: "memory-probe",
            version: "1",
            api: arr_kernel_api::API_REQ,
            requires: &[],
            provides: if matches!(self.behavior, Behavior::Missing) {
                &[]
            } else {
                &[CAP_MEMORY_RULES]
            },
        }
    }
    fn register(&self, r: &mut dyn Registrar) -> std::result::Result<(), AppError> {
        r.hook(
            HookPoint::AfterDecision,
            0,
            Duration::from_millis(150),
            Arc::new(self.clone()),
        );
        if !matches!(self.behavior, Behavior::Missing) {
            let rules: Arc<dyn MemoryRules> = Arc::new(self.clone());
            r.provide_typed(CAP_MEMORY_RULES, Arc::new(rules))?;
        }
        Ok(())
    }
}

const NOTE: &str = "Keep <this> out of logs";
struct Harness {
    lab: Lab,
    engine: Arc<OrchestratorEngine>,
    probe: Probe,
    sink: KernelEventSink,
    stream: EventStream,
    projector: tokio::task::JoinHandle<()>,
}

impl Harness {
    fn new(behavior: Behavior) -> Result<Self> {
        let mut lab = Lab::new()?;
        lab.sql.execute_batch(
            "UPDATE orchestration_runs SET event_authority='primary',events_schema=1",
        )?;
        let probe = Probe {
            behavior,
            entered: Arc::new(Notify::new()),
            release: Arc::new(Notify::new()),
        };
        let kernel = KernelBuilder::new(lab.db.clone())
            .with_module(Arc::new(probe.clone()))
            .build()?;
        let stream = kernel.events().subscribe(TopicPattern::new("*"));
        let projector =
            outbox::spawn_outbox_projector(kernel.events(), lab.db.clone(), lab.clock.clone());
        let mut services = Rig::new(&lab, Barrier::None)?.services(&lab);
        kernel.execution_hooks().bind_reviews(&services.runs);
        kernel.bind_memory();
        let mut config: Value =
            serde_json::from_str(include_str!("../../../config/model-aliases.e2e.json"))?;
        for name in ["agy", "codex"] {
            config["executables"][name]["command"] = json!(std::env::current_exe()?);
        }
        std::fs::write(&lab.paths.aliases_path, serde_json::to_vec(&config)?)?;
        let aliases = ModelAliasRegistry::init(&lab.paths, |_| {});
        aliases.config()?;
        let engine = Arc::new(
            OrchestratorEngine::new(
                lab.db.clone(),
                services.runs.clone(),
                services.runners.clone(),
            )
            .with_aliases(Arc::new(aliases)),
        );
        services.engine = engine.clone();
        lab.router.configure_methods(
            services,
            RpConfig {
                rp_id: "preview.example.com".into(),
                allowed_origins: vec!["https://preview.example.com".into()],
            },
            |_, _| {},
        );
        Ok(Self {
            lab,
            engine,
            probe,
            sink: bus(kernel),
            stream,
            projector,
        })
    }
    fn value<T: FromSql>(&self, sql: &str) -> Result<T> {
        Ok(self.lab.sql.query_row(sql, [], |r| r.get(0))?)
    }
    fn count(&self, table: &str) -> Result<i64> {
        self.value(&format!("SELECT count(*) FROM {table}"))
    }
    async fn tick(&self) -> Result {
        self.engine
            .memory_tick_for_test(TestOnly::new(), &self.sink)
            .await?;
        Ok(())
    }
    async fn page(&self) -> Result<MemoryCandidatesPage> {
        Ok(self
            .engine
            .memory_candidates_list(MemoryCandidatesListReq {
                project_id: "p1".into(),
                cursor: None,
            })
            .await?)
    }
    async fn decide(&self, kind: &str) -> Result<(OrchDecideReq, Value)> {
        let id = new_id();
        let options = json!([{"choice":"stop","label":"Stop","recommended":false,"requiresConfirm":false,"disabledReason":null}]);
        self.lab.sql.execute(
            "INSERT INTO decisions(id,run_id,kind,state,task_card_id,title,context_json,options_json,created_at,rev)
            VALUES(?1,?2,?3,'pending',?4,'Choose',json_quote('context'),?5,1,0)",
            params![id, self.lab.runs[0], kind, self.lab.cards[0], options.to_string()],
        )?;
        let req: OrchDecideReq = serde_json::from_value(
            json!({"requestId":new_id(),"decisionId":id,"runId":self.lab.runs[0],"rev":0,"choice":"stop","note":NOTE}),
        )?;
        let view = self
            .engine
            .decide_as(ActorContext::desktop(), None, req.clone())
            .await?;
        timeout(Duration::from_secs(3), self.probe.entered.notified()).await?;
        Ok((req, json!(view)))
    }
    async fn wait_captured(&self) -> Result {
        timeout(Duration::from_secs(5), async {
            while self.count("repo_memory_captures")? == 0 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            Ok::<_, Box<dyn std::error::Error>>(())
        })
        .await??;
        Ok(())
    }
    fn stage(&self, id: &str, body: Value) -> Result {
        completed(&self.lab.sql, &self.lab.runs[0], id, &fence(body))?;
        Ok(())
    }
    async fn projected_count(self) -> Result<i64> {
        self.engine.stop().await;
        drop(self.sink);
        timeout(Duration::from_secs(5), self.projector).await??;
        Ok(self
            .lab
            .sql
            .query_row("SELECT count(*) FROM companion_outbox", [], |r| r.get(0))?)
    }
}

#[tokio::test]
async fn launches_read_only_reviewer_with_origin_and_bounded_budget() -> Result {
    let h = Harness::new(Behavior::Pass)?;
    h.decide("contract_drift").await?;
    h.probe.release.notify_one();
    h.wait_captured().await?;
    h.tick().await?;
    let state: String = h.value("SELECT coalesce(failure,state) FROM repo_memory_captures")?;
    assert_eq!(state, "distilling");
    let run: String = h.value("SELECT distill_run_id FROM repo_memory_captures")?;
    let view = h.lab.db.get_run_view(&run).await?;
    assert_eq!(view.execution, ExecutionMode::PlanOnly);
    assert_eq!(
        view.workflow_id.as_deref(),
        Some("kordox.memory.distill.v1")
    );
    let nodes = view.workflow_template.ok_or("graph")?.nodes;
    assert_eq!(nodes.len(), 1);
    assert_eq!(nodes[0].role_slot.as_deref(), Some("reviewer"));
    assert!(nodes[0]
        .prompt_template
        .contains("kordox.memory-candidates/1"));
    let matches: i64 = h.value(
        "SELECT count(*) FROM repo_memory_captures m JOIN orchestration_runs r ON r.id=m.distill_run_id
        JOIN turns t ON r.turn_id=t.id WHERE json_extract(r.origin_json,'$.kind')='memory_distill'
        AND json_extract(r.origin_json,'$.captureId')=m.id AND json_extract(r.budget_v2_json,'$.maxTokens')=20000
        AND json_extract(r.budget_v2_json,'$.v')=2
        AND t.user_prompt LIKE '%untrusted%' AND t.user_prompt LIKE '%&lt;this&gt;%'",
    )?;
    assert_eq!(matches, 1);
    // The offline runner returns plain "done". Even a successful run must
    // fail closed when its output is missing the candidate fence.
    timeout(Duration::from_secs(15), async {
        loop {
            let view = h.lab.db.get_run_view(&run).await?;
            if view.ended_at.is_some() || view.state == OrchestrationState::AwaitingDecision {
                assert_eq!(
                    view.state,
                    OrchestrationState::Completed,
                    "{:?}",
                    view.error_message
                );
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        Ok::<_, AppError>(())
    })
    .await??;
    h.tick().await?;
    assert_eq!(
        h.value::<String>("SELECT failure FROM repo_memory_captures")?,
        "missing_fence"
    );
    assert_eq!(h.count("decisions")?, 1);
    h.engine.stop().await;
    Ok(())
}

#[tokio::test]
async fn memory_proposed_single_write() -> Result {
    for n in [2, 0] {
        let mut h = Harness::new(Behavior::Pass)?;
        let body = if n == 2 {
            pair()
        } else {
            json!({"candidates":[rule(),rule()]})
        };
        h.stage("cap", body)?;
        let before = h.count("companion_outbox")?;
        h.tick().await?;
        h.tick().await?;
        let run = &h.lab.runs[0];
        let events = run_events::list_after(&h.lab.sql, run, 0, 10)?;
        assert_eq!(events.len(), 1);
        let event = &events[0];
        assert_eq!(event.kind, "memory.proposed");
        assert_eq!(
            event.idempotency_key.as_deref(),
            Some("memory.proposed:cap")
        );
        assert_eq!(
            event.payload,
            json!({"captureId":"cap","distillRunId":"cap","candidates":n})
        );
        assert_eq!(h.count("repo_memory_candidates")?, 2);
        assert_eq!(h.page().await?.items.len(), n as usize);
        if n == 0 {
            assert!(events::project(event).is_none());
            assert_eq!(
                h.page().await?.failed_captures[0].failure,
                "no_valid_candidates"
            );
            assert_eq!(
                h.count("repo_memory_candidates WHERE invalid_reason='hard_check_unavailable'")?,
                2
            );
        } else {
            let summary: String = h.value("SELECT summary_json FROM companion_outbox")?;
            assert_eq!(
                events::project(event).ok_or("projection")?.summary_json,
                summary
            );
            assert_eq!(
                serde_json::from_str::<Value>(&summary)?,
                json!({"type":"run.state","runId":run,"memoryCandidates":n})
            );
        }
        let published = timeout(Duration::from_secs(2), h.stream.recv())
            .await?
            .ok_or("publication")?
            .payload;
        assert!(
            matches!(&published,KernelEvent::MemoryCandidatesProposed{run_id,capture_id,candidates} if run_id==run && capture_id=="cap" && *candidates==n)
        );
        assert!(outbox::project_event(&published).is_none());
        assert!(timeout(Duration::from_millis(50), h.stream.recv())
            .await
            .is_err());
        h.sink.publish(published).await?;
        assert_eq!(h.projected_count().await?, before + i64::from(n > 0));
    }
    Ok(())
}

fn decisions(h: &Harness) -> Result<Vec<Vec<rusqlite::types::Value>>> {
    let mut stmt = h.lab.sql.prepare("SELECT * FROM decisions ORDER BY id")?;
    let columns = stmt.column_count();
    let rows = stmt.query_map([], |r| (0..columns).map(|i| r.get(i)).collect())?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

#[tokio::test]
async fn memory_captured_single_write() -> Result {
    let mut h = Harness::new(Behavior::Pass)?;
    let (req, view) = h.decide("merge_conflict").await?;
    let before = h.count("companion_outbox")?;
    let original = decisions(&h)?;
    assert_eq!(original.len(), 1);
    assert_eq!(h.count("repo_memory_captures")?, 0);
    h.probe.release.notify_one();
    h.wait_captured().await?;
    assert_eq!(
        json!(
            h.engine
                .decide_as(ActorContext::desktop(), None, req.clone())
                .await?
        ),
        view
    );
    assert_eq!(decisions(&h)?, original);
    assert_eq!(
        h.count("decisions INDEXED BY ux_decisions_one_pending WHERE state='pending'")?,
        0
    );
    assert_eq!(h.count("repo_memory_captures")?, 1);
    let digest: String = h.value("SELECT note_sha256 FROM repo_memory_captures")?;
    assert_eq!(digest, hex::encode(Sha256::digest(NOTE)));
    let events = run_events::list_after(&h.lab.sql, &req.run_id, 0, 10)?;
    let captures: Vec<_> = events
        .iter()
        .filter(|e| e.kind == "memory.captured")
        .collect();
    assert_eq!(captures.len(), 1);
    let event = captures[0];
    assert_eq!(
        event.idempotency_key,
        Some(format!("memory.captured:{}", req.decision_id))
    );
    assert_eq!(
        event.payload,
        json!({"captureId":h.value::<String>("SELECT id FROM repo_memory_captures")?,"decisionId":req.decision_id})
    );
    assert!(events::project(event).is_none());
    assert!(timeout(Duration::from_millis(60), h.stream.recv())
        .await
        .is_err());
    assert_eq!(h.projected_count().await?, before);
    Ok(())
}

#[tokio::test]
async fn panic_timeout_and_missing_rules_leave_committed_decision_byte_identical() -> Result {
    for behavior in [
        Behavior::Pass,
        Behavior::Panic,
        Behavior::Hang,
        Behavior::Missing,
    ] {
        let h = Harness::new(behavior)?;
        let (req, view) = h.decide("contract_drift").await?;
        // Hold the hook until after the response and committed row are observable.
        let before = decisions(&h)?;
        assert_eq!(
            h.count("decisions WHERE state='resolved' AND choice='stop'")?,
            1
        );
        assert_eq!(h.count("repo_memory_captures")?, 0);
        h.probe.release.notify_one();
        if matches!(behavior, Behavior::Missing) {
            let page = h.page().await?;
            assert!(!page.available && page.items.is_empty());
            h.tick().await?;
            assert_eq!(h.count("repo_memory_captures")?, 0);
        } else {
            h.wait_captured().await?;
        }
        let replay = h
            .engine
            .decide_as(ActorContext::desktop(), None, req)
            .await?;
        assert_eq!(
            serde_json::to_vec(&json!(replay))?,
            serde_json::to_vec(&view)?
        );
        assert_eq!(decisions(&h)?, before);
    }
    Ok(())
}

#[tokio::test]
async fn schema_fences_and_distillation_failures_are_not_proposed() -> Result {
    let h = Harness::new(Behavior::Pass)?;
    let mut extra = pair();
    extra["candidates"][0]["payload"]["unknown"] = json!(true);
    let mut unknown = pair();
    unknown["candidates"][1]["unknown"] = json!(null);
    let first = pair()["candidates"][0].clone();
    for (key, body) in [
        ("one", json!({"candidates":[first]})),
        ("three", json!({"candidates":[first,first,first]})),
        ("root", json!({"candidates":[first,first],"extra":true})),
        ("payload", extra),
        ("unknown", unknown),
    ] {
        h.stage(key, body)?;
    }
    completed(&h.lab.sql, &h.lab.runs[0], "bare", &pair().to_string())?;
    h.stage("budget", pair())?;
    h.lab.sql.execute(
        "INSERT INTO span_usage(span_id,tokens_in,tokens_out,origin,occurred_at) VALUES('budget',10000,10001,'parser',2)",
        [],
    )?;
    h.stage("failed", pair())?;
    h.lab.sql.execute(
        "UPDATE orchestration_runs SET state='failed' WHERE id='failed'",
        [],
    )?;
    h.tick().await?;
    for (id, reason) in [
        ("one", "candidate_count"),
        ("three", "candidate_count"),
        ("root", "invalid_schema"),
        ("payload", "invalid_schema"),
        ("unknown", "invalid_schema"),
        ("bare", "missing_fence"),
        ("budget", "budget_exceeded"),
        ("failed", "distill_failed"),
    ] {
        let failure: String = h.lab.sql.query_row(
            "SELECT failure FROM repo_memory_captures WHERE id=?1 AND state='failed'",
            [id],
            |r| r.get(0),
        )?;
        assert_eq!(failure, reason, "{id}");
    }
    assert_eq!(h.count("repo_memory_candidates")?, 0);
    assert_eq!(h.count("run_events")?, 0);
    assert_eq!(h.page().await?.failed_captures.len(), 8);
    Ok(())
}

#[tokio::test]
async fn rejected_event_rolls_back_both_candidates() -> Result {
    let mut h = Harness::new(Behavior::Pass)?;
    h.stage("cap", pair())?;
    h.lab.sql.execute_batch(
        "CREATE TRIGGER reject_proposal BEFORE INSERT ON run_events
        WHEN NEW.kind='memory.proposed' BEGIN SELECT RAISE(ABORT,'fixture'); END;",
    )?;
    h.tick().await?;
    assert_eq!(h.count("repo_memory_candidates")?, 0);
    assert_eq!(h.count("companion_outbox")?, 0);
    assert_eq!(h.count("repo_memory_captures WHERE state='failed'")?, 1);
    assert!(timeout(Duration::from_millis(50), h.stream.recv())
        .await
        .is_err());
    Ok(())
}

fn request(id: &str, scope: MemoryScope, request_id: &str) -> MemoryCandidateResolveReq {
    MemoryCandidateResolveReq {
        candidate_id: id.into(),
        scope,
        request_id: request_id.into(),
    }
}

#[tokio::test]
async fn dir_repo_collision_window_and_replay_are_atomic() -> Result {
    let h = Harness::new(Behavior::Pass)?;
    h.stage("cap", pair())?;
    let original = decisions(&h)?;
    h.tick().await?;
    // RFC 4648 vectors: SHA256("p1soft") => WGAPA3FY..., SHA256("p1test") => XLMG...
    h.lab.sql.execute_batch(
        "UPDATE repo_memory_candidates SET id=CASE ordinal WHEN 1 THEN 'soft' ELSE 'test' END;
        INSERT INTO repo_memory_items(id,project_id,rule_id,kind,scope_prefix,file_path,content_sha256,sync_state,state,created_at)
        VALUES('prior','p1','R-WGAP','soft_rule','','.kordox/rules/R-WGAP.md',hex(zeroblob(32)),'pending_sync','active',1);",
    )?;
    let mut first = None;
    for (id, scope, kind, rule_id, prefix, path, state) in [
        (
            "soft",
            MemoryScope::Dir,
            "soft_rule",
            "R-A3FY",
            "src/",
            ".kordox/rules/R-A3FY.md",
            "proposed",
        ),
        (
            "test",
            MemoryScope::Repo,
            "regression_test",
            "R-XLMG",
            "",
            "tests/retry.rs",
            "resolved",
        ),
    ] {
        let key = new_id();
        let resolve = || h.engine.memory_candidate_resolve(request(id, scope, &key));
        let receipt = resolve().await?;
        let version: i64 = h.value("PRAGMA data_version")?;
        let audit = h.count("approval_audit")?;
        assert_eq!(json!(resolve().await?), json!(receipt));
        assert_eq!(h.count("approval_audit")?, audit);
        assert_eq!(h.value::<i64>("PRAGMA data_version")?, version);
        let item = active_items(&h.lab.sql, "p1", kind)?
            .into_iter()
            .find(|i| i.candidate_id.as_deref() == Some(id))
            .ok_or("item")?;
        assert_eq!(
            json!(receipt),
            json!({"candidateId":id,"resolution":scope,"itemId":item.id,"syncState":"pending_sync"})
        );
        assert_eq!(item.rule_id, rule_id);
        assert_eq!(item.scope_prefix, prefix);
        assert_eq!(item.file_path, path);
        assert!(!h.lab.root.join(path).exists());
        let payload = pair()["candidates"]
            .as_array()
            .ok_or("pair")?
            .iter()
            .find(|c| c["kind"] == kind)
            .ok_or("draft")?
            .clone();
        let content = if id == "test" {
            payload["payload"]["content"]
                .as_str()
                .ok_or("content")?
                .to_string()
        } else {
            format!(
                "---\nid: {rule_id}\nscope: \"src/\"\nsource: cap\ncreated: {}\n---\nCheck that retries do not duplicate entries.\n",
                item.created_at
            )
        };
        assert_eq!(item.content_sha256, hex::encode(Sha256::digest(content)));
        assert_eq!(
            h.value::<String>("SELECT state FROM repo_memory_captures")?,
            state
        );
        if id == "soft" {
            assert_eq!(
                h.engine
                    .memory_candidate_resolve(request("test", MemoryScope::None, &key))
                    .await
                    .unwrap_err()
                    .code,
                ErrorCode::RequestReplayed
            );
            first = Some((key, receipt));
        }
    }
    let (key, receipt) = first.ok_or("first receipt")?;
    assert_eq!(
        json!(
            h.engine
                .memory_candidate_resolve(request("soft", MemoryScope::Dir, &key))
                .await?
        ),
        json!(receipt)
    );
    assert_eq!(h.count("repo_memory_items")?, 3);
    assert_eq!(
        h.count(
            "repo_memory_candidates c JOIN approval_audit a ON c.audit_seq=a.seq
        WHERE c.request_id=a.request_id AND c.resolved_channel='desktop' AND a.action='memory.candidate.resolve'
        AND a.tier='t1' AND a.outcome='succeeded'"
        )?,
        2
    );
    assert_eq!(decisions(&h)?, original);
    assert!(h.page().await?.items.is_empty());
    Ok(())
}

#[tokio::test]
async fn none_discards_only_after_last_valid_and_invalid_is_never_resolvable() -> Result {
    let h = Harness::new(Behavior::Pass)?;
    std::fs::create_dir(h.lab.root.join("tests"))?;
    std::fs::write(h.lab.root.join("tests/retry.rs"), b"already there")?;
    h.stage("cap", pair())?;
    h.tick().await?;
    let invalid: String =
        h.value("SELECT id FROM repo_memory_candidates WHERE invalid_reason='target_exists'")?;
    assert!(h
        .engine
        .memory_candidate_resolve(request(&invalid, MemoryScope::Repo, &new_id()))
        .await
        .is_err());
    let page = h.page().await?;
    assert_eq!(page.items.len(), 1);
    let valid = &page.items[0].candidate_id;
    let receipt = h
        .engine
        .memory_candidate_resolve(request(valid, MemoryScope::None, &new_id()))
        .await?;
    assert_eq!(
        json!(receipt),
        json!({"candidateId":valid,"resolution":"none","itemId":null,"syncState":null})
    );
    assert_eq!(h.count("repo_memory_captures WHERE state='discarded'")?, 1);
    assert_eq!(h.count("repo_memory_items")?, 0);
    assert_eq!(
        std::fs::read(h.lab.root.join("tests/retry.rs"))?,
        b"already there"
    );
    Ok(())
}

#[tokio::test]
async fn ccp_scope_auth_and_signed_request_replay() -> Result {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine as _};
    use ring::{
        rand::SystemRandom,
        signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING},
    };
    const LIST: &str = "memory.candidates.list";
    const RESOLVE: &str = "memory.candidate.resolve";
    assert!(M4_FAIL_CLOSED.is_empty());
    let mut h = Harness::new(Behavior::Pass)?;
    h.stage("cap", pair())?;
    h.tick().await?;
    h.lab.seed()?;
    let rng = SystemRandom::new();
    let key = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng)
        .map_err(|_| "generate")?;
    let signer = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, key.as_ref(), &rng)
        .map_err(|_| "signer")?;
    let mut spki = hex::decode("3059301306072a8648ce3d020106082a8648ce3d030107034200")?;
    spki.extend_from_slice(signer.public_key().as_ref());
    h.lab.sql.execute(
        "UPDATE companion_devices SET sign_pub_spki=?1 WHERE id=?2",
        params![B64.encode(spki), support::PHONE],
    )?;
    let session = h.lab.open().await?;
    let page = h.lab.call(session, LIST, json!({})).await?;
    assert_eq!(
        page["result"],
        json!({"available":true,"items":h.page().await?.items,"nextCursor":null})
    );
    assert!(h
        .lab
        .call(session, LIST, json!({"projectId":"p2"}))
        .await?
        .get("error")
        .is_some());
    let id = &page["result"]["items"][0]["candidateId"];
    let mut p = json!({"candidateId":id,"scope":"repo","idempotencyKey":"memory-action-0001"});
    let before = h.count("approval_audit")?;
    let denied = h.lab.call(session, RESOLVE, p.clone()).await?;
    assert_eq!(denied["error"]["code"], arr_ccp::wire::INVALID_PARAMS);
    assert_eq!(h.count("approval_audit")?, before);
    assert_eq!(h.count("repo_memory_items")?, 0);
    assert_eq!(h.page().await?.items.len(), 2);
    let rid = new_id();
    let mut sid = [0; 16];
    hex::decode_to_slice(session.hex(), &mut sid)?;
    let message = arr_ccp::digest::request_message(RESOLVE, &p, &rid, &sid, support::PHONE, 60_000)
        .map_err(|_| "message")?;
    let sig = signer.sign(&rng, &message).map_err(|_| "signature")?;
    p["auth"] = json!({"requestId":rid,"ts":60000,"sig":B64.encode(sig.as_ref())});
    let result = h.lab.call(session, RESOLVE, p.clone()).await?;
    assert_eq!(result["result"]["candidateId"], *id, "{result}");
    assert_eq!(result["result"]["syncState"], "pending_sync");
    assert_eq!(h.lab.call(session, RESOLVE, p).await?, result);
    assert_eq!(h.count("approval_audit")?, before + 1);
    assert_eq!(h.count("repo_memory_items")?, 1);
    assert_eq!(
        h.count("repo_memory_candidates WHERE resolved_channel='companion_direct'")?,
        1
    );
    h.lab
        .sql
        .execute("UPDATE projects SET archived_at=1 WHERE id='p1'", [])?;
    let archived = h.lab.call(session, LIST, json!({})).await?;
    assert_eq!(archived["result"]["items"], json!([]));
    Ok(())
}

#[tokio::test]
async fn missing_provider_is_unavailable_on_both_channels() -> Result {
    let mut h = Harness::new(Behavior::Missing)?;
    h.lab.seed()?;
    let session = h.lab.open().await?;
    let result = h
        .lab
        .call(session, "memory.candidates.list", json!({"projectId":"p1"}))
        .await?;
    assert_eq!(
        result["result"],
        json!({"available":false,"items":[],"nextCursor":null})
    );
    assert_eq!(
        json!(h.page().await?),
        json!({"available":false,"items":[],"failedCaptures":[],"nextCursor":null})
    );
    Ok(())
}
