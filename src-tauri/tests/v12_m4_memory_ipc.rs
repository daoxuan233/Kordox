#![cfg(feature = "mod-memory")]

#[path = "../../crates/arr-kernel/tests/fixtures/v12_m4/memory/fixture.rs"]
mod fixture;

use arr_kernel::{
    ipc::dto::{MemoryCandidateResolveReq, MemoryCandidatesListReq, MemoryCandidatesPage},
    kernel::KernelBuilder,
    orchestrator::OrchestratorEngine,
    paths::AppPaths,
    runner::contract::RunnerSet,
    runs::RunService,
    storage::Storage,
};
use arr_kernel_api::{memory::*, AppError, KernelModule, ModuleManifest, Registrar, TestOnly};
use fixture::{completed, fence, pair, rule};
use rusqlite::Connection;
use serde_json::{from_value, json};
use std::sync::Arc;

type Test<T = ()> = Result<T, Box<dyn std::error::Error>>;

#[test]
fn requests_use_desktop_shapes_and_deny_unknown_fields() -> Test {
    let req: MemoryCandidatesListReq = from_value(json!({"projectId":"p1"}))?;
    assert!(req.cursor.is_none());
    for req in [
        json!({}),
        json!({"projectId":"p1","scope":"repo"}),
        json!({"project_id":"p1"}),
    ] {
        assert!(from_value::<MemoryCandidatesListReq>(req).is_err());
    }
    for scope in ["dir", "repo", "none"] {
        let mut req = json!({"candidateId":"c1","scope":scope,"requestId":"request-12345678"});
        assert!(from_value::<MemoryCandidateResolveReq>(req.clone()).is_ok());
        req["channel"] = json!("companion_direct");
        assert!(from_value::<MemoryCandidateResolveReq>(req).is_err());
    }
    for req in [
        json!({"candidateId":"c1","scope":"none"}),
        json!({"candidateId":"c1","requestId":"request-12345678"}),
        json!({"candidateId":"c1","scope":"all","requestId":"request-12345678"}),
    ] {
        assert!(from_value::<MemoryCandidateResolveReq>(req).is_err());
    }
    Ok(())
}

struct Desktop {
    db: Connection,
    engine: OrchestratorEngine,
    sink: arr_kernel::orchestrator::events::KernelEventSink,
    root: tempfile::TempDir,
}

impl Desktop {
    fn new(check: Option<Check>) -> Test<Self> {
        let root = tempfile::tempdir()?;
        let dir = root.path();
        let paths = AppPaths {
            data_dir: dir.into(),
            db_path: dir.join("test.db"),
            log_dir: dir.join("log"),
            config_dir: dir.join("config"),
            aliases_path: dir.join("aliases"),
            temp_dir: dir.join("tmp"),
            sandbox_work_dir: dir.join("sandbox"),
        };
        let storage = Storage::init(&paths)?;
        let db = Connection::open(&paths.db_path)?;
        db.pragma_update(None, "foreign_keys", true)?;
        db.execute(
            "INSERT INTO projects(id,name,root_path,created_at) VALUES('p1','Demo',?1,0)",
            [dir.to_str().ok_or("path")?],
        )?;
        db.execute_batch(
            "INSERT INTO sessions(id,project_id,title,status,created_at,updated_at) VALUES('p1','p1','Demo','idle',0,0);
            INSERT INTO turns(id,session_id,seq,user_prompt,created_at) VALUES('source','p1',1,'Demo',0);
            INSERT INTO orchestration_runs(id,project_id,session_id,turn_id,state,route_mode,execution_mode,
                review_json,aliases_revision,created_at,updated_at,ended_at,event_authority,events_schema)
            VALUES('source','p1','p1','source','completed','auto','sandbox','{}','test',0,0,1,'primary',1);",
        )?;
        let mut builder =
            KernelBuilder::new(storage.clone()).with_module(Arc::new(arr_mod_memory::MemoryModule));
        if let Some(module) = check {
            builder = builder.with_module(Arc::new(module));
        }
        let kernel = builder.build()?;
        let runs = RunService::new(&paths, |_| {}).with_kernel(&kernel);
        kernel.execution_hooks().bind_reviews(&runs);
        kernel.bind_memory();
        let engine = OrchestratorEngine::new(storage, runs, RunnerSet::default());
        Ok(Self {
            db,
            engine,
            sink: fixture::bus(kernel),
            root,
        })
    }
    async fn reconcile(&self) -> Test {
        self.engine
            .memory_tick_for_test(TestOnly::new(), &self.sink)
            .await?;
        Ok(())
    }
    async fn page(&self, project_id: &str, cursor: Option<String>) -> Test<MemoryCandidatesPage> {
        Ok(self
            .engine
            .memory_candidates_list(MemoryCandidatesListReq {
                project_id: project_id.into(),
                cursor,
            })
            .await?)
    }
}

