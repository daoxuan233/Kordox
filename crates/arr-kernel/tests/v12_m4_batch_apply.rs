#[path = "fixtures/v12_m4/merge_queue/lab.rs"]
mod lab;
mod module {
    include!("fixtures/v12_m4/merge_queue/module.rs");
    pub use fake_exec::{fixtures, FakeDriverRegistry};

    pub struct WithLauncher(pub Arc<dyn ProcessLauncher>);

    impl KernelModule for WithLauncher {
        fn manifest(&self) -> ModuleManifest {
            Module::default().manifest()
        }

        fn register(&self, r: &mut dyn Registrar) -> Result<(), AppError> {
            let verifier: Arc<dyn VerifierProvider> = Arc::new(Module::default());
            r.provide_typed(CAP_PROCESS, Arc::new(self.0.clone()))?;
            r.provide_typed(CAP_VERIFIER, Arc::new(verifier))
        }
    }
}

use arr_kernel::{
    approval::confirm,
    ipc::dto::{
        MergeBatchReceipt, MergeQueueApplyReq, MergeQueueGetReq, MergeQueueView, MergeRollbackReq,
        SandboxMergePreviewReq, SandboxMergeRecoverReq, SandboxMergeReq,
    },
    projects::write_lock::ProjectWriteLock,
    sandbox::{shadow, FilesystemSandboxStore},
};
use arr_kernel_api::{
    exec::*, ActorContext, AppError, ConfirmReason, ErrorCode, KernelEvent, Tier,
};
use arr_types::runner::contract::ProgramKind;
use async_trait::async_trait;
use lab::{Lab, TestResult};
use rusqlite::params;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, Mutex},
};

const RUN: &str = "11111111-1111-4111-8111-111111111111";
const QUEUE: &str = "22222222-2222-4222-8222-222222222222";
const BATCH: &str = "33333333-3333-4333-8333-333333333333";
const KEY: &str = "batch-apply-test-01";

#[derive(Default)]
struct Audit {
    commands: Mutex<Vec<(PathBuf, Vec<String>)>>,
    target: PathBuf,
    shared_before: Vec<u8>,
    git_env: BTreeMap<String, String>,
}

#[async_trait]
impl ProcessLauncher for Audit {
    fn resolve_program(&self, p: &Path) -> Result<(PathBuf, ProgramKind), AppError> {
        module::fixtures(None).process()?.resolve_program(p)
    }
    async fn spawn(&self, mut spec: SpawnSpec) -> Result<Box<dyn ProcessHandle>, AppError> {
        spec.env.set.extend(self.git_env.clone());
        if spec.args.iter().any(|s| s == "update-ref")
            && spec
                .args
                .contains(&format!("refs/kordox/shadows/pre-merge/{BATCH}").into())
        {
            assert_eq!(
                fs::read(self.target.join("shared")).expect("preimage"),
                self.shared_before
            );
            assert_eq!(
                fs::read(self.target.join("remove")).expect("preimage"),
                b"old"
            );
            assert!(!self.target.join("new").exists());
        }
        self.commands.lock().expect("audit").push((
            spec.cwd.clone(),
            spec.args
                .iter()
                .map(|s| s.to_string_lossy().into_owned())
                .collect(),
        ));
        module::fixtures(None).process()?.spawn(spec).await
    }
    fn open_pipes(&self, spec: PipeSpec) -> Result<ProcessPipes, AppError> {
        module::fixtures(None).process()?.open_pipes(spec)
    }
}

struct Fixture {
    lab: Lab,
    audit: Arc<Audit>,
    locks: ProjectWriteLock,
    base: String,
    tip: String,
}

