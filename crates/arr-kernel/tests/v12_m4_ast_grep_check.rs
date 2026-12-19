#![forbid(unsafe_code)]
use arr_kernel::{
    approval::confirm,
    kernel::KernelBuilder,
    paths::AppPaths,
    runs::RunService,
    storage::{
        repo::{
            approval_audit::{self, AuditEntry},
            card_verifications::CardVerification,
            verify_profiles::{mark_trusted, VerifyProfileSource},
        },
        Storage,
    },
    verification::ast_grep::verify_fixture,
};
use arr_kernel_api::{
    memory::{
        BinaryIdentity, HardCheckOutcome, HardCheckRequest, HardCheckRunner, ProbeReport,
        ProbeRequest, CAP_MEMORY_HARD_CHECK,
    },
    verify::{VerifyCheckStatus as Status, VerifyLevel},
    ActorContext, AppError, ConfirmReason, KernelModule, ModuleManifest, Registrar, TestOnly, Tier,
    API_REQ,
};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs, path::PathBuf, sync::Arc};

type Test<T = ()> = Result<T, Box<dyn std::error::Error>>;

#[derive(Clone)]
struct Stub(PathBuf);

impl KernelModule for Stub {
    fn manifest(&self) -> ModuleManifest {
        ModuleManifest {
            id: "hard-check-test",
            version: "1.0.0",
            api: API_REQ,
            provides: &[CAP_MEMORY_HARD_CHECK],
            requires: &[],
        }
    }
    fn register(&self, reg: &mut dyn Registrar) -> Result<(), AppError> {
        let runner: Arc<dyn HardCheckRunner> = Arc::new(self.clone());
        reg.provide_typed(CAP_MEMORY_HARD_CHECK, Arc::new(runner))
    }
}

impl HardCheckRunner for Stub {
    fn probe(&self, _: ProbeRequest) -> ProbeReport {
        panic!("verification must not discover executables")
    }
    fn run(&self, req: HardCheckRequest) -> HardCheckOutcome {
        assert_eq!(req.checkout, self.0);
        assert_eq!(req.rule_bytes, b"approved");
        assert_eq!(req.changed_paths, ["src/a.rs"]);
        assert_eq!(
            req.binary,
            BinaryIdentity::External {
                path: self.0.join("ast-grep"),
                sha256: "a".repeat(64),
                version: "0.51.4".into(),
                confirmed_at: 42
            }
        );
        HardCheckOutcome::Failed {
            matches: 1,
            excerpt: json!([{"path":"src/a.rs","line":3,"text":"must not leak"}]).to_string(),
        }
    }
}

async fn trusted(sql: &mut Connection, db: &Storage) -> Test<String> {
    sql.execute_batch("INSERT INTO sessions(id,project_id,title,status,created_at,updated_at) VALUES ('s','p','Session','done',1,1);
        INSERT INTO turns(id,session_id,seq,user_prompt,created_at) VALUES ('t','s',1,'Test',1);
        INSERT INTO orchestration_runs(id,project_id,session_id,turn_id,state,route_mode,execution_mode,review_json,aliases_revision,created_at,updated_at)
        VALUES ('run','p','s','t','execution','auto','sandbox','{}','v1',1,1);
        INSERT INTO task_cards(id,run_id,card_key,seq,title,goal,write_scope_json,acceptance_json,stage,r3_limit,created_at,updated_at,attempts,exec_state,verify_state)
        VALUES ('card','run','TC-01',1,'Card','Goal','[]','[]','dispatched',1,1,1,1,'running','running');")?;
    let profile = db
        .insert_verify_profile_snapshot("p", VerifyProfileSource::RepoFile, "version = 1")
        .await?;
    let actor = ActorContext::desktop().fill_request_id("trust".into());
    let gate = confirm::issue(
        ConfirmReason::VerifyTrust,
        Tier::T2,
        &json!({
            "decisionId":"d","rev":"0","profileId":profile.id,"configSha256":profile.config_sha256,
            "commandDetails":"Verify","channel":"desktop"
        }),
    )?;
    let tx = sql.transaction()?;
    tx.execute(
        "UPDATE orchestration_runs SET verify_profile_id=?1 WHERE id='run'",
        [&profile.id],
    )?;
    tx.execute(
        "INSERT INTO decisions(id,run_id,kind,state,title,context_json,options_json,choice,
        choice_json,actor,actor_channel,request_id,created_at,resolved_at,rev)
        VALUES ('d','run','verify_untrusted','resolved','Confirm',json_quote('Verify'),'[]',
        'trust_and_run',?1,'user','desktop','trust',1,2,1)",
        [json!({"confirm":gate}).to_string()],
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
            request_id: Some("trust".into()),
            outcome: "succeeded".into(),
            detail: json!({"config_sha256":profile.config_sha256,"runId":"run","decisionId":"d","confirm":gate}),
            occurred_at: 2,
        },
    )?;
    mark_trusted(&tx, "p", &profile.id, &actor, seq)?;
    tx.commit()?;
    Ok(profile.id)
}