#[tokio::test]
async fn desktop_pages_pending_only_and_returns_failures_once() -> Test {
    let d = Desktop::new(None)?;
    for i in 0..11 {
        completed(&d.db, "source", &format!("cap-{i}"), &fence(pair()))?;
    }
    completed(&d.db, "source", "bad", "no fenced candidates")?;
    d.reconcile().await?;
    let first = d.page("p1", None).await?;
    assert!(first.available);
    assert_eq!(first.items.len(), 20);
    assert_eq!(first.failed_captures.len(), 1);
    assert_eq!(first.failed_captures[0].failure, "missing_fence");
    assert_eq!(
        first.next_cursor.as_ref(),
        Some(&first.items[19].candidate_id)
    );
    let last = d.page("p1", first.next_cursor).await?;
    assert_eq!(last.items.len(), 2);
    assert!(last.next_cursor.is_none() && last.failed_captures.is_empty());
    let ids: std::collections::HashSet<_> = first
        .items
        .iter()
        .chain(&last.items)
        .map(|c| &c.candidate_id)
        .collect();
    assert_eq!(ids.len(), 22);
    assert_eq!(
        json!(d.page("other", None).await?),
        json!({"available":true,"items":[],"nextCursor":null,"failedCaptures":[]})
    );
    assert!(d.page("", None).await.is_err());
    assert!(d.page("p1", Some("".into())).await.is_err());
    let req = json!({"candidateId":first.items[0].candidate_id,"scope":"none","requestId":"desktop-request-001"});
    let receipt = d
        .engine
        .memory_candidate_resolve(from_value(req.clone())?)
        .await?;
    assert_eq!(
        json!(receipt),
        json!({"candidateId":req["candidateId"],"resolution":"none","itemId":null,"syncState":null})
    );
    assert_eq!(
        json!(d.engine.memory_candidate_resolve(from_value(req)?).await?),
        json!(receipt)
    );
    let count: i64 = d.db.query_row(
        "SELECT count(*) FROM repo_memory_candidates WHERE resolved_channel='desktop'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(count, 1);
    Ok(())
}

#[tokio::test]
async fn static_and_host_validation_retain_invalid_rows_but_hide_them() -> Test {
    let d = Desktop::new(None)?;
    std::fs::create_dir(d.root.path().join("tests"))?;
    std::fs::write(d.root.path().join("tests/retry.rs"), "existing")?;
    let soft = &pair()["candidates"][0];
    let test = &pair()["candidates"][1];
    let rule = &rule();
    let mut rejected = Vec::new();
    for (base, field, value, reason) in [
        (soft, "/title", "x".repeat(81), "invalid_title"),
        (soft, "/rationale", "x".repeat(401), "invalid_rationale"),
        (soft, "/pathPrefix", "../".into(), "invalid_path_prefix"),
        (
            soft,
            "/payload/markdown",
            "x".repeat(2049),
            "payload_too_large",
        ),
        (
            soft,
            "/payload/markdown",
            "[link](local)".into(),
            "invalid_markdown",
        ),
        (
            soft,
            "/payload/markdown",
            "![image](local)".into(),
            "invalid_markdown",
        ),
        (
            soft,
            "/payload/markdown",
            "<b>unsafe</b>".into(),
            "invalid_markdown",
        ),
        (
            test,
            "/payload/content",
            "x".repeat(8193),
            "payload_too_large",
        ),
        (test, "/payload/content", "fn bad(".into(), "invalid_syntax"),
        (
            test,
            "/payload/path",
            "tests/../bad.rs".into(),
            "invalid_test_path",
        ),
        (
            test,
            "/payload/path",
            "src/bad.rs".into(),
            "invalid_test_path",
        ),
        (
            test,
            "/payload/path",
            "tests/retry.rs".into(),
            "target_exists",
        ),
        (
            test,
            "/payload/language",
            "go".into(),
            "language_unsupported",
        ),
        (
            rule,
            "/payload/ruleYaml",
            "x".repeat(4097),
            "payload_too_large",
        ),
        (
            rule,
            "/payload/ruleYaml",
            "id: BAD\nlanguage: rust".into(),
            "invalid_rule_id",
        ),
        (
            rule,
            "/payload/ruleYaml",
            "id: foo\nlanguage: rust".into(),
            "hard_check_unavailable",
        ),
    ] {
        let mut candidate = base.clone();
        *candidate.pointer_mut(field).ok_or("fixture path")? = json!(value);
        rejected.push((candidate, reason));
    }
    for (i, chunk) in rejected.chunks_exact(2).enumerate() {
        let output = fence(json!({"candidates":[chunk[0].0,chunk[1].0]}));
        completed(&d.db, "source", &format!("bad-{i}"), &output)?;
    }
    d.reconcile().await?;
    let mut stmt =
        d.db.prepare("SELECT invalid_reason FROM repo_memory_candidates WHERE validation='invalid' ORDER BY capture_id,ordinal")?;
    let actual = stmt
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<Vec<String>>>()?;
    assert_eq!(
        actual,
        rejected
            .iter()
            .map(|(_, reason)| *reason)
            .collect::<Vec<_>>()
    );
    let page = d.page("p1", None).await?;
    assert!(page.items.is_empty());
    assert_eq!(page.failed_captures.len(), 8);
    assert!(page
        .failed_captures
        .iter()
        .all(|f| f.failure == "no_valid_candidates"));
    Ok(())
}

#[derive(Clone)]
struct Check(bool);
impl KernelModule for Check {
    fn manifest(&self) -> ModuleManifest {
        ModuleManifest {
            id: "fixture-check",
            version: "1",
            api: arr_kernel_api::API_REQ,
            provides: &[CAP_MEMORY_HARD_CHECK],
            requires: &[],
        }
    }
    fn register(&self, r: &mut dyn Registrar) -> Result<(), AppError> {
        let check: Arc<dyn HardCheckRunner> = Arc::new(self.clone());
        r.provide_typed(CAP_MEMORY_HARD_CHECK, Arc::new(check))
    }
}
impl HardCheckRunner for Check {
    fn probe(&self, _: ProbeRequest) -> ProbeReport {
        unreachable!()
    }
    fn run(&self, req: HardCheckRequest) -> HardCheckOutcome {
        assert_eq!(req.binary, BinaryIdentity::Bundled);
        assert!(req.changed_paths.is_empty());
        assert!(req
            .checkout
            .read_dir()
            .expect("empty checkout")
            .next()
            .is_none());
        assert_eq!(
            req.rule_bytes,
            b"id: check-errors\nlanguage: rust\nrule: {}"
        );
        if self.0 {
            HardCheckOutcome::Passed { matches: 0 }
        } else {
            HardCheckOutcome::Skipped(UnavailableReason::SandboxUnsupported)
        }
    }
}

#[tokio::test]
async fn hard_check_uses_an_empty_checkout_and_never_writes_the_rule() -> Test {
    for supported in [false, true] {
        let d = Desktop::new(Some(Check(supported)))?;
        let mut output = pair();
        output["candidates"][0] = rule();
        completed(&d.db, "source", "cap", &fence(output))?;
        d.reconcile().await?;
        let items = d.page("p1", None).await?.items;
        if supported {
            assert_eq!(items.len(), 2);
            let rule = items
                .iter()
                .find(|c| c.payload.contains_key("ruleYaml"))
                .ok_or("rule")?;
            let req = from_value(
                json!({"candidateId":rule.candidate_id,"scope":"repo","requestId":"desktop-request-002"}),
            )?;
            let receipt = d.engine.memory_candidate_resolve(req).await?;
            assert_eq!(json!(receipt)["syncState"], "pending_sync");
            let path: String =
                d.db.query_row("SELECT file_path FROM repo_memory_items", [], |r| r.get(0))?;
            assert!(path.starts_with(".kordox/memory/ast-grep/R-") && path.ends_with(".yml"));
            assert!(!d.root.path().join(path).exists());
        } else {
            assert_eq!(items.len(), 1);
            let reason: String = d.db.query_row(
                "SELECT invalid_reason FROM repo_memory_candidates WHERE ordinal=1",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(reason, "sandbox_unsupported");
        }
    }
    Ok(())
}