fn sha(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

// Redirect only Git children, not the parallel test runner. Leave Git's
// GIT_CONFIG_GLOBAL and GIT_CONFIG_NOSYSTEM overrides intact when present.
fn git_env(home: &Path) -> BTreeMap<String, String> {
    BTreeMap::from([
        ("HOME".into(), home.to_string_lossy().into_owned()),
        (
            "XDG_CONFIG_HOME".into(),
            home.to_string_lossy().into_owned(),
        ),
        (
            "GIT_CONFIG_SYSTEM".into(),
            home.join("system.gitconfig").to_string_lossy().into_owned(),
        ),
    ])
}

impl Fixture {
    fn new() -> TestResult<Self> {
        Self::with_checkout(false, false)
    }

    fn lab() -> TestResult<Lab> {
        let mut lab = Lab::new()?;
        lab.paths.data_dir.push("managed");
        fs::create_dir(&lab.paths.data_dir)?;
        fs::create_dir_all(&lab.paths.config_dir)?;
        lab.sql.execute(
            "UPDATE orchestration_runs SET id=?1, review_json=?2 WHERE id='r1'",
            params![
                RUN,
                json!(arr_kernel::ipc::dto::ReviewConfig::default()).to_string()
            ],
        )?;
        Ok(lab)
    }

    fn with_checkout(autocrlf: bool, crlf_attr: bool) -> TestResult<Self> {
        let lab = Self::lab()?;
        let (start, middle, end): (&[u8], &[u8], &[u8]) = if autocrlf || crlf_attr {
            (b"base\n", b"first\n", b"second\n")
        } else {
            (b"base", b"first", b"second")
        };
        let mut files = vec![("shared", start), ("remove", b"old")];
        if crlf_attr {
            files.push((".gitattributes", b"* text=auto eol=crlf\n"));
        }
        let base = lab.revision("", &files)?;
        let first = lab.revision(&base, &[("shared", middle), ("new", b"added")])?;
        let tip = lab.revision(&first, &[("shared", end), ("-remove", b"")])?;
        lab.target(&base)?;
        lab.git(&["read-tree", &base])?;
        if autocrlf {
            lab.git(&["config", "core.autocrlf", "true"])?;
            // Lab::git pins autocrlf=false, so override it for the user's checkout.
            lab.git(&["-c", "core.autocrlf=true", "checkout-index", "--all"])?;
        } else {
            lab.git(&["checkout-index", "--all"])?;
        }
        let sql = &lab.sql;
        lab::card(sql, RUN, "TC-02", &["TC-01"], &first, &tip)?;
        lab::card(sql, RUN, "TC-01", &[], &base, &first)?;
        sql.execute(
            "UPDATE task_cards SET write_scope_json=?1",
            [json!(["new", "shared", "remove"]).to_string()],
        )?;
        let files = json!([
            {"path":"new","change":"added","sha256":sha(b"added")},
            {"path":"remove","change":"deleted","sha256":null},
            {"path":"shared","change":"modified","sha256":sha(end)}
        ]);
        let entries = json!([
            {"entryId":"first","taskCardId":"TC-01","attempt":1,"harvestSha":first},
            {"entryId":"second","taskCardId":"TC-02","attempt":1,"harvestSha":tip}
        ]);
        let digest = sha(arr_types::jcs::canonical_json(
            &json!({"queueId":QUEUE,"baseCommit":base,
            "integrationCommit":tip,"entries":entries,"files":files}),
        )?
        .as_bytes());
        sql.execute(
            "INSERT INTO merge_queues(id,project_id,target_key,target_path,base_commit,head_commit,
            green_commit,verified_commit,state,created_at,updated_at)
            VALUES(?1,'p','root',?2,?3,?4,?3,?4,'active',1,2)",
            params![QUEUE, lab.repo.to_string_lossy(), base, tip],
        )?;
        sql.execute("INSERT INTO merge_queue_batches(id,queue_id,first_seq,last_seq,base_commit,integration_commit,
            batch_digest,files_json,state,created_at) VALUES(?1,?2,1,2,?3,?4,?5,?6,'ready',1)",
            params![BATCH,QUEUE,base,tip,digest,files.to_string()])?;
        for (seq, pos, id, card, parent, commit) in [
            (2, 1, "first", "TC-01", &base, &first),
            (1, 2, "second", "TC-02", &first, &tip),
        ] {
            sql.execute("INSERT INTO merge_queue_entries(id,queue_id,seq,run_id,task_card_id,attempt,card_worktree_id,
                base_sha,harvest_sha,integration_commit,integration_pos,contract_epoch,source,state,batch_id,created_at,updated_at)
                VALUES(?1,?2,?3,?4,?5,1,'w'||?5,?6,?7,?7,?8,0,'card','batched',?9,1,2)",
                params![id,QUEUE,seq,RUN,card,parent,commit,pos,BATCH])?;
        }
        Self::from_lab(lab, base, tip)
    }

    fn from_lab(lab: Lab, base: String, tip: String) -> TestResult<Self> {
        Ok(Self {
            audit: Arc::new(Audit {
                target: lab.repo.clone(),
                shared_before: fs::read(lab.repo.join("shared"))?,
                git_env: git_env(&lab.paths.config_dir),
                ..Default::default()
            }),
            lab,
            locks: ProjectWriteLock::default(),
            base,
            tip,
        })
    }

    fn store(&self) -> FilesystemSandboxStore {
        FilesystemSandboxStore::new(&self.lab.paths).with_exec(ExecServices::new(
            self.audit.clone(),
            Arc::new(module::FakeDriverRegistry),
        ))
    }

    async fn view(&self) -> Result<MergeQueueView, AppError> {
        self.store()
            .queue_view(
                &self.lab.db,
                MergeQueueGetReq {
                    project_id: "p".into(),
                    target_worktree_id: None,
                    cursor: None,
                },
            )
            .await
    }
    async fn request(&self) -> TestResult<MergeQueueApplyReq> {
        let view = self.view().await?;
        let ready = view.ready_batch.ok_or("missing ready batch")?;
        Ok(MergeQueueApplyReq {
            queue_id: view.queue_id.ok_or("queue")?,
            batch_id: ready.batch_id,
            expected_batch_digest: ready.batch_digest,
            expected_target_state: ready.target_state,
            expected_target_head: ready.target_head,
            idempotency_key: KEY.into(),
            approved_out_of_scope_paths: Some(ready.out_of_scope_paths),
            confirm: Some(ready.confirm),
        })
    }
    async fn apply(&self, req: MergeQueueApplyReq) -> Result<MergeBatchReceipt, AppError> {
        self.store()
            .apply_queue_batch_as(&self.lab.db, &self.locks, ActorContext::desktop(), req)
            .await
    }
    fn rollback_request(
        &self,
        res: &MergeBatchReceipt,
        member: usize,
    ) -> Result<MergeRollbackReq, AppError> {
        let id = &res.applied[member].merge_id;
        let key = "batch-rollback-test-01";
        let gate = confirm::issue(
            ConfirmReason::MergeRollback,
            Tier::T2,
            &json!({
                "mergeId":id,"expectedPostMergeState":res.post_merge_state,"shadowRef":res.shadow_ref,"idempotencyKey":key
            }),
        )?;
        Ok(MergeRollbackReq {
            merge_id: id.clone(),
            expected_post_merge_state: res.post_merge_state.clone(),
            idempotency_key: key.into(),
            confirm: Some(gate),
        })
    }
    async fn rollback(&self, res: &MergeBatchReceipt, member: usize) -> Result<(), AppError> {
        self.store()
            .merge_rollback_as(
                &self.lab.db,
                &self.locks,
                ActorContext::desktop(),
                self.rollback_request(res, member)?,
            )
            .await
    }
    fn check_before(&self) -> TestResult {
        assert_eq!(fs::read(self.lab.repo.join("shared"))?, b"base");
        assert_eq!(fs::read(self.lab.repo.join("remove"))?, b"old");
        assert!(!self.lab.repo.join("new").exists());
        assert_eq!(
            self.lab
                .value::<String>("SELECT green_commit FROM merge_queues")?,
            self.base
        );
        Ok(())
    }
    fn counts(&self) -> TestResult<Vec<i64>> {
        [
            "run_events",
            "companion_outbox",
            "approval_audit",
            "sandbox_merges",
        ]
        .iter()
        .map(|table| Ok(self.lab.value(&format!("SELECT count(*) FROM {table}"))?))
        .collect()
    }
}

