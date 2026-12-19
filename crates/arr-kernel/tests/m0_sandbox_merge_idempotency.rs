#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;

use std::{error::Error, fs, path::PathBuf, process::Command};

use arr_kernel::{
    error::{AppError, ErrorCode},
    ids::new_id,
    ipc::dto::*,
    paths::AppPaths,
    projects::write_lock::ProjectWriteLock,
    sandbox::{
        worktree::WorktreeManager, FilesystemSandboxStore, HarvestCtx, SandboxSeed, SandboxStore,
    },
    storage::Storage,
};
use arr_kernel_api::{ConfirmReason, Tier};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

type Result<T = ()> = std::result::Result<T, Box<dyn Error>>;

struct Lab {
    db: Storage,
    sql: Connection,
    paths: AppPaths,
    target: PathBuf,
    selection: SandboxMergePreviewReq,
    locks: ProjectWriteLock,
    _temp: tempfile::TempDir,
}

impl Lab {
    async fn new(outside: bool) -> Result<Self> {
        Self::seeded(outside, false).await
    }
    async fn seeded(outside: bool, two_modified: bool) -> Result<Self> {
        Self::with_fixture_paths(outside, two_modified.then_some("second.txt"), &[]).await
    }
    async fn with_fixture_paths(
        outside: bool,
        second: Option<&str>,
        extras: &[&str],
    ) -> Result<Self> {
        let temp = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR"))?;
        let base = dunce::canonicalize(temp.path())?;
        let data = base.join("data");
        let paths = AppPaths {
            data_dir: data.clone(),
            db_path: data.join("db"),
            log_dir: data.join("log"),
            config_dir: data.join("config"),
            aliases_path: data.join("aliases"),
            temp_dir: base.join("tmp"),
            sandbox_work_dir: data.join("work"),
        };
        let target = base.join("project");
        fs::create_dir(&target)?;
        let db = Storage::init(&paths)?;
        let sql = Connection::open(&paths.db_path)?;
        let run = new_id();
        let card = new_id();
        let step = new_id();
        sql.execute(
            "INSERT INTO projects (id,name,root_path,created_at) VALUES ('p','Fixture',?1,0)",
            [target.to_str().ok_or("path")?],
        )?;
        sql.execute_batch("INSERT INTO sessions(id,project_id,title,status,created_at,updated_at) VALUES('s','p','Merge','idle',0,0);
            INSERT INTO turns(id,session_id,seq,user_prompt,created_at) VALUES('turn','s',1,'Merge',0);")?;
        sql.execute("INSERT INTO orchestration_runs(id,project_id,session_id,turn_id,state,route_mode,execution_mode,review_json,aliases_revision,created_at,updated_at,ended_at)
            VALUES(?1,'p','s','turn','completed','auto','sandbox',?2,'test',0,0,1)",params![run,serde_json::to_string(&ReviewConfig::default())?])?;
        sql.execute("INSERT INTO task_cards(id,run_id,card_key,seq,title,goal,write_scope_json,acceptance_json,stage,r3_limit,created_at,updated_at)
            VALUES(?1,?2,'TC-01',1,'Fixture','Merge','[\"edit.txt\"]','[]','dispatched',2,0,0)",params![card,run])?;
        sql.execute("INSERT INTO orchestration_steps(id,run_id,task_card_id,seq,phase,kind,role,attempt,state,created_at)
            VALUES(?1,?2,?3,1,'execution','execution','codex',1,'done',0)",params![step,run,card])?;
        let store = FilesystemSandboxStore::new(&paths);
        fs::write(target.join("edit.txt"), b"original")?;
        if let Some(second) = second {
            fs::write(target.join(second), b"second original")?;
        }
        let work = paths.span_sandbox_dir(&new_id())?.join("work");
        fs::create_dir_all(&work)?;
        let seed = store.seed(
            &SandboxSeed {
                base_head: None,
                project_root: target.clone(),
                run_id: run.clone(),
                card_key: "TC-01".into(),
                attempt: 1,
                write_scope: [Some("edit.txt"), second]
                    .into_iter()
                    .flatten()
                    .map(str::to_owned)
                    .collect(),
            },
            &work,
        )?;
        fs::write(work.join("edit.txt"), b"reviewed")?;
        if let Some(second) = second {
            fs::write(work.join(second), b"second reviewed")?;
        }
        if outside {
            fs::create_dir(work.join("extra"))?;
            fs::write(work.join("extra/one"), b"one")?;
            fs::write(work.join("two"), b"two")?;
        }
        for path in extras {
            let path = work.join(path);
            fs::create_dir_all(path.parent().ok_or("missing fixture parent")?)?;
            fs::write(path, b"outside scope")?;
        }
        db.record_outputs(&store.harvest(
            &HarvestCtx {
                seed,
                task_card_id: card.clone(),
                step_id: step,
            },
            &work,
        )?)
        .await?;
        Ok(Self {
            db,
            sql,
            paths,
            target,
            selection: SandboxMergePreviewReq {
                run_id: run,
                task_card_id: card,
                attempt: None,
                target_worktree_id: None,
            },
            locks: ProjectWriteLock::default(),
            _temp: temp,
        })
    }
    fn store(&self) -> FilesystemSandboxStore {
        FilesystemSandboxStore::new(&self.paths).with_exec(fake_exec::fixtures(None))
    }
    async fn preview(&self) -> Result<SandboxMergePreviewRes> {
        Ok(self
            .store()
            .merge_preview(&self.db, self.selection.clone())
            .await?)
    }
    async fn req(&self) -> Result<SandboxMergeReq> {
        let preview = self.preview().await?;
        Ok(SandboxMergeReq {
            run_id: self.selection.run_id.clone(),
            task_card_id: self.selection.task_card_id.clone(),
            attempt: None,
            target_worktree_id: self.selection.target_worktree_id.clone(),
            expected_outputs_digest: preview.outputs_digest,
            expected_target_head: preview.target_head,
            expected_target_state: preview.target_state,
            idempotency_key: new_id(),
            confirm: preview.confirm,
            approved_out_of_scope_paths: vec![],
            allow_remerge: false,
        })
    }
    async fn apply(&self, req: SandboxMergeReq) -> std::result::Result<SandboxMergeRes, AppError> {
        self.store().merge_outputs(&self.db, &self.locks, req).await
    }
    async fn reconfirm(&self, req: &mut SandboxMergeReq) -> Result {
        let challenge = rejected(
            self.apply(req.clone()).await,
            ErrorCode::ConfirmationRequired,
        )?;
        let gate: ConfirmGate =
            serde_json::from_value(challenge.detail.ok_or("missing merge challenge")?)?;
        assert_eq!(gate.reason, req.confirm.reason);
        assert_ne!(gate.digest, req.confirm.digest);
        req.confirm = gate;
        Ok(())
    }
    fn count(&self, query: &str) -> Result<u32> {
        Ok(self.sql.query_row(query, [], |r| r.get(0))?)
    }
    fn git(&self, args: &[&str]) -> Result {
        let out = Command::new("git")
            .args([
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=test@example.invalid",
                "-c",
                "commit.gpgSign=false",
            ])
            .args(args)
            .current_dir(&self.target)
            .output()?;
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        Ok(())
    }

    fn choose_worktree_target(&mut self) -> Result<PathBuf> {
        self.git(&["init", "-b", "main"])?;
        self.git(&["add", "edit.txt"])?;
        self.git(&["commit", "-m", "base"])?;
        let id = new_id();
        self.sql.execute("INSERT INTO turns(id,session_id,seq,user_prompt,created_at) VALUES('other','s',2,'Target',0)", [])?;
        self.sql.execute(
            "INSERT INTO orchestration_runs(id,project_id,session_id,turn_id,state,route_mode,execution_mode,review_json,aliases_revision,created_at,updated_at,ended_at)
             SELECT ?1,project_id,session_id,'other',state,route_mode,execution_mode,review_json,aliases_revision,0,0,1
             FROM orchestration_runs WHERE id=?2",
            params![id, self.selection.run_id],
        )?;
        let branch = format!("arrangement/wt-{}", id[19..].replace('-', ""));
        let target = self.paths.data_dir.join("worktrees").join(&id);
        self.git(&[
            "worktree",
            "add",
            "-b",
            &branch,
            target.to_str().ok_or("path")?,
            "HEAD",
        ])?;
        let head = Command::new("git")
            .args(["rev-parse", "HEAD"])
            .current_dir(&target)
            .output()?;
        assert!(head.status.success());
        self.sql.execute(
            "INSERT INTO project_worktrees(run_id,branch,base_sha,created_at) VALUES(?1,?2,?3,1)",
            params![id, branch, std::str::from_utf8(&head.stdout)?.trim()],
        )?;
        self.selection.target_worktree_id = Some(id);
        Ok(target)
    }

    async fn interrupt_worktree_merge(&mut self) -> Result<(String, PathBuf)> {
        let target = self.choose_worktree_target()?;
        let merge = self.apply(self.req().await?).await?;
        self.sql.execute(
            "UPDATE sandbox_merges SET state='applying', receipt_json=NULL WHERE id=?1",
            [&merge.merge_id],
        )?;
        Ok((merge.merge_id, target))
    }
}
fn rejected<T>(r: std::result::Result<T, AppError>, code: ErrorCode) -> Result<AppError> {
    let e = r.err().ok_or("unexpected success")?;
    assert_eq!(e.code, code, "{e:?}");
    Ok(e)
}

#[tokio::test]
async fn missing_fields_rejected_no_fs_change() -> Result {
    let l = Lab::new(false).await?;
    let req = l.req().await?;
    let wire = serde_json::to_value(&req)?;
    for name in [
        "runId",
        "taskCardId",
        "expectedOutputsDigest",
        "expectedTargetHead",
        "expectedTargetState",
        "idempotencyKey",
        "confirm",
    ] {
        let mut value = wire.clone();
        value.as_object_mut().ok_or("object")?.remove(name);
        rejected(
            SandboxMergeReq::from_wire(value),
            if name == "confirm" {
                ErrorCode::ConfirmationRequired
            } else {
                ErrorCode::InvalidArgument
            },
        )?;
    }
    for key in [
        "x".repeat(15),
        "x".repeat(129),
        "bad key with spaces".into(),
        "line\nbreak-00000000".into(),
    ] {
        let mut invalid = req.clone();
        invalid.idempotency_key = key;
        rejected(l.apply(invalid).await, ErrorCode::InvalidArgument)?;
    }
    let mut bad = req;
    bad.confirm.digest = "f".repeat(64);
    rejected(l.apply(bad).await, ErrorCode::ConfirmDigestMismatch)?;
    assert_eq!(fs::read(l.target.join("edit.txt"))?, b"original");
    assert_eq!(l.count("SELECT COUNT(*) FROM sandbox_merges")?, 0);
    Ok(())
}

// Windows permits reading and staging the locked file, but not replacing it.
// The first replacement has therefore succeeded before the second one fails.
#[cfg(windows)]
#[tokio::test]
async fn second_replace_failure_restores_first_file() -> Result {
    use std::os::windows::fs::OpenOptionsExt;
    let l = Lab::seeded(false, true).await?;
    let req = l.req().await?;
    let locked = fs::OpenOptions::new()
        .read(true)
        .share_mode(1 | 2)
        .open(l.target.join("second.txt"))?;
    let error = l
        .apply(req)
        .await
        .err()
        .ok_or("locked target was replaced")?;
    let detail = error.detail.ok_or("missing apply failure detail")?;
    assert_eq!(detail["failedPath"], "second.txt");
    assert_eq!(detail["rolledBackFiles"], 1);
    drop(locked);
    assert_eq!(fs::read(l.target.join("edit.txt"))?, b"original");
    assert_eq!(fs::read(l.target.join("second.txt"))?, b"second original");
    assert_eq!(
        l.count("SELECT COUNT(*) FROM sandbox_merges WHERE state='failed'")?,
        1
    );
    assert_eq!(
        l.count("SELECT COUNT(*) FROM approval_audit WHERE outcome='rejected'")?,
        1
    );
    Ok(())
}

#[tokio::test]
async fn preview_readonly_deterministic() -> Result {
    let l = Lab::new(false).await?;
    let first = l.preview().await?;
    assert_eq!(
        serde_json::to_value(&first)?,
        serde_json::to_value(l.preview().await?)?
    );
    let sha = |bytes: &[u8]| hex::encode(Sha256::digest(bytes));
    let file = format!(
        r#"[{{"bytes":8,"changeKind":"modified","inScope":true,"relPath":"edit.txt","sha256":"{}"}}]"#,
        sha(b"reviewed")
    );
    let state = format!(
        r#"[{{"exists":true,"relPath":"edit.txt","sha256":"{}"}}]"#,
        sha(b"original")
    );
    assert_eq!(
        first.outputs_digest,
        sha(format!("kordox.merge.outputs.v1\x1f{file}").as_bytes())
    );
    assert_eq!(
        first.target_state,
        sha(format!("kordox.merge.target.v1\x1f{state}").as_bytes())
    );
    assert_eq!(l.count("SELECT COUNT(*) FROM sandbox_merges")?, 0);
    assert_eq!(l.count("SELECT COUNT(*) FROM approval_audit")?, 1);
    assert_eq!(fs::read(l.target.join("edit.txt"))?, b"original");
    Ok(())
}

#[tokio::test]
async fn digest_mismatch_stale() -> Result {
    let l = Lab::new(false).await?;
    let req = l.req().await?;
    l.sql
        .execute("UPDATE sandbox_outputs SET bytes=bytes+1", [])?;
    rejected(l.apply(req).await, ErrorCode::SandboxMergeStale)?;
    assert_eq!(fs::read(l.target.join("edit.txt"))?, b"original");
    Ok(())
}

#[tokio::test]
async fn head_changed_stale() -> Result {
    let l = Lab::new(false).await?;
    l.git(&["init", "-q"])?;
    l.git(&["commit", "--allow-empty", "-qm", "first"])?;
    let req = l.req().await?;
    assert!(matches!(req.expected_target_head.len(), 40 | 64));
    l.git(&["commit", "--allow-empty", "-qm", "second"])?;
    rejected(l.apply(req).await, ErrorCode::SandboxMergeStale)?;
    Ok(())
}

#[tokio::test]
async fn target_state_changed_stale() -> Result {
    let l = Lab::new(false).await?;
    let req = l.req().await?;
    fs::write(l.target.join("edit.txt"), b"external")?;
    rejected(l.apply(req).await, ErrorCode::SandboxMergeStale)?;
    assert_eq!(fs::read(l.target.join("edit.txt"))?, b"external");
    Ok(())
}

#[tokio::test]
async fn same_key_same_payload_replayed_no_rewrite() -> Result {
    let l = Lab::new(false).await?;
    let req = l.req().await?;
    let res = l.apply(req.clone()).await?;
    fs::write(l.target.join("edit.txt"), b"after success")?;
    let replay = l.apply(req).await?;
    assert!(replay.replayed && !res.replayed);
    assert_eq!(replay.merge_id, res.merge_id);
    assert_eq!(fs::read(l.target.join("edit.txt"))?, b"after success");
    assert_eq!(
        l.count("SELECT COUNT(*) FROM approval_audit WHERE outcome='replayed'")?,
        1
    );
    Ok(())
}

#[tokio::test]
async fn same_key_diff_payload_conflict() -> Result {
    let l = Lab::new(false).await?;
    let mut req = l.req().await?;
    l.apply(req.clone()).await?;
    req.allow_remerge = true;
    rejected(l.apply(req.clone()).await, ErrorCode::ConfirmDigestMismatch)?;
    // A used key cannot request a new challenge. The gate binds the intent, not the key.
    let used_key = std::mem::replace(&mut req.idempotency_key, new_id());
    l.reconfirm(&mut req).await?;
    req.idempotency_key = used_key;
    rejected(l.apply(req).await, ErrorCode::IdempotencyConflict)?;
    Ok(())
}

#[tokio::test]
async fn remerge_requires_allow_remerge_incl_legacy_rows() -> Result {
    let l = Lab::new(false).await?;
    let target = l.target.to_str().ok_or("target path")?;
    #[cfg(windows)]
    let alternate = target.to_ascii_uppercase();
    #[cfg(windows)]
    let legacy_target = alternate.as_str();
    #[cfg(not(windows))]
    let legacy_target = target;
    l.sql.execute("INSERT INTO sandbox_merges(id,run_id,task_card_id,attempt,target_path,created_at,merged_files_json)
        VALUES ('legacy',?1,?2,1,?3,0,'[]')",params![l.selection.run_id,l.selection.task_card_id,legacy_target])?;
    assert_eq!(
        l.preview()
            .await?
            .already_applied
            .ok_or("legacy receipt")?
            .merge_id,
        "legacy"
    );
    let mut req = l.req().await?;
    rejected(l.apply(req.clone()).await, ErrorCode::SandboxMergeDuplicate)?;
    req.allow_remerge = true;
    l.reconfirm(&mut req).await?;
    assert_eq!(l.apply(req).await?.target_path, target);
    let mut next = l.req().await?;
    rejected(
        l.apply(next.clone()).await,
        ErrorCode::SandboxMergeDuplicate,
    )?;
    next.allow_remerge = true;
    l.reconfirm(&mut next).await?;
    l.apply(next).await?;
    Ok(())
}

#[tokio::test]
async fn concurrent_two_keys_exactly_one_applies() -> Result {
    let l = Lab::new(false).await?;
    let req = l.req().await?;
    let other = SandboxMergeReq {
        idempotency_key: new_id(),
        ..req.clone()
    };
    let (a, b) = tokio::join!(l.apply(req), l.apply(other));
    assert_eq!(usize::from(a.is_ok()) + usize::from(b.is_ok()), 1);
    assert_eq!(
        a.err().or_else(|| b.err()).ok_or("missing rejection")?.code,
        ErrorCode::SandboxMergeDuplicate
    );
    assert_eq!(
        l.count("SELECT COUNT(*) FROM sandbox_merges WHERE state='applied'")?,
        1
    );
    Ok(())
}

#[tokio::test]
async fn out_of_scope_without_exact_ack_violation() -> Result {
    let l = Lab::new(true).await?;
    let req = l.req().await?;
    assert_eq!(req.confirm.reason, ConfirmReason::OutOfScopeMerge);
    rejected(l.apply(req).await, ErrorCode::SandboxViolation)?;
    assert!(!l.target.join("two").exists());
    Ok(())
}

#[tokio::test]
async fn exact_ack_applies_flags_and_audits() -> Result {
    let l = Lab::new(true).await?;
    let mut req = l.req().await?;
    req.approved_out_of_scope_paths = vec!["two".into(), "extra/one".into()];
    l.reconfirm(&mut req).await?;
    let res = l.apply(req.clone()).await?;
    assert_eq!(res.forced_out_of_scope, ["extra/one", "two"]);
    assert_eq!(fs::read(l.target.join("extra/one"))?, b"one");
    assert_eq!(l.count("SELECT COUNT(*) FROM task_cards,json_each(risk_flags_json) WHERE value='out_of_scope_forced'")?,1);
    assert_eq!(l.count("SELECT COUNT(*) FROM approval_audit WHERE action='merge.apply' AND tier='t3' AND outcome='succeeded'")?,1);
    assert!(l.apply(req.clone()).await?.replayed);

    req.confirm = arr_kernel::approval::confirm::issue(
        ConfirmReason::SandboxMerge,
        Tier::T2,
        &json!({
            "runId": req.run_id,
            "taskCardId": req.task_card_id,
            "resolvedAttempt": 1,
            "targetWorktreeId": req.target_worktree_id,
            "expectedOutputsDigest": req.expected_outputs_digest,
            "expectedTargetHead": req.expected_target_head,
            "expectedTargetState": req.expected_target_state,
            "approvedOutOfScopePaths": [],
            "allowRemerge": false,
        }),
    )?;
    rejected(l.apply(req.clone()).await, ErrorCode::ConfirmDigestMismatch)?;
    req.approved_out_of_scope_paths.clear();
    rejected(l.apply(req).await, ErrorCode::ConfirmDigestMismatch)?;
    assert_eq!(
        l.count("SELECT COUNT(*) FROM approval_audit WHERE action='merge.apply' AND tier='t3' AND outcome='replayed'")?,
        1
    );
    assert_eq!(
        l.count("SELECT COUNT(*) FROM approval_audit WHERE action='merge.apply' AND tier='t3' AND outcome='rejected'")?,
        3
    );
    assert_eq!(
        l.count("SELECT COUNT(*) FROM approval_audit WHERE action='merge.apply' AND tier='t3'
                 AND outcome='rejected' AND json_extract(detail_json,'$.code')='CONFIRM_DIGEST_MISMATCH'")?,
        2
    );
    assert_eq!(
        l.count("SELECT COUNT(*) FROM approval_audit WHERE action='merge.apply' AND tier='t2'")?,
        0
    );
    Ok(())
}

#[tokio::test]
async fn ack_subset_or_superset_rejected() -> Result {
    let l = Lab::new(true).await?;
    for paths in [
        vec!["two"],
        vec!["extra/one", "two", "other"],
        vec!["extra/one", "two", "two"],
    ] {
        let mut req = l.req().await?;
        req.approved_out_of_scope_paths = paths.into_iter().map(String::from).collect();
        l.reconfirm(&mut req).await?;
        rejected(l.apply(req).await, ErrorCode::SandboxViolation)?;
    }
    Ok(())
}

#[tokio::test]
async fn git_internal_and_symlink_never_overridable() -> Result {
    let l = Lab::new(true).await?;
    l.sql.execute(
        "UPDATE sandbox_outputs SET rel_path='.git/config' WHERE rel_path='two'",
        [],
    )?;
    let outside = l.paths.data_dir.join("outside");
    fs::create_dir(&outside)?;
    #[cfg(windows)]
    assert!(Command::new("powershell").args(["-NoProfile","-NonInteractive","-Command","$ErrorActionPreference='Stop'; New-Item -ItemType Junction -Path $env:LINK -Target $env:DEST | Out-Null"])
        .env("LINK",l.target.join("extra")).env("DEST",&outside).status()?.success());
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, l.target.join("extra"))?;
    let preview = l.preview().await?;
    assert_eq!(preview.non_overridable_paths, [".git/config", "extra/one"]);
    let mut req = l.req().await?;
    req.approved_out_of_scope_paths = preview.out_of_scope_paths;
    l.reconfirm(&mut req).await?;
    rejected(l.apply(req).await, ErrorCode::SandboxViolation)?;
    assert!(fs::read_dir(outside)?.next().is_none());
    Ok(())
}

#[tokio::test]
async fn interrupted_applying_surfaces_recovery() -> Result {
    let l = Lab::new(false).await?;
    let req = l.req().await?;
    let merge = l.apply(req.clone()).await?;
    l.sql.execute(
        "UPDATE sandbox_merges SET state='applying',merged_files_json='[]',receipt_json=NULL",
        [],
    )?;
    for key in [req.idempotency_key.clone(), new_id()] {
        let e = rejected(
            l.apply(SandboxMergeReq {
                idempotency_key: key,
                ..req.clone()
            })
            .await,
            ErrorCode::SandboxMergeStale,
        )?;
        let detail = e.detail.ok_or("recovery reason")?;
        assert_eq!(detail["reason"], "interrupted_applying");
        assert_eq!(detail["interruptedMergeId"], merge.merge_id);
    }
    Ok(())
}

#[tokio::test]
async fn completed_replay_precedes_applying_lock_on_same_worktree() -> Result {
    let mut lab = Lab::new(false).await?;
    let target = lab.choose_worktree_target()?;
    let mut req = lab.req().await?;
    req.attempt = Some(1);
    let first = lab.apply(req.clone()).await?;
    let interrupted = new_id();
    lab.sql.execute(
        "INSERT INTO sandbox_merges (id,run_id,task_card_id,attempt,target_worktree_id,
                                      target_path,merged_files_json,state,created_at)
         SELECT ?1,run_id,task_card_id,2,target_worktree_id,target_path,'[]','applying',1
         FROM sandbox_merges WHERE id=?2",
        params![interrupted, first.merge_id],
    )?;
    let file = target.join("edit.txt");
    fs::write(&file, "external edit after the first merge")?;
    let replay = lab.apply(req.clone()).await?;
    assert!(replay.replayed);
    assert_eq!(replay.merge_id, first.merge_id);
    assert_eq!(replay.merged_files, first.merged_files);
    let error = rejected(
        lab.apply(SandboxMergeReq {
            idempotency_key: new_id(),
            ..req
        })
        .await,
        ErrorCode::SandboxMergeStale,
    )?;
    let detail = error.detail.ok_or("recovery reason")?;
    assert_eq!(detail["reason"], "interrupted_applying");
    assert_eq!(detail["interruptedMergeId"], interrupted);
    assert_eq!(
        fs::read_to_string(file)?,
        "external edit after the first merge"
    );
    assert_eq!(lab.count("SELECT COUNT(*) FROM sandbox_merges")?, 2);
    assert_eq!(
        lab.count("SELECT COUNT(*) FROM approval_audit WHERE outcome='replayed'")?,
        1
    );
    Ok(())
}

#[tokio::test]
async fn interrupted_target_blocks_a_different_card_or_attempt() -> Result {
    let mut lab = Lab::new(false).await?;
    let first = lab.apply(lab.req().await?).await?;
    lab.sql.execute(
        "UPDATE sandbox_merges SET state='applying',receipt_json=NULL WHERE id=?1",
        [&first.merge_id],
    )?;
    let same_card = lab.selection.task_card_id.clone();
    let other_card = new_id();
    lab.sql.execute(
        "INSERT INTO task_cards(id,run_id,card_key,seq,title,goal,write_scope_json,acceptance_json,stage,r3_limit,created_at,updated_at)
         VALUES(?1,?2,'TC-02',2,'Second card','Merge','[\"edit.txt\"]','[]','dispatched',2,0,0)",
        params![other_card, lab.selection.run_id],
    )?;
    for (card, key, number, seq) in [(same_card, "TC-01", 2, 2), (other_card, "TC-02", 1, 3)] {
        let step = new_id();
        lab.sql.execute(
            "INSERT INTO orchestration_steps(id,run_id,task_card_id,seq,phase,kind,role,attempt,state,created_at)
             VALUES(?1,?2,?3,?4,'execution','execution','codex',?5,'done',0)",
            params![step, lab.selection.run_id, card, seq, number],
        )?;
        let work = lab.paths.span_sandbox_dir(&new_id())?.join("work");
        fs::create_dir_all(&work)?;
        let store = lab.store();
        let seed = store.seed(
            &SandboxSeed {
                base_head: None,
                project_root: lab.target.clone(),
                run_id: lab.selection.run_id.clone(),
                card_key: key.into(),
                attempt: number,
                write_scope: vec!["edit.txt".into()],
            },
            &work,
        )?;
        fs::write(work.join("edit.txt"), "new output")?;
        lab.db
            .record_outputs(&store.harvest(
                &HarvestCtx {
                    seed,
                    task_card_id: card.clone(),
                    step_id: step,
                },
                &work,
            )?)
            .await?;
        lab.selection.task_card_id = card;
        lab.selection.attempt = Some(number);
        assert_eq!(
            lab.preview().await?.interrupted_merge_id.as_deref(),
            Some(first.merge_id.as_str())
        );
        let error = rejected(
            lab.apply(lab.req().await?).await,
            ErrorCode::SandboxMergeStale,
        )?;
        let detail = error.detail.ok_or("recovery reason")?;
        assert_eq!(detail["reason"], "interrupted_applying");
        assert_eq!(detail["interruptedMergeId"], first.merge_id);
        assert_eq!(fs::read(lab.target.join("edit.txt"))?, b"reviewed");
    }
    assert_eq!(lab.count("SELECT COUNT(*) FROM sandbox_merges")?, 1);
    Ok(())
}

#[tokio::test]
async fn sandbox_merge_recover_requires_applying_and_allows_fresh_merge() -> Result {
    let lab = Lab::new(false).await?;
    let original = lab.req().await?;
    let merge_id = lab.apply(original.clone()).await?.merge_id;
    let recover = |confirm| {
        lab.store().merge_recover(
            &lab.db,
            &lab.locks,
            SandboxMergeRecoverReq {
                merge_id: merge_id.clone(),
                confirm,
            },
        )
    };
    rejected(recover(None).await, ErrorCode::SandboxMergeStale)?;
    lab.sql.execute(
        "UPDATE sandbox_merges SET state='applying',merged_files_json='[]',receipt_json=NULL WHERE id=?1",
        [&merge_id],
    )?;
    assert_eq!(
        lab.preview().await?.interrupted_merge_id.as_deref(),
        Some(merge_id.as_str())
    );
    let error = rejected(recover(None).await, ErrorCode::ConfirmationRequired)?;
    let stale = error.detail.ok_or("confirmation")?;
    let gate = |detail: Value| -> Result<arr_kernel_api::ConfirmGate> {
        Ok(serde_json::from_value(
            json!({"reason":detail["reason"], "digest":detail["digest"]}),
        )?)
    };
    fs::write(lab.target.join("edit.txt"), "original")?;
    rejected(
        recover(Some(gate(stale)?)).await,
        ErrorCode::ConfirmDigestMismatch,
    )?;
    let challenge = rejected(recover(None).await, ErrorCode::ConfirmationRequired)?;
    let confirm = gate(challenge.detail.ok_or("confirmation")?)?;
    let lease = lab.db.lock_project("p").await?;
    let left = recover(Some(confirm.clone()));
    tokio::pin!(left);
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(50), &mut left)
            .await
            .is_err()
    );
    drop(lease);
    let (left, right) = tokio::join!(left, recover(Some(confirm)));
    match (left, right) {
        (Ok(()), Err(error)) | (Err(error), Ok(())) => {
            assert_eq!(error.code, ErrorCode::SandboxMergeStale)
        }
        result => panic!("Expected one recovery CAS to win: {result:?}"),
    }
    assert_eq!(
        lab.db
            .sandbox_merge(&merge_id)
            .await?
            .ok_or("merge record")?
            .state,
        "failed"
    );
    assert!(lab.preview().await?.interrupted_merge_id.is_none());
    assert_eq!(fs::read(lab.target.join("edit.txt"))?, b"original");
    rejected(lab.apply(original).await, ErrorCode::SandboxMergeStale)?;
    lab.apply(lab.req().await?).await?;
    assert_eq!(fs::read(lab.target.join("edit.txt"))?, b"reviewed");
    assert_eq!(lab.count("SELECT COUNT(*) FROM approval_audit WHERE action='merge.recover' AND outcome='succeeded'")?, 1);
    assert_eq!(
        lab.db.verify_approval_audit_chain().await?.first_broken_seq,
        None
    );
    Ok(())
}

#[tokio::test]
async fn applying_merge_from_another_run_blocks_target_discard() -> Result {
    let mut lab = Lab::new(false).await?;
    let (merge_id, target) = lab.interrupt_worktree_merge().await?;
    let target_id = lab
        .selection
        .target_worktree_id
        .clone()
        .ok_or("target id")?;
    assert_ne!(target_id, lab.selection.run_id);
    let manager = WorktreeManager::new(&lab.paths.data_dir).with_exec(fake_exec::fixtures(None));
    let error = rejected(
        manager
            .discard(
                &lab.db,
                ProjectWorktreeDiscardReq {
                    worktree_id: target_id,
                    confirm: None,
                },
            )
            .await,
        ErrorCode::SandboxMergeStale,
    )?;
    assert_eq!(
        error.detail.ok_or("discard reason")?["reason"],
        "interrupted_applying"
    );
    assert_eq!(fs::read(target.join("edit.txt"))?, b"reviewed");
    assert_eq!(
        lab.db.sandbox_merge(&merge_id).await?.ok_or("merge")?.state,
        "applying"
    );
    assert_eq!(
        lab.count("SELECT COUNT(*) FROM project_worktrees WHERE discarded_at IS NOT NULL")?,
        0
    );
    assert_eq!(
        lab.count("SELECT COUNT(*) FROM approval_audit WHERE outcome='rejected'")?,
        1
    );
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum UnavailablePreviewCase {
    MissingTarget,
    DamagedTarget,
    MissingArchive,
    MissingTargetAndArchive,
}

async fn recover_unavailable_worktree(case: UnavailablePreviewCase) -> Result {
    let mut lab = Lab::new(false).await?;
    let (interrupted, target) = lab.interrupt_worktree_merge().await?;
    match case {
        UnavailablePreviewCase::DamagedTarget => {
            fs::write(target.join(".git"), b"not a Git checkout")?;
        }
        UnavailablePreviewCase::MissingTarget => {
            fs::rename(&target, lab.paths.data_dir.join("moved-checkout"))?;
        }
        UnavailablePreviewCase::MissingArchive => {
            let archives = lab.paths.data_dir.join("sandboxes");
            assert!(archives.is_dir(), "expected real sandbox archive directory");
            fs::remove_dir_all(&archives)?;
            assert!(!archives.exists());
        }
        UnavailablePreviewCase::MissingTargetAndArchive => {
            fs::rename(&target, lab.paths.data_dir.join("moved-checkout"))?;
            let archives = lab.paths.data_dir.join("sandboxes");
            assert!(archives.is_dir(), "expected real sandbox archive directory");
            fs::remove_dir_all(&archives)?;
            assert!(!archives.exists());
        }
    }
    let preview = lab.preview().await?;
    assert_eq!(
        preview.target_head,
        match case {
            UnavailablePreviewCase::DamagedTarget => "TARGET_UNAVAILABLE",
            UnavailablePreviewCase::MissingArchive => "ARCHIVE_UNAVAILABLE",
            UnavailablePreviewCase::MissingTarget
            | UnavailablePreviewCase::MissingTargetAndArchive => "TARGET_MISSING",
        }
    );
    assert!(preview.target_state.is_empty());
    assert_eq!(preview.non_overridable_paths, ["edit.txt"]);
    let merge_id = preview.interrupted_merge_id.ok_or("preview recovery id")?;
    assert_eq!(merge_id, interrupted);
    let recover = |confirm| {
        lab.store().merge_recover(
            &lab.db,
            &lab.locks,
            SandboxMergeRecoverReq {
                merge_id: merge_id.clone(),
                confirm,
            },
        )
    };
    let detail = rejected(recover(None).await, ErrorCode::ConfirmationRequired)?
        .detail
        .ok_or("challenge")?;
    let summary = detail["summary"].as_str().ok_or("summary")?;
    assert!(
        summary.contains("Clear the interrupted merge lock")
            && summary.contains("No files on disk will be changed")
    );
    assert_eq!(
        lab.db.sandbox_merge(&merge_id).await?.ok_or("merge")?.state,
        "applying"
    );
    let gate =
        serde_json::from_value(json!({"reason":detail["reason"],"digest":detail["digest"]}))?;
    recover(Some(gate)).await?;
    assert_eq!(
        lab.db.sandbox_merge(&merge_id).await?.ok_or("merge")?.state,
        "failed"
    );
    assert_eq!(lab.count("SELECT COUNT(*) FROM approval_audit WHERE action='merge.recover' AND outcome='succeeded'")?, 1);
    assert!(lab.preview().await.is_err());
    if case == UnavailablePreviewCase::DamagedTarget {
        assert_eq!(fs::read(target.join(".git"))?, b"not a Git checkout");
        assert_eq!(fs::read(target.join("edit.txt"))?, b"reviewed");
    } else if case == UnavailablePreviewCase::MissingArchive {
        assert_eq!(fs::read(target.join("edit.txt"))?, b"reviewed");
    } else {
        assert!(!target.exists());
        assert_eq!(
            fs::read(lab.paths.data_dir.join("moved-checkout/edit.txt"))?,
            b"reviewed"
        );
    }
    Ok(())
}

#[tokio::test]
async fn merge_recovery_unlocks_missing_worktree_without_writes() -> Result {
    recover_unavailable_worktree(UnavailablePreviewCase::MissingTarget).await
}

#[tokio::test]
async fn merge_recovery_unlocks_damaged_worktree_without_writes() -> Result {
    recover_unavailable_worktree(UnavailablePreviewCase::DamagedTarget).await
}

#[tokio::test]
async fn merge_recovery_unlocks_missing_source_archive_without_writes() -> Result {
    recover_unavailable_worktree(UnavailablePreviewCase::MissingArchive).await
}

#[tokio::test]
async fn merge_recovery_unlocks_when_target_and_source_archive_are_missing() -> Result {
    recover_unavailable_worktree(UnavailablePreviewCase::MissingTargetAndArchive).await
}

#[tokio::test]
async fn write_and_finish_failures_leave_no_applied_files_or_stuck_reservation() -> Result {
    let l = Lab::seeded(false, true).await?;
    let req = l.req().await?;
    let file = l.target.join("edit.txt");
    let original_permissions = fs::metadata(&file)?.permissions();
    let mut readonly = original_permissions.clone();
    readonly.set_readonly(true);
    fs::set_permissions(&file, readonly)?;
    let result = l.apply(req.clone()).await;
    fs::set_permissions(&file, original_permissions)?;
    let error = rejected(result, ErrorCode::MergeConflict)?;
    assert_eq!(fs::read(&file)?, b"original");
    let (state, detail): (String, String) = l.sql.query_row(
        "SELECT m.state, a.detail_json FROM sandbox_merges m JOIN approval_audit a
         ON a.request_id=m.idempotency_key AND json_extract(a.detail_json,'$.mergeId')=m.id
         WHERE m.idempotency_key=?1 AND a.action='merge.apply' AND a.outcome='rejected'",
        [&req.idempotency_key],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    assert_eq!(state, "failed");
    assert_eq!(
        serde_json::from_str::<Value>(&detail)?["error"],
        json!(error.code)
    );
    let replay_error = rejected(l.apply(req.clone()).await, ErrorCode::SandboxMergeStale)?;
    assert_eq!(
        replay_error.detail.ok_or("failure reason")?["reason"],
        "previously_failed"
    );

    // Force finalization to fail after the file replacement, then verify rollback and recovery.
    l.sql.execute_batch(
        "CREATE TRIGGER reject_merge_finish BEFORE UPDATE OF state ON sandbox_merges
         WHEN NEW.state='applied' BEGIN SELECT RAISE(ABORT,'test finish failure'); END;",
    )?;
    let req = SandboxMergeReq {
        idempotency_key: new_id(),
        ..req
    };
    let error = rejected(l.apply(req.clone()).await, ErrorCode::DbError)?;
    assert_eq!(fs::read(&file)?, b"original");
    assert_eq!(fs::read(l.target.join("second.txt"))?, b"second original");
    let merge_id: String = l.sql.query_row(
        "SELECT id FROM sandbox_merges WHERE idempotency_key=?1",
        [&req.idempotency_key],
        |r| r.get(0),
    )?;
    assert_eq!(
        error.detail.ok_or("missing recovery context")?["mergeId"],
        merge_id
    );
    let state: String = l.sql.query_row(
        "SELECT state FROM sandbox_merges WHERE idempotency_key=?1 AND receipt_json IS NULL",
        [&req.idempotency_key],
        |r| r.get(0),
    )?;
    assert_eq!(state, "failed");
    l.sql.execute_batch("DROP TRIGGER reject_merge_finish")?;
    l.apply(SandboxMergeReq {
        idempotency_key: new_id(),
        ..req
    })
    .await?;
    assert_eq!(fs::read(&file)?, b"reviewed");
    assert_eq!(fs::read(l.target.join("second.txt"))?, b"second reviewed");
    assert_eq!(
        l.db.verify_approval_audit_chain().await?.first_broken_seq,
        None
    );
    Ok(())
}

#[tokio::test]
#[allow(non_snake_case)]
async fn non_git_target_uses_NON_GIT() -> Result {
    let l = Lab::new(false).await?;
    let req = l.req().await?;
    assert_eq!(req.expected_target_head, "NON_GIT");
    l.git(&["init", "-q"])?;
    assert_ne!(l.preview().await?.target_head, "NON_GIT");
    rejected(l.apply(req).await, ErrorCode::SandboxMergeStale)?;
    Ok(())
}

#[tokio::test]
async fn audit_logs_and_approval_audit_both_written() -> Result {
    let l = Lab::new(false).await?;
    let req = l.req().await?;
    let res = l.apply(req).await?;
    let row = l.db.sandbox_merge(&res.merge_id).await?.ok_or("receipt")?;
    assert_eq!(row.state, "applied");
    assert_eq!(row.receipt, Some(serde_json::to_value(res)?));
    let entry: (String,String)=l.sql.query_row("SELECT a.payload_json,p.detail_json FROM audit_logs a JOIN approval_audit p
        ON p.seq=json_extract(a.payload_json,'$.approvalAuditSeq') WHERE p.action='merge.apply' AND p.outcome='succeeded'",[],|r|Ok((r.get(0)?,r.get(1)?)))?;
    for raw in [entry.0, entry.1] {
        assert_eq!(
            serde_json::from_str::<Value>(&raw)?["mergeId"],
            json!(row.id)
        );
    }
    assert_eq!(
        l.db.verify_approval_audit_chain().await?.first_broken_seq,
        None
    );
    Ok(())
}

#[tokio::test]
async fn explicit_merge_audits_use_redacted_paths_not_confirmation_inputs() -> Result {
    let failed_path = "fixture%40private.txt";
    let encoded_token = [
        "cache/",
        "Q8fXzM1hYt",
        "%2F",
        "Js5LUvb2cW",
        "%252F",
        "dZp6T0nGk7ER",
        ".txt",
    ]
    .concat();
    let forced = [
        encoded_token.as_str(),
        "credentials/fixture.json",
        "extras/api%5fkey%3dfixture-value.txt",
    ];
    let l = Lab::with_fixture_paths(false, Some(failed_path), &forced).await?;
    let preview = l.preview().await?;
    assert_eq!(preview.out_of_scope_paths, forced);
    let mut req = l.req().await?;
    assert_eq!(req.confirm.reason, ConfirmReason::OutOfScopeMerge);
    req.approved_out_of_scope_paths = vec![forced[0].into(), "extras/other.txt".into()];
    l.reconfirm(&mut req).await?;
    rejected(l.apply(req).await, ErrorCode::SandboxViolation)?;

    let mut req = l.req().await?;
    req.approved_out_of_scope_paths = preview.out_of_scope_paths;
    l.reconfirm(&mut req).await?;
    let target = l.target.join(failed_path);
    let permissions = fs::metadata(&target)?.permissions();
    let mut readonly = permissions.clone();
    readonly.set_readonly(true);
    fs::set_permissions(&target, readonly)?;
    let result = l.apply(req.clone()).await;
    fs::set_permissions(&target, permissions)?;
    rejected(result, ErrorCode::MergeConflict)?;
    assert_eq!(fs::read(&target)?, b"second original");

    let rejected_key = std::mem::replace(&mut req.idempotency_key, new_id());
    let applied_key = req.idempotency_key.clone();
    let res = l.apply(req).await?;
    assert_eq!(res.forced_out_of_scope, forced);
    for path in forced {
        assert_eq!(fs::read(l.target.join(path))?, b"outside scope");
    }

    let mut audits = l
        .sql
        .prepare("SELECT detail_json FROM approval_audit WHERE action='merge.apply'")?;
    let mut reconfirmed = false;
    for row in audits.query_map([], |row| row.get::<_, String>(0))? {
        let raw = row?;
        assert!(!raw.contains(failed_path) && forced.iter().all(|path| !raw.contains(path)));
        reconfirmed |=
            serde_json::from_str::<Value>(&raw)?["code"] == json!(ErrorCode::ConfirmationRequired);
    }
    assert!(reconfirmed);
    for (key, outcome) in [(rejected_key, "rejected"), (applied_key, "succeeded")] {
        let (audit, log): (String, String) = l.sql.query_row(
            "SELECT p.detail_json, a.payload_json FROM approval_audit p JOIN audit_logs a
             ON p.seq=json_extract(a.payload_json,'$.approvalAuditSeq')
             WHERE p.request_id=?1 AND p.action='merge.apply' AND p.tier='t3' AND p.outcome=?2",
            params![key, outcome],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        for raw in [audit, log] {
            assert!(!raw.contains(failed_path) && forced.iter().all(|path| !raw.contains(path)));
            let detail: Value = serde_json::from_str(&raw)?;
            assert_eq!(
                detail["forcedOutOfScope"],
                json!(["<redacted path>", "<redacted path>", "<redacted path>"])
            );
            if outcome == "rejected" {
                assert_eq!(detail["failureDetail"]["failedPath"], "<redacted path>");
            }
        }
    }
    assert_eq!(
        l.db.verify_approval_audit_chain().await?.first_broken_seq,
        None
    );
    Ok(())
}