async fn check(available: bool) -> Test {
    let temp = tempfile::tempdir()?;
    let root = dunce::canonicalize(temp.path())?;
    let paths = AppPaths {
        data_dir: root.clone(),
        db_path: root.join("db"),
        config_dir: root.join("config"),
        aliases_path: root.join("aliases"),
        log_dir: root.join("log"),
        temp_dir: root.join("tmp"),
        sandbox_work_dir: root.join("sandbox"),
    };
    let db = Storage::init(&paths)?;
    let mut sql = Connection::open(&paths.db_path)?;
    sql.execute(
        "INSERT INTO projects(id,name,root_path,created_at) VALUES('p','Test',?1,1)",
        [root.to_str().ok_or("root")?],
    )?;
    let profile_id = trusted(&mut sql, &db).await?;
    let tree = root.join("verifier-worktrees/project/test/tree");
    fs::create_dir_all(&tree)?;
    let dir = root.join(".kordox/memory/ast-grep");
    fs::create_dir_all(&dir)?;
    let sha = hex::encode(Sha256::digest(b"approved"));
    for (id, sync, bytes) in [
        ("R-AAAA", "synced", "approved"),
        ("R-BBBB", "pending_sync", "approved"),
        ("R-CCCC", "synced", "changed"),
    ] {
        fs::write(dir.join(format!("{id}.yml")), bytes)?;
        sql.execute("INSERT INTO repo_memory_items(id,project_id,rule_id,kind,scope_prefix,file_path,content_sha256,sync_state,synced_at,state,created_at)
            VALUES (?1,'p',?1,'ast_grep_rule','src',?2,?3,?4,?5,'active',1)",params![id,format!(".kordox/memory/ast-grep/{id}.yml"),sha,sync,(sync=="synced").then_some(1)])?;
    }
    let counts = || {
        sql.query_row("SELECT (SELECT count(*) FROM repo_memory_items),
            (SELECT count(*) FROM repo_memory_hits),(SELECT count(*) FROM repo_memory_candidates),
            (SELECT count(*) FROM repo_memory_captures),(SELECT sum(hit_count) FROM repo_memory_items)",[],
            |r| Ok::<[i64;5],_>([r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?]))
    };
    let before = counts()?;
    db.feature_setting_set("memory.astGrep",json!({"v":1,"source":"external","path":tree.join("ast-grep"),"version":"0.51.4","sha256":"a".repeat(64),"confirmedAt":42})).await?;
    let builder = KernelBuilder::new(db.clone());
    let kernel = if available {
        builder.with_module(Arc::new(Stub(tree.clone())))
    } else {
        builder
    }
    .build()?;
    let runs = RunService::new(&paths, |_| {})
        .with_kernel(&kernel)
        .with_hard_check(&kernel);
    let row = CardVerification {
        id: String::new(),
        task_card_id: "card".into(),
        attempt: 1,
        round: 0,
        profile_id,
        harvest_sha: None,
        check_id: "memory.ast_grep".into(),
        level: Some(VerifyLevel::Lint),
        status: Status::Skipped,
        exit_code: None,
        duration_ms: None,
        log_sha256: None,
        log_bytes: None,
        excerpt: None,
        full_artifact_id: None,
        started_at: 1,
        ended_at: None,
    };
    let verify = |changed| {
        verify_fixture(
            TestOnly::new(),
            &db,
            &runs,
            "p",
            &tree,
            row.clone(),
            changed,
        )
    };
    assert!(verify(vec!["src-other/a.rs".into()])
        .await
        .map_err(AppError::from)?
        .is_none());
    assert!(db
        .card_verifications_for_round("card", 1, 0)
        .await?
        .is_empty());
    let result = verify(vec!["src/a.rs".into(), "other.rs".into()])
        .await
        .map_err(AppError::from)?
        .ok_or("missing result")?;
    assert_eq!(counts()?, before);
    assert_eq!(
        db.card_verifications_for_round("card", 1, 0).await?,
        std::slice::from_ref(&result)
    );
    let excerpt: Value = serde_json::from_str(result.excerpt.as_deref().ok_or("missing excerpt")?)?;
    if available {
        assert_eq!(result.status, Status::Failed);
        assert_eq!(
            excerpt,
            json!({"schema":"kordox.ast-grep-matches/1","matches":[{"ruleId":"R-AAAA","path":"src/a.rs","line":3}],
        "skippedRules":[{"ruleId":"R-BBBB","reason":"not_synced"},{"ruleId":"R-CCCC","reason":"content_changed"}]})
        );
    } else {
        assert_eq!(result.status, Status::Skipped);
        assert_eq!(excerpt["reason"], "hard_check_unavailable");
    }
    Ok(())
}

#[tokio::test]
async fn scoped_matches_fail_and_skip_unsynced_or_drifted_rules() -> Test {
    check(true).await
}

#[tokio::test]
async fn no_capability_is_skipped_not_passed() -> Test {
    check(false).await
}