#[tokio::test]
async fn applies_in_integration_order_without_touching_user_history() -> TestResult {
    let f = Fixture::new()?;
    let before = f.lab.user_state()?;
    let res = f.apply(f.request().await?).await?;
    assert_eq!(res.applied[0].entry_id, "first");
    assert_eq!(res.applied[1].entry_id, "second");
    assert_eq!(res.target_head_after, f.base);
    assert_eq!(f.lab.user_state()?, before);
    assert_eq!(fs::read(f.lab.repo.join("shared"))?, b"second");
    assert_eq!(fs::read(f.lab.repo.join("new"))?, b"added");
    assert!(!f.lab.repo.join("remove").exists());
    assert_eq!(
        res.shadow_ref,
        format!("refs/kordox/shadows/pre-merge/{BATCH}")
    );
    assert_eq!(
        f.lab
            .git(&["show", &format!("{}:shared", res.shadow_ref)])?,
        "base"
    );
    assert_eq!(
        f.lab
            .value::<String>("SELECT green_commit FROM merge_queues")?,
        f.tip
    );
    assert_eq!(
        f.lab.value::<i64>(
            "SELECT count(*) FROM sandbox_merges m JOIN merge_queue_entries e
        ON m.task_card_id=e.task_card_id AND e.attempt=m.attempt AND e.batch_id=m.queue_batch_id
        JOIN merge_queue_batches b ON b.id=e.batch_id WHERE b.shadow_ref=m.shadow_ref
        AND e.integration_pos IS NULL AND m.state='applied' AND e.state='applied'"
        )?,
        2
    );
    let commands = f.audit.commands.lock().expect("audit");
    assert!(!commands.is_empty());
    for (cwd, args) in commands.iter() {
        assert!(!args
            .iter()
            .any(|s| matches!(s.as_str(), "commit" | "merge" | "rebase" | "reset" | "push")));
        if args.iter().any(|arg| arg == "update-ref") {
            assert!(cwd.starts_with(&f.lab.paths.data_dir));
            assert!(args.contains(&res.shadow_ref));
        }
    }
    Ok(())
}

#[tokio::test]
async fn batch_compares_and_restores_checkout_bytes_without_masking_dirty_text() -> TestResult {
    for (autocrlf, attributes) in [(true, false), (false, true), (true, true)] {
        let f = Fixture::with_checkout(autocrlf, attributes)?;
        let shared = f.lab.repo.join("shared");
        let config = format!("core.autocrlf={autocrlf}");
        let status = || f.lab.git(&["-c", &config, "status", "--porcelain"]);
        assert_eq!(f.lab.git(&["cat-file", "-s", "HEAD:shared"])?, "5");
        assert_eq!(fs::read(&shared)?, b"base\r\n");
        assert_eq!(status()?, "");

        // Review the dirty image itself so we exercise preflight, not the state CAS.
        fs::write(&shared, b"user\r\n")?;
        let error = f.apply(f.request().await?).await.expect_err("dirty target");
        assert_eq!(error.code, ErrorCode::MergeConflict);
        assert_eq!(error.detail.ok_or("conflict")?["failedPath"], "shared");
        assert_eq!(fs::read(&shared)?, b"user\r\n");
        fs::write(&shared, b"base\r\n")?;

        let receipt = f.apply(f.request().await?).await?;
        assert_eq!(fs::read(&shared)?, b"second\r\n");
        f.rollback(&receipt, 0).await?;
        assert_eq!(fs::read(&shared)?, b"base\r\n");
        assert_eq!(status()?, "");
    }
    Ok(())
}

#[tokio::test]
async fn batch_uses_global_and_system_autocrlf_in_a_linked_worktree() -> TestResult {
    for config in [".gitconfig", "system.gitconfig"] {
        let mut lab = Fixture::lab()?;
        let base = lab.revision("", &[("shared", b"base\n")])?;
        let tip = lab.revision(&base, &[("shared", b"updated\n")])?;
        lab.target(&base)?;
        fs::write(
            lab.paths.config_dir.join(config),
            b"[core]\n\tautocrlf = true\n",
        )?;
        let target = lab.repo.with_file_name("linked target");
        // Lab::git forces autocrlf=false and disables both config sources.
        let mut git = Command::new("git");
        for (key, _) in std::env::vars_os() {
            if key
                .to_string_lossy()
                .to_ascii_uppercase()
                .starts_with("GIT_")
            {
                git.env_remove(key);
            }
        }
        let output = git
            .current_dir(&lab.repo)
            .envs(git_env(&lab.paths.config_dir))
            .args(["worktree", "add", "--detach"])
            .arg(&target)
            .arg(&base)
            .output()?;
        assert!(output.status.success(), "{output:?}");
        lab.repo = target;
        lab.sql.execute(
            "UPDATE projects SET root_path=?1 WHERE id='p'",
            [lab.repo.to_string_lossy()],
        )?;
        assert!(!lab
            .git(&["config", "--local", "--list"])?
            .contains("core.autocrlf"));
        let eol = lab.git(&["ls-files", "--eol", "--", "shared"])?;
        assert_eq!(eol.split_ascii_whitespace().next(), Some("i/lf"));
        let shared = lab.repo.join("shared");
        assert_eq!(fs::read(&shared)?, b"base\r\n");

        lab::card(&lab.sql, RUN, "TC-01", &[], &base, &tip)?;
        lab.sql
            .execute("UPDATE task_cards SET write_scope_json='[\"shared\"]'", [])?;
        let f = Fixture::from_lab(lab, base, tip)?;
        let host = f
            .lab
            .start(Arc::new(module::WithLauncher(f.audit.clone())), None)?;
        f.lab
            .until("EXISTS(SELECT 1 FROM merge_queue_batches WHERE state='ready')")
            .await?;
        host.stop().await?;
        let receipt = f.apply(f.request().await?).await?;
        assert_eq!(receipt.applied.len(), 1);
        assert_eq!(fs::read(&shared)?, b"updated\r\n");
        f.rollback(&receipt, 0).await?;
        assert_eq!(fs::read(&shared)?, b"base\r\n");
    }
    Ok(())
}

#[tokio::test]
async fn custom_filter_is_rejected_before_converting_the_path() -> TestResult {
    let f = Fixture::new()?;
    let req = f.request().await?;
    f.lab
        .git(&["config", "filter.fixture.smudge", "git version"])?;
    fs::write(
        f.lab.repo.join(".gitattributes"),
        b"shared filter=fixture\n",
    )?;
    assert_filter_rejected(&f, req).await
}

#[tokio::test]
async fn global_attributes_and_drivers_are_rejected_before_conversion() -> TestResult {
    let f = Fixture::new()?;
    let req = f.request().await?;
    let home = &f.lab.paths.config_dir;
    fs::write(
        home.join(".gitconfig"),
        b"[core]\nattributesFile = ~/attributes\n\
          [filter \"fixture\"]\nsmudge = echo invoked > filter-ran\n\
          [filter \"unset\"]\nprocess = echo invoked > filter-ran\n",
    )?;
    // A literal filter=unset is indistinguishable from -filter in check-attr.
    for driver in ["fixture", "unset"] {
        fs::write(home.join("attributes"), format!("shared filter={driver}\n"))?;
        assert_filter_rejected(&f, req.clone()).await?;
        assert!(!f.lab.repo.join("filter-ran").exists());
    }
    Ok(())
}

async fn assert_filter_rejected(f: &Fixture, req: MergeQueueApplyReq) -> TestResult {
    f.audit.commands.lock().expect("audit").clear();
    for error in [
        f.view().await.err().ok_or("filtered preview")?,
        f.apply(req).await.expect_err("filtered apply"),
    ] {
        assert_eq!(error.code, ErrorCode::SandboxViolation);
        assert_eq!(
            error.detail,
            Some(json!({"reason":"unsupported_git_filter","failedPath":"shared"}))
        );
    }
    assert!(!f
        .audit
        .commands
        .lock()
        .expect("audit")
        .iter()
        .any(|(_, args)| args.iter().any(|a| a == "--path=shared")));
    assert_eq!(f.lab.git(&["for-each-ref", "refs/kordox/shadows/"])?, "");
    f.check_before()
}

#[tokio::test]
async fn rejects_cas_drift_before_snapshot_or_writes() -> TestResult {
    let f = Fixture::new()?;
    let reviewed = f.request().await?;
    fs::write(f.lab.repo.join("shared"), b"user")?;
    assert_eq!(
        f.apply(reviewed.clone()).await.expect_err("drift").code,
        ErrorCode::SandboxMergeStale
    );
    assert_eq!(fs::read(f.lab.repo.join("shared"))?, b"user");
    fs::write(f.lab.repo.join("shared"), b"base")?;
    let mut bad = reviewed;
    bad.expected_target_head = f.tip.clone();
    bad.confirm = Some(confirm::issue(
        ConfirmReason::SandboxMerge,
        Tier::T2,
        &json!({
            "queueId":QUEUE,"batchId":BATCH,"expectedBatchDigest":bad.expected_batch_digest,"expectedTargetHead":bad.expected_target_head,
            "expectedTargetState":bad.expected_target_state,"approvedOutOfScopePaths":[]
        }),
    )?);
    assert_eq!(
        f.apply(bad).await.expect_err("head").code,
        ErrorCode::SandboxMergeStale
    );
    assert_eq!(f.lab.git(&["for-each-ref", "refs/kordox/shadows/"])?, "");
    assert_eq!(
        f.lab.value::<i64>("SELECT count(*) FROM sandbox_merges")?,
        0
    );
    f.check_before()
}

#[tokio::test]
async fn exact_out_of_scope_approval_requires_t3() -> TestResult {
    let f = Fixture::new()?;
    let in_scope = f.request().await?;
    f.lab.sql.execute(
        "UPDATE task_cards SET write_scope_json='[\"shared\"]' WHERE id='TC-02'",
        [],
    )?;
    f.lab
        .sql
        .execute("UPDATE merge_queue_batches SET out_of_scope=1", [])?;
    let approved = f.request().await?;
    assert_eq!(
        approved.approved_out_of_scope_paths,
        Some(vec!["remove".into()])
    );
    assert_eq!(
        approved.confirm.as_ref().ok_or("missing gate")?.reason,
        ConfirmReason::OutOfScopeMerge
    );
    assert_eq!(
        f.apply(in_scope).await.expect_err("T2").code,
        ErrorCode::ConfirmDigestMismatch
    );
    let mut no_gate = approved.clone();
    no_gate.confirm = None;
    let err = f.apply(no_gate).await.expect_err("missing T3");
    assert_eq!(err.code, ErrorCode::ConfirmationRequired);
    assert_eq!(err.detail.ok_or("missing detail")?["tier"], "t3");
    f.check_before()?;
    f.apply(approved).await?;
    assert_eq!(
        f.lab.value::<String>(
            "SELECT tier FROM approval_audit WHERE action='merge.apply' AND outcome='succeeded'"
        )?,
        "t3"
    );
    Ok(())
}

#[tokio::test]
async fn second_entry_failure_compensates_the_first_and_releases_the_prefix() -> TestResult {
    let f = Fixture::new()?;
    let req = f.request().await?;
    let remove = f.lab.repo.join("remove");
    let perms = fs::metadata(&remove)?.permissions();
    let mut readonly = perms.clone();
    readonly.set_readonly(true);
    fs::set_permissions(&remove, readonly)?;
    let failure = f.apply(req).await;
    fs::set_permissions(&remove, perms)?;
    assert_eq!(
        failure.expect_err("readonly").code,
        ErrorCode::MergeConflict
    );
    f.check_before()?;
    assert_eq!(
        f.lab
            .value::<String>("SELECT state FROM merge_queue_batches")?,
        "failed"
    );
    assert_eq!(
        f.lab
            .value::<i64>("SELECT count(*) FROM sandbox_merges WHERE state='failed'")?,
        2
    );
    assert_eq!(
        f.lab.value::<i64>(
            "SELECT count(*) FROM merge_queue_entries WHERE state='passed' AND batch_id IS NULL"
        )?,
        2
    );
    assert_eq!(
        f.lab
            .value::<i64>("SELECT count(*) FROM companion_outbox")?,
        0
    );
    Ok(())
}

#[tokio::test]
async fn database_failure_after_last_write_also_compensates() -> TestResult {
    let f = Fixture::new()?;
    f.lab.sql.execute_batch(
        "CREATE TRIGGER reject_projection BEFORE INSERT ON companion_outbox
        BEGIN SELECT RAISE(ABORT,'test'); END;",
    )?;
    assert!(f.apply(f.request().await?).await.is_err());
    f.check_before()?;
    assert_eq!(
        f.lab
            .value::<String>("SELECT state FROM merge_queue_batches")?,
        "failed"
    );
    assert_eq!(
        f.lab
            .value::<i64>("SELECT count(*) FROM run_events WHERE kind='merge.batch_applied'")?,
        0
    );
    Ok(())
}

#[tokio::test]
async fn concurrent_same_key_is_a_single_write_and_key_limits_are_bytes() -> TestResult {
    let f = Fixture::new()?;
    let mut req = f.request().await?;
    for key in ["x".repeat(15), "x".repeat(129), "字".repeat(43)] {
        req.idempotency_key = key;
        assert_eq!(
            f.apply(req.clone()).await.expect_err("size").code,
            ErrorCode::InvalidArgument
        );
    }
    req.idempotency_key = "字".repeat(6);
    let (one, two) = tokio::join!(f.apply(req.clone()), f.apply(req.clone()));
    assert_eq!(one?, two?);
    assert_eq!(
        f.lab.value::<i64>("SELECT count(*) FROM sandbox_merges")?,
        2
    );
    req.expected_target_state = "0".repeat(64);
    assert_eq!(
        f.apply(req).await.expect_err("reused").code,
        ErrorCode::IdempotencyConflict
    );
    Ok(())
}

#[tokio::test]
async fn t3_batch_rollback_preserves_the_full_drifted_image_under_the_selected_merge() -> TestResult
{
    let f = Fixture::new()?;
    let receipt = f.apply(f.request().await?).await?;
    let mut req = f.rollback_request(&receipt, 1)?;
    let edited = b"user change\r\n\0uncommitted";
    fs::write(f.lab.repo.join("new"), edited)?;
    let failure = f
        .store()
        .merge_rollback(&f.lab.db, &f.locks, req.clone())
        .await
        .expect_err("T3 required");
    assert_eq!(failure.code, ErrorCode::RollbackTargetDrifted);
    let detail = failure.detail.ok_or("T3 challenge")?;
    assert_eq!(detail["tier"], "t3");
    assert_eq!(detail["driftedPaths"], json!(["new"]));
    assert_eq!(
        f.lab
            .git(&["for-each-ref", "refs/kordox/shadows/pre-rollback/"])?,
        ""
    );
    req.confirm = Some(serde_json::from_value(detail["confirm"].clone())?);
    f.store()
        .merge_rollback(&f.lab.db, &f.locks, req.clone())
        .await?;
    f.check_before()?;
    f.store()
        .merge_rollback(&f.lab.db, &f.locks, req.clone())
        .await?;
    let store = f.store();
    let gc = shadow::gc(&f.lab.db, &store, arr_kernel::clock::now_utc_ms()).await?;
    assert_eq!(gc.removed, 0);
    let target = f.lab.repo.clone();
    let saved = tokio::task::spawn_blocking(move || {
        shadow::load_rollback_for_test(
            arr_kernel_api::TestOnly::new(),
            &store,
            &target,
            &req.merge_id,
            &["new".into(), "remove".into(), "shared".into()],
        )
    })
    .await??;
    assert_eq!(saved["new"], edited);
    assert_eq!(saved["shared"], b"second");
    assert!(!saved.contains_key("remove"));
    Ok(())
}

#[tokio::test]
async fn failed_batch_rollback_cleans_only_the_aborted_backup() -> TestResult {
    let f = Fixture::new()?;
    let receipt = f.apply(f.request().await?).await?;
    f.lab.sql.execute_batch(
        "CREATE TRIGGER reject_rollback BEFORE UPDATE ON merge_queue_batches
        WHEN NEW.state='rolled_back' BEGIN SELECT RAISE(ABORT,'test'); END;",
    )?;
    assert!(f.rollback(&receipt, 0).await.is_err());
    assert_eq!(fs::read(f.lab.repo.join("shared"))?, b"second");
    assert_eq!(
        f.lab
            .git(&["for-each-ref", "refs/kordox/shadows/pre-rollback/"])?,
        ""
    );
    f.lab.sql.execute_batch("DROP TRIGGER reject_rollback;")?;
    f.rollback(&receipt, 0).await?;
    f.check_before()
}

#[tokio::test]
async fn rollback_from_either_row_rewinds_green_and_invalidates_the_suffix() -> TestResult {
    for index in 0..2 {
        let f = Fixture::new()?;
        lab::card(&f.lab.sql, RUN, "TC-03", &[], &f.tip, &f.tip)?;
        f.lab.sql.execute("INSERT INTO merge_queue_entries(id,queue_id,seq,run_id,task_card_id,attempt,
            card_worktree_id,base_sha,harvest_sha,integration_commit,integration_pos,contract_epoch,source,state,created_at,updated_at)
            VALUES('suffix',?1,3,?2,'TC-03',1,'wTC-03',?3,?3,?3,3,0,'card','verifying',1,2)",
            params![QUEUE,RUN,f.tip])?;
        let before = f.lab.user_state()?;
        let receipt = f.apply(f.request().await?).await?;
        assert_eq!(
            f.lab.value::<i64>(
                "SELECT integration_pos FROM merge_queue_entries WHERE id='suffix'"
            )?,
            1
        );
        f.rollback(&receipt, index).await?;
        f.check_before()?;
        assert_eq!(before, f.lab.user_state()?);
        assert_eq!(
            f.lab.value::<i64>(
                "SELECT count(*) FROM sandbox_merges WHERE rolled_back_at IS NOT NULL"
            )?,
            2
        );
        assert_eq!(
            f.lab
                .value::<String>("SELECT state FROM merge_queue_batches")?,
            "rolled_back"
        );
        assert_eq!(f.lab.value::<i64>("SELECT count(*) FROM merge_queue_entries WHERE state='stale' AND integration_pos IS NULL")?,3);
        assert_eq!(
            f.lab.value::<String>(
                "SELECT group_concat(id,',' ORDER BY updated_at) FROM merge_queue_entries"
            )?,
            "first,second,suffix"
        );
    }
    Ok(())
}

fn card_requests(card: &str) -> (SandboxMergePreviewReq, SandboxMergeReq) {
    (
        SandboxMergePreviewReq {
            run_id: RUN.into(),
            task_card_id: card.into(),
            attempt: Some(1),
            target_worktree_id: None,
        },
        SandboxMergeReq {
            run_id: RUN.into(),
            task_card_id: card.into(),
            attempt: Some(1),
            target_worktree_id: None,
            expected_outputs_digest: "a".repeat(64),
            expected_target_head: "b".repeat(40),
            expected_target_state: "c".repeat(64),
            idempotency_key: KEY.into(),
            confirm: arr_kernel_api::ConfirmGate {
                reason: ConfirmReason::SandboxMerge,
                digest: "d".repeat(64),
            },
            approved_out_of_scope_paths: vec![],
            allow_remerge: false,
        },
    )
}

#[tokio::test]
async fn queued_card_is_blocked_in_preview_and_apply() -> TestResult {
    let f = Fixture::new()?;
    let (preview, apply) = card_requests("TC-01");
    let err = f
        .store()
        .merge_preview(&f.lab.db, preview)
        .await
        .err()
        .ok_or("preview bypass")?;
    assert_eq!(err.code, ErrorCode::MergeQueued);
    let err = f
        .store()
        .merge_outputs(&f.lab.db, &f.locks, apply)
        .await
        .err()
        .ok_or("apply bypass")?;
    assert_eq!(err.code, ErrorCode::MergeQueued);
    Ok(())
}

async fn single_write(rollback: bool) -> TestResult {
    let f = Fixture::new()?;
    let module = module::Module::default();
    let host = f
        .lab
        .start(Arc::new(module.clone()), Some(module.0.launcher.clone()))?;
    host.sink.notify_batch_applied();
    f.lab
        .until("EXISTS(SELECT 1 FROM merge_queue_batches WHERE state='ready')")
        .await?;
    let req = f.request().await?;
    let mut before = f.counts()?;
    let receipt = f.apply(req.clone()).await?;
    let (kind, projection) = if rollback {
        before = f.counts()?;
        f.rollback(&receipt, 1).await?;
        ("merge.batch_rolled_back", "merge.rolled_back")
    } else {
        ("merge.batch_applied", "merge.applied")
    };
    let after = f.counts()?;
    assert_eq!(after[0], before[0] + 1);
    assert_eq!(after[1], before[1] + 1);
    assert_eq!(
        f.lab.sql.query_row(
            "SELECT count(*) FROM run_events WHERE run_id=?1 AND idempotency_key=?2 AND kind=?3",
            params![RUN, format!("{kind}:{BATCH}"), kind],
            |r| r.get::<_, i64>(0)
        )?,
        1
    );
    let summary: String = f.lab.sql.query_row(
        "SELECT summary_json FROM companion_outbox WHERE kind=?1",
        [projection],
        |r| r.get(0),
    )?;
    assert_eq!(
        serde_json::from_str::<Value>(&summary)?,
        json!({"type":projection,"runId":RUN,"batchId":BATCH})
    );
    if rollback {
        f.rollback(&receipt, 1).await?;
    } else {
        assert_eq!(receipt, f.apply(req).await?);
    }
    let events = host.stop().await?;
    assert!(!events
        .iter()
        .any(|e| matches!(e, KernelEvent::SandboxMerged { .. })));
    assert_eq!(after, f.counts()?);
    Ok(())
}

#[tokio::test]
async fn merge_batch_applied_single_write() -> TestResult {
    single_write(false).await
}

#[tokio::test]
async fn merge_batch_rolled_back_single_write() -> TestResult {
    single_write(true).await
}

async fn interrupted_batch(f: &Fixture) -> TestResult<SandboxMergeRecoverReq> {
    f.lab.sql.execute_batch(
        "CREATE TRIGGER stop_after_reserve BEFORE UPDATE ON merge_queue_batches
        WHEN OLD.state='applying' BEGIN SELECT RAISE(ABORT,'interrupt'); END;",
    )?;
    assert!(f.apply(f.request().await?).await.is_err());
    f.lab
        .sql
        .execute_batch("DROP TRIGGER stop_after_reserve;")?;
    let id = f.view().await?.interrupted_merge_id.ok_or("interrupted")?;
    // Simulate process loss after the first member's replacements.
    fs::write(f.lab.repo.join("shared"), b"first")?;
    fs::write(f.lab.repo.join("new"), b"added")?;
    let mut req = SandboxMergeRecoverReq {
        merge_id: id,
        confirm: None,
    };
    let error = f
        .store()
        .merge_recover(&f.lab.db, &f.locks, req.clone())
        .await
        .expect_err("confirmation");
    assert_eq!(error.code, ErrorCode::ConfirmationRequired);
    let challenge = error.detail.ok_or("gate")?;
    assert_eq!(challenge["summary"], "Restore interrupted merge batch");
    req.confirm = Some(serde_json::from_value(challenge)?);
    Ok(req)
}

#[tokio::test]
async fn interrupted_reservation_recovers_the_whole_batch_with_desktop_confirmation() -> TestResult
{
    let f = Fixture::new()?;
    let req = interrupted_batch(&f).await?;
    f.store().merge_recover(&f.lab.db, &f.locks, req).await?;
    f.check_before()?;
    assert!(f.view().await?.interrupted_merge_id.is_none());
    assert_eq!(
        f.lab
            .value::<String>("SELECT state FROM merge_queue_batches")?,
        "failed"
    );
    Ok(())
}

async fn confirm_failure_only(
    f: &Fixture,
    mut req: SandboxMergeRecoverReq,
    head: Option<&str>,
    code: ErrorCode,
    paths: &[&str],
) -> TestResult {
    let state = || -> TestResult<_> {
        Ok((
            f.lab.user_state()?,
            fs::read(f.lab.repo.join("shared"))?,
            fs::read(f.lab.repo.join("new"))?,
            fs::read(f.lab.repo.join("remove"))?,
        ))
    };
    let before = state()?;
    let error = f
        .store()
        .merge_recover(&f.lab.db, &f.locks, req.clone())
        .await
        .expect_err("restore consent does not authorize releasing the batch");
    assert_eq!(error.code, ErrorCode::ConfirmDigestMismatch);
    assert_eq!(state()?, before);
    req.confirm = None;
    let error = f
        .store()
        .merge_recover(&f.lab.db, &f.locks, req.clone())
        .await
        .expect_err("separate confirmation");
    assert_eq!(error.code, ErrorCode::ConfirmationRequired);
    let challenge = error.detail.ok_or("failure-only challenge")?;
    assert_eq!(challenge["summary"], "Mark interrupted merge batch failed");
    assert_eq!(
        f.view().await?.interrupted_merge_id.as_ref(),
        Some(&req.merge_id)
    );
    assert_eq!(state()?, before);
    let row = f
        .lab
        .db
        .sandbox_merge(&req.merge_id)
        .await?
        .ok_or("merge")?;
    let mut detail = json!({
        "operation":"mark_interrupted_batch_failed","batchId":BATCH,"mergeId":req.merge_id,
        "shadowRef":format!("refs/kordox/shadows/pre-merge/{BATCH}"),"targetPath":row.target_path,
        "targetHead":head,"inspectionError":code,"driftedPaths":paths,"filesystemModified":false
    });
    req.confirm = Some(serde_json::from_value(challenge)?);
    assert_eq!(
        req.confirm,
        Some(confirm::issue(
            ConfirmReason::SandboxMerge,
            Tier::T2,
            &detail
        )?)
    );
    f.store().merge_recover(&f.lab.db, &f.locks, req).await?;
    assert_eq!(state()?, before);
    let audit: String = f.lab.value(
        "SELECT detail_json FROM approval_audit WHERE action='merge.recover' AND outcome='succeeded'",
    )?;
    detail["targetPath"] = arr_types::redact::Redactor::diagnostics()
        .location(&row.target_path)
        .into();
    assert_eq!(serde_json::from_str::<Value>(&audit)?, detail);
    let view = f.view().await?;
    assert!(view.interrupted_merge_id.is_none());
    assert_eq!(view.entries.len(), 2);
    assert!(view.entries.iter().all(|e| e.state == "passed"));
    assert_eq!(
        f.lab
            .value::<String>("SELECT state FROM merge_queue_batches")?,
        "failed"
    );
    assert_eq!(
        f.lab
            .value::<i64>("SELECT count(*) FROM sandbox_merges WHERE state='failed'")?,
        2
    );
    Ok(())
}

#[tokio::test]
async fn interrupted_batch_drift_needs_new_consent_and_releases_the_target() -> TestResult {
    let mut f = Fixture::new()?;
    let req = interrupted_batch(&f).await?;
    fs::write(f.lab.repo.join("shared"), b"new user edit")?;
    fs::write(f.lab.repo.join("new"), b"another edit")?;
    confirm_failure_only(
        &f,
        req,
        Some(&f.base),
        ErrorCode::RollbackTargetDrifted,
        &["new", "shared"],
    )
    .await?;

    let host = f.lab.start(Arc::new(module::Module::default()), None)?;
    f.lab
        .until("EXISTS(SELECT 1 FROM merge_queue_batches WHERE state='ready')")
        .await?;
    host.stop().await?;
    assert_ne!(f.request().await?.batch_id, BATCH);

    // The released entries still belong to the queue. An unrelated card can merge again.
    lab::card(&f.lab.sql, RUN, "TC-03", &[], &f.base, &f.tip)?;
    merge_individual(&mut f, "TC-03", "independent").await?;
    assert_eq!(fs::read(f.lab.repo.join("shared"))?, b"new user edit");
    assert_eq!(fs::read(f.lab.repo.join("new"))?, b"another edit");
    Ok(())
}

#[tokio::test]
async fn interrupted_batch_preserves_changed_head_and_index() -> TestResult {
    let f = Fixture::new()?;
    let req = interrupted_batch(&f).await?;
    f.lab.target(&f.tip)?;
    f.lab.git(&["read-tree", &f.tip])?;
    confirm_failure_only(&f, req, Some(&f.tip), ErrorCode::SandboxMergeStale, &[]).await?;

    let f = Fixture::new()?;
    let req = interrupted_batch(&f).await?;
    f.lab.git(&["add", "--", "shared"])?;
    confirm_failure_only(
        &f,
        req,
        Some(&f.base),
        ErrorCode::MergeConflict,
        &["shared"],
    )
    .await
}

#[tokio::test]
async fn interrupted_batch_can_release_a_missing_snapshot_or_moved_project() -> TestResult {
    let f = Fixture::new()?;
    let req = interrupted_batch(&f).await?;
    f.lab.git(&[
        "update-ref",
        "-d",
        &format!("refs/kordox/shadows/pre-merge/{BATCH}"),
    ])?;
    confirm_failure_only(&f, req, Some(&f.base), ErrorCode::ShadowMissing, &[]).await?;

    let f = Fixture::new()?;
    let req = interrupted_batch(&f).await?;
    let moved = tempfile::tempdir()?;
    let moved_root = dunce::canonicalize(moved.path())?;
    f.lab.sql.execute(
        "UPDATE projects SET root_path=?1 WHERE id='p'",
        [moved_root.to_string_lossy()],
    )?;
    confirm_failure_only(&f, req, None, ErrorCode::SandboxMergeStale, &[]).await?;
    assert_eq!(fs::read_dir(moved.path())?.count(), 0);
    Ok(())
}

#[tokio::test]
async fn write_lock_run_retains_individual_preview_confirmation_and_receipt() -> TestResult {
    let mut f = Fixture::new()?;
    f.lab.sql.execute_batch("DELETE FROM merge_queue_entries; DELETE FROM merge_queue_batches; DELETE FROM merge_queues;
        UPDATE orchestration_runs SET write_isolation='write_lock';")?;
    merge_individual(&mut f, "TC-01", "shared").await
}

async fn merge_individual(f: &mut Fixture, card: &str, rel: &str) -> TestResult {
    use arr_kernel::sandbox::{HarvestCtx, SandboxSeed, SandboxStore};
    let isolated = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR"))?;
    f.lab.paths.sandbox_work_dir = dunce::canonicalize(isolated.path())?;
    let sql = &f.lab.sql;
    sql.execute("INSERT INTO orchestration_steps(id,run_id,task_card_id,seq,phase,kind,role,attempt,state,created_at)
        VALUES('step',?1,?2,1,'execution','execution','codex',1,'done',0)",[RUN, card])?;
    let store = f.store();
    let work = f
        .lab
        .paths
        .span_sandbox_dir(&arr_kernel::ids::new_id())?
        .join("work");
    fs::create_dir_all(&work)?;
    let seed = store.seed(
        &SandboxSeed {
            base_head: None,
            project_root: f.lab.repo.clone(),
            run_id: RUN.into(),
            card_key: card.into(),
            attempt: 1,
            write_scope: vec![rel.into()],
        },
        &work,
    )?;
    fs::write(work.join(rel), b"individual")?;
    f.lab
        .db
        .record_outputs(&store.harvest(
            &HarvestCtx {
                seed,
                task_card_id: card.into(),
                step_id: "step".into(),
            },
            &work,
        )?)
        .await?;
    let (selection, mut req) = card_requests(card);
    let preview = store.clone().merge_preview(&f.lab.db, selection).await?;
    assert!(preview.interrupted_merge_id.is_none());
    req.expected_outputs_digest = preview.outputs_digest;
    req.expected_target_head = preview.target_head;
    req.expected_target_state = preview.target_state;
    let failure = store
        .clone()
        .merge_outputs(&f.lab.db, &f.locks, req.clone())
        .await
        .err()
        .ok_or("invalid gate")?;
    assert_eq!(failure.code, ErrorCode::ConfirmDigestMismatch);
    req.confirm = preview.confirm;
    let receipt = store
        .clone()
        .merge_outputs(&f.lab.db, &f.locks, req.clone())
        .await?;
    assert_eq!(receipt.merged_files, vec![rel]);
    assert!(!receipt.replayed);
    assert_eq!(fs::read(f.lab.repo.join(rel))?, b"individual");
    let replay = store.merge_outputs(&f.lab.db, &f.locks, req).await?;
    assert!(replay.replayed);
    assert_eq!(receipt.merge_id, replay.merge_id);
    Ok(())
}

#[tokio::test]
async fn recovered_contract_gates_feed_real_scheduler_and_batch_apply() -> TestResult {
    let f = Fixture::new()?;
    f.lab.sql.execute_batch("DELETE FROM merge_queue_entries; DELETE FROM merge_queue_batches; DELETE FROM merge_queues;")?;
    arr_kernel::runs::RunService::new(&f.lab.paths, |_| {})
        .recover_contracts(&f.lab.db)
        .await?;
    assert_eq!(
        f.lab
            .value::<i64>("SELECT count(*) FROM run_events WHERE kind='contract.gate'")?,
        2
    );
    let host = f.lab.start(Arc::new(module::Module::default()), None)?;
    f.lab
        .until("EXISTS(SELECT 1 FROM merge_queue_batches WHERE state='ready')")
        .await?;
    let view = f.view().await?;
    let queue = view.queue_id.ok_or("queue")?;
    let req = f.request().await?;
    let receipt = f
        .store()
        .apply_queue_batch_with_events_as(
            &f.lab.db,
            &f.locks,
            ActorContext::desktop(),
            req,
            Some(host.sink.clone()),
        )
        .await?;
    assert_eq!(receipt.applied.len(), 2);
    assert_eq!(fs::read(f.lab.repo.join("shared"))?, b"second");
    let green = f
        .lab
        .value::<String>("SELECT green_commit FROM merge_queues")?;
    let reference = format!("refs/kordox/queue/{queue}/green");
    for _ in 0..100 {
        if f.lab
            .git(&["for-each-ref", "--format=%(objectname)", &reference])?
            == green
        {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(f.lab.git(&["rev-parse", &reference])?, green);
    assert!(!host
        .stop()
        .await?
        .iter()
        .any(|e| matches!(e, KernelEvent::SandboxMerged { .. })));
    Ok(())
}
