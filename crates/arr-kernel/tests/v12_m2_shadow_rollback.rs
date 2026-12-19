#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

#[allow(dead_code)]
#[path = "fixtures/v12_m2/engine.rs"]
mod engine;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
use engine::{Barrier, Rig};

use arr_ccp::{
    digest::{request_message, webauthn_challenge, ChallengeInput},
    wire::WebAuthnAssertion,
};
use arr_kernel::companion::session::{RpConfig, SessionId};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine as _};
use ring::{
    rand::SystemRandom,
    signature::{self, EcdsaKeyPair, KeyPair},
};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use support::{Lab, Result, PHONE};

const RP: &str = "pwa-preview.example.com";
const ORIGIN: &str = "https://pwa-preview.example.com";

fn key(algorithm: &'static signature::EcdsaSigningAlgorithm) -> Result<EcdsaKeyPair> {
    let rng = SystemRandom::new();
    let bytes = EcdsaKeyPair::generate_pkcs8(algorithm, &rng).map_err(|_| "generate")?;
    Ok(EcdsaKeyPair::from_pkcs8(algorithm, bytes.as_ref(), &rng).map_err(|_| "signer")?)
}

fn spki(key: &EcdsaKeyPair) -> Result<Vec<u8>> {
    let mut der = hex::decode("3059301306072a8648ce3d020106082a8648ce3d030107034200")?;
    der.extend_from_slice(key.public_key().as_ref());
    Ok(der)
}

fn assertion(
    key: &EcdsaKeyPair,
    challenge: [u8; 32],
    nonce: &str,
    n: u32,
) -> Result<WebAuthnAssertion> {
    let client = json!({"type":"webauthn.get","origin":ORIGIN,"challenge":B64.encode(challenge)})
        .to_string();
    let mut data = Sha256::digest(RP.as_bytes()).to_vec();
    data.push(5);
    data.extend(n.to_be_bytes());
    let mut msg = data.clone();
    msg.extend(Sha256::digest(client.as_bytes()));
    let sig = key
        .sign(&SystemRandom::new(), &msg)
        .map_err(|_| "assertion")?;
    Ok(WebAuthnAssertion {
        cred_id: B64.encode(b"demo-credential"),
        nonce: nonce.into(),
        authenticator_data: B64.encode(data),
        client_data_json: B64.encode(client),
        signature: B64.encode(sig.as_ref()),
    })
}

fn signed_at(
    key: &EcdsaKeyPair,
    id: SessionId,
    method: &str,
    mut params: Value,
    rid: &str,
    ts: i64,
) -> Result<Value> {
    let mut session = [0; 16];
    hex::decode_to_slice(id.hex(), &mut session)?;
    let message =
        request_message(method, &params, rid, &session, PHONE, ts).map_err(|_| "request")?;
    let sig = key
        .sign(&SystemRandom::new(), &message)
        .map_err(|_| "signature")?;
    params["auth"] = json!({"requestId":rid,"ts":ts,"sig":B64.encode(sig.as_ref())});
    Ok(params)
}

async fn setup() -> Result<(Lab, SessionId, EcdsaKeyPair, EcdsaKeyPair)> {
    let mut lab = Lab::new()?;
    lab.seed()?;
    let device = key(&signature::ECDSA_P256_SHA256_FIXED_SIGNING)?;
    let credential = key(&signature::ECDSA_P256_SHA256_ASN1_SIGNING)?;
    lab.sql.execute(
        "UPDATE companion_devices SET allow_task_dispatch=1,sign_pub_spki=?1,
        webauthn_pub_spki=?2,webauthn_alg=-7,webauthn_cred=?3,webauthn_registered_at=1,
        webauthn_sign_count=5 WHERE id=?4",
        params![
            B64.encode(spki(&device)?),
            B64.encode(spki(&credential)?),
            B64.encode(b"demo-credential"),
            PHONE
        ],
    )?;
    let id = lab.open().await?;
    lab.router.configure_relying_party(
        RpConfig {
            rp_id: RP.into(),
            allowed_origins: vec![ORIGIN.into()],
        },
        |_, _| {},
    );
    Ok((lab, id, device, credential))
}

use std::sync::{Arc, Mutex};

struct Phone {
    id: SessionId,
    device: EcdsaKeyPair,
    credential: EcdsaKeyPair,
    code: Arc<Mutex<String>>,
}

fn counter(lab: &Lab) -> Result<u32> {
    Ok(lab.sql.query_row(
        "SELECT webauthn_sign_count FROM companion_devices WHERE id=?1",
        [PHONE],
        |r| r.get(0),
    )?)
}

impl Phone {
    async fn connected(barrier: Barrier) -> Result<(Lab, Rig, Self)> {
        let (mut lab, id, device, credential) = setup().await?;
        let rig = Rig::new(&lab, barrier)?;
        let code = Arc::new(Mutex::new(String::new()));
        let screen = code.clone();
        lab.router.configure_methods(
            rig.services(&lab),
            RpConfig {
                rp_id: RP.into(),
                allowed_origins: vec![ORIGIN.into()],
            },
            move |_, value| {
                *screen.lock().unwrap_or_else(|e| e.into_inner()) = value.into();
            },
        );
        Ok((
            lab,
            rig,
            Self {
                id,
                device,
                credential,
                code,
            },
        ))
    }

    async fn approve(
        &self,
        lab: &mut Lab,
        method: &str,
        mut raw: Value,
        rid: &str,
    ) -> Result<(Value, Value)> {
        let before = counter(lab)?;
        let first = lab
            .call(
                self.id,
                method,
                signed_at(
                    &self.device,
                    self.id,
                    method,
                    raw.clone(),
                    rid,
                    (lab.clock)(),
                )?,
            )
            .await?;
        assert_eq!(
            first["error"]["data"]["code"], "CONFIRMATION_REQUIRED",
            "{first}"
        );
        assert_eq!(counter(lab)?, before);
        let detail = &first["error"]["data"]["detail"];
        let nonce = detail["webauthn"]["nonce"].as_str().ok_or("nonce")?;
        let t3 = detail["confirmCode"]["length"] == 4;
        let challenge = webauthn_challenge(&ChallengeInput {
            method,
            action: if method == "orch.start" {
                "run.dispatch"
            } else {
                method
            },
            tier: if t3 { "t3" } else { "t2" },
            nonce,
            device_id: PHONE,
            session_id: &self.id.hex(),
            request_id: rid,
            confirm_digest: detail["confirm"]["digest"].as_str().ok_or("confirm")?,
            params_digest: detail["params"]["digest"].as_str().ok_or("params")?,
        })
        .map_err(|_| "challenge")?;
        raw["confirm"] =
            json!({"reason":detail["confirm"]["reason"],"digest":detail["confirm"]["digest"]});
        let mut second = signed_at(&self.device, self.id, method, raw, rid, (lab.clock)())?;
        second["auth"]["webauthn"] =
            json!(assertion(&self.credential, challenge, nonce, before + 1)?);
        if t3 {
            second["auth"]["confirmCode"] = json!(self.code.lock().map_err(|_| "screen")?.as_str());
        }
        Ok((
            second,
            json!({
                "confirmDigest":detail["confirm"]["digest"], "paramsDigest":detail["params"]["digest"],
                "challenge":B64.encode(challenge), "signCount":before+1,
                "credIdSha256":hex::encode(Sha256::digest(b"demo-credential")), "path":"lan",
                "nonceId":hex::encode(Sha256::digest(nonce.as_bytes()))
            }),
        ))
    }

    fn audit(&self, lab: &Lab, rid: &str, expected: &Value) -> Result<Value> {
        let raw: String = lab.sql.query_row(
            "SELECT detail_json FROM approval_audit
            WHERE actor_device_id=?1 AND request_id=?2 AND outcome='succeeded' AND webauthn_used=1
            ORDER BY seq DESC LIMIT 1",
            params![PHONE, rid],
            |r| r.get(0),
        )?;
        let actual: Value = serde_json::from_str(&raw)?;
        for (k, v) in expected.as_object().ok_or("metadata")? {
            assert_eq!(&actual[k], v, "{k}: {actual}");
        }
        assert_eq!(expected["signCount"], counter(lab)?);
        Ok(actual)
    }
}

use arr_kernel::{
    error::{AppError, ErrorCode},
    ids::new_id,
    ipc::dto::*,
    projects::write_lock::ProjectWriteLock,
    sandbox::{
        shadow, worktree::WorktreeManager, FilesystemSandboxStore, HarvestCtx, SandboxSeed,
        SandboxStore,
    },
};
use arr_kernel_api::{
    companion::PathTag, ActorContext, CompanionFactors, ConfirmCodePair, ConfirmGate,
    SessionEvidence, TestOnly, VerifiedCompanion, WebAuthnEvidence,
};
use std::{
    fs,
    path::{Path, PathBuf},
};

const PREFIX: &str = "refs/kordox/shadows";
const WEEK: i64 = 7 * 24 * 60 * 60 * 1000;

fn git(root: &Path, args: &[&str]) -> Result<Vec<u8>> {
    let mut cmd = std::process::Command::new("git");
    cmd.current_dir(root);
    for (k, _) in
        std::env::vars_os().filter(|(k, _)| k.to_string_lossy().to_uppercase().starts_with("GIT_"))
    {
        cmd.env_remove(k);
    }
    let out = cmd
        .env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        )
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .args([
            "-c",
            "core.hooksPath=disabled-hooks",
            "-c",
            "user.name=Demo",
            "-c",
            "user.email=demo@example.com",
            "-c",
            "commit.gpgSign=false",
        ])
        .args(args)
        .output()?;
    if !out.status.success() {
        return Err(format!("git {args:?}: {}", String::from_utf8_lossy(&out.stderr)).into());
    }
    Ok(out.stdout)
}

fn oid(root: &Path, r: &str) -> Result<String> {
    Ok(
        String::from_utf8(git(root, &["rev-parse", "--verify", r])?)?
            .trim()
            .to_owned(),
    )
}

fn companion(n: u32) -> ActorContext {
    ActorContext::companion_for_test(VerifiedCompanion {
        device_id: PHONE.into(),
        request_id: new_id(),
        sig: "signed".into(),
        session: SessionEvidence {
            session_id: [1; 16],
            path: PathTag::Lan,
        },
        webauthn: Some(WebAuthnEvidence {
            challenge: [2; 32],
            cred_id_sha256: [3; 32],
            sign_count: n,
        }),
    })
    .with_test_factors(CompanionFactors {
        webauthn_challenge: [2; 32],
        confirm_code: Some(ConfirmCodePair {
            expected: *b"1234",
            provided: *b"1234",
        }),
    })
}

fn store(l: &Lab) -> FilesystemSandboxStore {
    FilesystemSandboxStore::new(&l.paths).with_exec(fake_exec::fixtures(None))
}

fn manager(l: &Lab) -> WorktreeManager {
    WorktreeManager::new(&l.paths.data_dir).with_exec(fake_exec::fixtures(None))
}

fn count(l: &Lab, sql: &str) -> Result<i64> {
    Ok(l.sql.query_row(sql, [], |r| r.get(0))?)
}

fn gate(err: AppError) -> Result<ConfirmGate> {
    assert_eq!(err.code, ErrorCode::ConfirmationRequired, "{err:?}");
    let d = err.detail.ok_or("confirmation")?;
    Ok(serde_json::from_value(
        json!({"reason":d["reason"],"digest":d["digest"]}),
    )?)
}

fn selection(l: &Lab) -> SandboxMergePreviewReq {
    SandboxMergePreviewReq {
        run_id: l.runs[0].clone(),
        task_card_id: l.cards[0].clone(),
        attempt: None,
        target_worktree_id: None,
    }
}

async fn request(l: &Lab) -> Result<SandboxMergeReq> {
    let preview = store(l).merge_preview(&l.db, selection(l)).await?;
    let mut req = SandboxMergeReq {
        run_id: l.runs[0].clone(),
        task_card_id: l.cards[0].clone(),
        attempt: None,
        target_worktree_id: None,
        expected_target_head: preview.target_head,
        expected_target_state: preview.target_state,
        expected_outputs_digest: preview.outputs_digest,
        idempotency_key: new_id(),
        confirm: preview.confirm,
        approved_out_of_scope_paths: preview.out_of_scope_paths,
        allow_remerge: false,
    };
    if !req.approved_out_of_scope_paths.is_empty() {
        let err = store(l)
            .merge_outputs(&l.db, &ProjectWriteLock::default(), req.clone())
            .await
            .expect_err("needs exact confirmation");
        req.confirm = gate(err)?;
    }
    Ok(req)
}

fn rollback_req(l: &Lab, id: String) -> Result<MergeRollbackReq> {
    Ok(MergeRollbackReq {
        expected_post_merge_state: l.sql.query_row(
            "SELECT post_merge_state FROM sandbox_merges WHERE id=?1",
            [&id],
            |r| r.get(0),
        )?,
        merge_id: id,
        idempotency_key: new_id(),
        confirm: None,
    })
}

async fn rollback(l: &Lab, req: &MergeRollbackReq) -> std::result::Result<(), AppError> {
    store(l)
        .merge_rollback(&l.db, &ProjectWriteLock::default(), req.clone())
        .await
}

async fn apply(l: &Lab) -> Result<MergeRollbackReq> {
    let req = request(l).await?;
    let result = store(l)
        .merge_outputs(&l.db, &ProjectWriteLock::default(), req)
        .await?;
    let mut req = rollback_req(l, result.merge_id)?;
    req.confirm = Some(gate(
        rollback(l, &req).await.expect_err("confirmation required"),
    )?);
    Ok(req)
}

async fn merged() -> Result<(Lab, MergeRollbackReq)> {
    let l = Lab::new()?;
    l.harvest().await?;
    let req = apply(&l).await?;
    Ok((l, req))
}

fn checkout(l: &Lab) -> Result<PathBuf> {
    let run = &l.runs[0];
    git(&l.root, &["init"])?;
    git(&l.root, &["commit", "--allow-empty", "-m", "base"])?;
    let base = oid(&l.root, "HEAD")?;
    let branch = format!("arrangement/wt-{}", run[19..].replace('-', ""));
    let checkout = l.paths.data_dir.join("worktrees").join(run);
    git(
        &l.root,
        &[
            "worktree",
            "add",
            "-b",
            &branch,
            checkout.to_str().ok_or("checkout")?,
            &base,
        ],
    )?;
    l.sql.execute(
        "INSERT INTO project_worktrees(run_id,branch,base_sha,created_at) VALUES(?1,?2,?3,1)",
        params![run, branch, base],
    )?;
    Ok(checkout)
}

async fn discard_req(l: &Lab, snapshot: bool) -> Result<ProjectWorktreeDiscardReq> {
    let mut req = ProjectWorktreeDiscardReq {
        worktree_id: l.runs[0].clone(),
        confirm: None,
    };
    let err = manager(l)
        .discard_with_snapshot_as(&l.db, ActorContext::desktop(), req.clone(), snapshot)
        .await
        .expect_err("confirmation required");
    req.confirm = Some(gate(err)?);
    Ok(req)
}

#[tokio::test]
async fn git_raw_crlf_ident_filters_modes_and_tombstones() -> Result {
    let l = Lab::new()?;
    let root = &l.root;
    git(root, &["init"])?;
    for name in ["edit.txt", "new", "delete"] {
        fs::write(root.join(name), b"base")?;
    }
    git(root, &["add", "."])?;
    git(root, &["update-index", "--chmod=+x", "edit.txt"])?;
    git(root, &["commit", "-m", "base"])?;
    fs::remove_file(root.join("new"))?;
    let edit = b"$Id$\r\noriginal\r\n";
    fs::write(root.join("edit.txt"), edit)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(root.join("edit.txt"), fs::Permissions::from_mode(0o755))?;
    }
    fs::write(root.join("delete"), b"LF\n")?;
    fs::write(root.join("untracked"), b"raw\0\xff")?;
    let work = l.paths.span_sandbox_dir(&new_id())?.join("work");
    fs::create_dir_all(&work)?;
    let seed = store(&l).seed(
        &SandboxSeed {
            base_head: None,
            project_root: root.clone(),
            run_id: l.runs[0].clone(),
            card_key: "TC-01".into(),
            attempt: 1,
            write_scope: ["edit.txt", "delete", "untracked"]
                .into_iter()
                .map(str::to_owned)
                .collect(),
        },
        &work,
    )?;
    fs::write(work.join("edit.txt"), b"applied")?;
    fs::write(work.join("new"), b"created")?;
    fs::write(work.join("untracked"), b"after")?;
    fs::remove_file(work.join("delete"))?;
    l.db.record_outputs(&store(&l).harvest(
        &HarvestCtx {
            seed,
            task_card_id: l.cards[0].clone(),
            step_id: l.steps[0].clone(),
        },
        &work,
    )?)
    .await?;
    fs::write(
        root.join(".gitattributes"),
        b"* text=auto eol=crlf\nedit.txt filter=demo ident\n",
    )?;
    for (k, v) in [
        ("core.autocrlf", "true"),
        ("filter.demo.clean", "demo-missing-clean"),
        ("filter.demo.smudge", "demo-missing-smudge"),
        ("filter.demo.required", "true"),
    ] {
        git(root, &["config", k, v])?;
    }
    assert!(git(root, &["add", "edit.txt"]).is_err());
    let index = root.join(".git/index");
    let before = (fs::read(&index)?, fs::metadata(&index)?.modified()?);
    let state = store(&l)
        .merge_preview(&l.db, selection(&l))
        .await?
        .target_state;
    let req = apply(&l).await?;
    let pre = format!("{PREFIX}/pre-merge/{}", req.merge_id);
    for (path, bytes) in [
        ("edit.txt", edit.as_slice()),
        ("delete", b"LF\n"),
        ("untracked", b"raw\0\xff"),
    ] {
        assert_eq!(
            git(root, &["cat-file", "blob", &format!("{pre}:{path}")])?,
            bytes
        );
    }
    assert!(git(root, &["ls-tree", &pre, "edit.txt"])?.starts_with(b"100755"));
    assert!(git(root, &["ls-tree", &pre, "untracked"])?.starts_with(b"100644"));
    assert!(git(root, &["ls-tree", &pre, "new"])?.is_empty());
    rollback(&l, &req).await?;
    assert_eq!(fs::read(root.join("edit.txt"))?, edit);
    assert_eq!(fs::read(root.join("delete"))?, b"LF\n");
    assert_eq!(fs::read(root.join("untracked"))?, b"raw\0\xff");
    assert!(!root.join("new").exists());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_ne!(
            fs::metadata(root.join("edit.txt"))?.permissions().mode() & 0o100,
            0
        );
    }
    assert_eq!(
        store(&l)
            .merge_preview(&l.db, selection(&l))
            .await?
            .target_state,
        state
    );
    assert_eq!(
        before,
        (fs::read(&index)?, fs::metadata(&index)?.modified()?)
    );
    assert_eq!(fs::read_dir(l.paths.data_dir.join("tmp"))?.count(), 0);
    Ok(())
}

#[tokio::test]
async fn merge_replay_and_preview_reflect_a_later_rollback() -> Result {
    let l = Lab::new()?;
    l.harvest().await?;
    let req = request(&l).await?;
    let locks = ProjectWriteLock::default();
    let applied = store(&l).merge_outputs(&l.db, &locks, req.clone()).await?;
    let mut undo = rollback_req(&l, applied.merge_id.clone())?;
    let reference: String = l.sql.query_row(
        "SELECT shadow_ref FROM sandbox_merges WHERE id=?1",
        [&applied.merge_id],
        |row| row.get(0),
    )?;
    assert_eq!(
        applied.post_merge_state.as_ref(),
        Some(&undo.expected_post_merge_state)
    );
    assert_eq!(applied.shadow_ref.as_ref(), Some(&reference));
    assert!(serde_json::to_value(&applied)?
        .get("rolledBackAt")
        .is_none());

    undo.confirm = Some(gate(
        rollback(&l, &undo)
            .await
            .expect_err("confirmation required"),
    )?);
    rollback(&l, &undo).await?;
    let at = count(&l, "SELECT rolled_back_at FROM sandbox_merges")?;
    let replay = store(&l).merge_outputs(&l.db, &locks, req).await?;
    assert!(replay.replayed);
    assert_eq!(replay.post_merge_state, applied.post_merge_state);
    assert_eq!(replay.shadow_ref, applied.shadow_ref);
    assert_eq!(replay.rolled_back_at, Some(at));
    let latest = store(&l)
        .merge_preview(&l.db, selection(&l))
        .await?
        .already_applied
        .ok_or("missing applied receipt")?;
    assert_eq!(latest.merge_id, applied.merge_id);
    assert_eq!(latest.post_merge_state, applied.post_merge_state);
    assert_eq!(latest.shadow_ref, applied.shadow_ref);
    assert_eq!(latest.rolled_back_at, Some(at));
    Ok(())
}

#[tokio::test]
async fn rollback_reopens_receipt_and_serializes_eight_replays() -> Result {
    let (l, req) = merged().await?;
    let db = arr_kernel::storage::Storage::init(&l.paths)?;
    let locks = ProjectWriteLock::default();
    let mut jobs = tokio::task::JoinSet::new();
    for _ in 0..8 {
        let (store, req, db, locks) = (store(&l), req.clone(), db.clone(), locks.clone());
        jobs.spawn(async move { store.merge_rollback(&db, &locks, req).await });
    }
    while let Some(job) = jobs.join_next().await {
        job??;
    }
    assert_eq!(count(&l,"SELECT count(*) FROM sandbox_merges WHERE state='applied' AND rolled_back_at IS NOT NULL AND rollback_request_id IS NOT NULL AND rollback_audit_seq IS NOT NULL")?,1);
    assert_eq!(
        count(
            &l,
            "SELECT count(*) FROM companion_outbox WHERE kind='merge.rolled_back'"
        )?,
        1
    );
    assert_eq!(count(&l,"SELECT count(*) FROM approval_audit WHERE action='merge.rollback' AND outcome='succeeded'")?,1);
    assert_eq!(count(&l,"SELECT count(*) FROM approval_audit WHERE action='merge.rollback' AND outcome='replayed'")?,7);
    assert_eq!(fs::read(l.root.join("edit.txt"))?, b"before");
    assert!(!l.root.join("outside.txt").exists());
    assert_eq!(
        rollback(
            &l,
            &MergeRollbackReq {
                idempotency_key: new_id(),
                ..req
            }
        )
        .await
        .expect_err("different key")
        .code,
        ErrorCode::NotFound
    );
    assert_eq!(
        db.verify_approval_audit_chain().await?.first_broken_seq,
        None
    );
    Ok(())
}

#[tokio::test]
async fn rollback_window_boundaries_and_desktop_only_recovery() -> Result {
    let (l, req) = merged().await?;
    l.seed()?;
    let created = count(&l, "SELECT created_at FROM sandbox_merges")?;
    let locks = ProjectWriteLock::default();
    let test = |delta| {
        store(&l).rollback_for_test(
            TestOnly::new(),
            &l.db,
            &locks,
            companion(1),
            req.clone(),
            created + delta,
        )
    };
    let err = test(900_001).await.expect_err("closed");
    assert_eq!(err.code, ErrorCode::GuardForbidden);
    assert_eq!(err.detail, Some(json!({"reason":"RollbackWindowClosed"})));
    test(900_000).await?;
    let (l, req) = merged().await?;
    l.seed()?;
    l.sql
        .execute("UPDATE sandbox_merges SET state='applying'", [])?;
    let mut recover = SandboxMergeRecoverReq {
        merge_id: req.merge_id.clone(),
        confirm: None,
    };
    for state in ["applying", "failed"] {
        assert_eq!(
            rollback(&l, &req).await.expect_err("not applied").code,
            ErrorCode::NotFound
        );
        assert_eq!(
            store(&l)
                .merge_rollback_as(&l.db, &locks, companion(1), req.clone())
                .await
                .expect_err("not applied")
                .code,
            ErrorCode::NotFound
        );
        assert_eq!(fs::read(l.root.join("edit.txt"))?, b"after");
        assert!(!l.paths.data_dir.join("shadows/pre-rollback").exists());
        if state == "applying" {
            let err = store(&l)
                .merge_recover_as(&l.db, &locks, companion(1), recover.clone())
                .await
                .expect_err("desktop only");
            assert_eq!(err.detail, Some(json!({"reason":"DesktopOnly"})));
            let err = store(&l)
                .merge_recover(&l.db, &locks, recover.clone())
                .await
                .expect_err("confirm");
            recover.confirm = Some(gate(err)?);
            store(&l)
                .merge_recover(&l.db, &locks, recover.clone())
                .await?;
            assert_eq!(
                count(
                    &l,
                    "SELECT count(*) FROM sandbox_merges WHERE state='failed'"
                )?,
                1
            );
        }
    }
    Ok(())
}

#[tokio::test]
async fn manifest_enforced_before_any_write_and_t3_binds_exact_drift() -> Result {
    let (l, mut req) = merged().await?;
    let receipt: String = l
        .sql
        .query_row("SELECT receipt_json FROM sandbox_merges", [], |r| r.get(0))?;
    for change in [
        "remove",
        "duplicate",
        "missing",
        "extra",
        "digest",
        "written",
        "escape",
        "absolute",
    ] {
        let mut v: Value = serde_json::from_str(&receipt)?;
        let manifest = &mut v["post_merge_manifest"];
        let entries = manifest["entries"].as_array_mut().ok_or("entries")?;
        match change {
            "remove" => *manifest = Value::Null,
            "duplicate" => entries[1] = entries[0].clone(),
            "missing" => {
                entries.pop();
            }
            "extra" => entries.push(entries[0].clone()),
            "digest" => entries[0]["sha256"] = json!("0".repeat(64)),
            "written" => manifest["written"] = json!([]),
            "escape" => entries[0]["relPath"] = json!("../escape"),
            _ => entries[0]["relPath"] = json!("/absolute"),
        }
        l.sql
            .execute("UPDATE sandbox_merges SET receipt_json=?1", [v.to_string()])?;
        assert_eq!(
            rollback(&l, &req).await.expect_err("corrupt manifest").code,
            ErrorCode::ShadowMissing
        );
        assert_eq!(fs::read(l.root.join("edit.txt"))?, b"after");
    }
    l.sql
        .execute("UPDATE sandbox_merges SET receipt_json=?1", [receipt])?;
    let mut wrong = req.clone();
    wrong.expected_post_merge_state = "0".repeat(64);
    assert_eq!(
        rollback(&l, &wrong)
            .await
            .expect_err("incorrect digest")
            .code,
        ErrorCode::RollbackTargetDrifted
    );
    let edit = l.root.join("edit.txt");
    fs::write(&edit, b"user")?;
    let drift = rollback(&l, &req).await.expect_err("drift");
    assert_eq!(drift.code, ErrorCode::RollbackTargetDrifted);
    let d = drift.detail.ok_or("drift detail")?;
    assert_eq!(d["driftedPaths"], json!(["edit.txt"]));
    req.confirm = Some(serde_json::from_value(d["confirm"].clone())?);
    fs::write(&edit, b"user again")?;
    assert_eq!(
        rollback(&l, &req).await.expect_err("new drift").code,
        ErrorCode::RollbackTargetDrifted
    );
    assert_eq!(fs::read(&edit)?, b"user again");
    assert_eq!(count(&l,"SELECT count(*) FROM sandbox_merges WHERE rolled_back_at IS NOT NULL OR rollback_request_id IS NOT NULL OR rollback_audit_seq IS NOT NULL")?,0);
    fs::write(&edit, b"user")?;
    l.seed()?;
    assert_eq!(
        store(&l)
            .merge_rollback_as(
                &l.db,
                &ProjectWriteLock::default(),
                companion(1),
                req.clone()
            )
            .await
            .expect_err("no force")
            .code,
        ErrorCode::RollbackTargetDrifted
    );
    rollback(&l, &req).await?;
    assert_eq!(fs::read(edit)?, b"before");
    Ok(())
}

#[tokio::test]
async fn file_manifest_and_files_are_authenticated() -> Result {
    let (l, req) = merged().await?;
    let dir = l
        .paths
        .data_dir
        .join("shadows/pre-merge")
        .join(&req.merge_id);
    for path in ["manifest.json", "files/edit.txt"] {
        let f = dir.join(path);
        let mut bytes = fs::read(&f)?;
        bytes[0] ^= 1;
        fs::write(&f, &bytes)?;
        assert_eq!(
            rollback(&l, &req).await.expect_err("corrupt snapshot").code,
            ErrorCode::ShadowMissing
        );
        bytes[0] ^= 1;
        fs::write(&f, bytes)?;
    }
    #[cfg(unix)]
    {
        fs::remove_file(dir.join("files/edit.txt"))?;
        std::os::unix::fs::symlink(l.root.join("edit.txt"), dir.join("files/edit.txt"))?;
        assert_eq!(
            rollback(&l, &req).await.expect_err("symlink").code,
            ErrorCode::ShadowMissing
        );
    }
    assert_eq!(fs::read(l.root.join("edit.txt"))?, b"after");
    Ok(())
}

async fn check_rollback_commit(l: &Lab, req: &MergeRollbackReq, replaced: Option<&str>) -> Result {
    assert_eq!(fs::read(l.root.join("edit.txt"))?, b"before");
    assert!(!l.root.join("outside.txt").exists());
    let detail: String = l.sql.query_row(
        "SELECT a.detail_json FROM sandbox_merges m JOIN approval_audit a ON a.seq=m.rollback_audit_seq
         JOIN audit_logs log ON log.action=a.action AND log.subject_id=m.id
         AND json_extract(log.payload_json,'$.approvalAuditSeq')=a.seq
         AND json_extract(log.payload_json,'$.replacedOrphanSha') IS json_extract(a.detail_json,'$.replacedOrphanSha')
         WHERE m.id=?1 AND m.rolled_back_at IS NOT NULL AND m.rollback_request_id=?2
         AND a.action='merge.rollback' AND a.target_id=m.id AND a.outcome='succeeded'",
        params![req.merge_id, req.idempotency_key],
        |r| r.get(0),
    )?;
    let detail: Value = serde_json::from_str(&detail)?;
    assert_eq!(detail["mergeId"], req.merge_id);
    assert_eq!(
        detail.get("replacedOrphanSha").cloned(),
        replaced.map(Value::from)
    );
    assert_eq!(count(l,"SELECT count(*) FROM approval_audit WHERE action='merge.rollback' AND outcome='succeeded'")?,1);
    assert_eq!(
        count(
            l,
            "SELECT count(*) FROM companion_outbox WHERE kind='merge.rolled_back'"
        )?,
        1
    );
    assert_eq!(
        l.db.verify_approval_audit_chain().await?.first_broken_seq,
        None
    );
    Ok(())
}

async fn fail_rollback_outbox(
    l: &Lab,
    req: &MergeRollbackReq,
    svc: FilesystemSandboxStore,
) -> Result {
    l.sql.execute_batch("CREATE TRIGGER reject_rollback BEFORE INSERT ON companion_outbox WHEN NEW.kind='merge.rolled_back'
        BEGIN SELECT RAISE(ABORT,'injected'); END;")?;
    assert_eq!(
        svc.merge_rollback(&l.db, &ProjectWriteLock::default(), req.clone())
            .await
            .expect_err("outbox fault")
            .code,
        ErrorCode::DbError
    );
    assert_eq!(fs::read(l.root.join("edit.txt"))?, b"after");
    assert_eq!(fs::read(l.root.join("outside.txt"))?, b"outside");
    assert_eq!(
        count(
            l,
            "SELECT count(*) FROM sandbox_merges WHERE rolled_back_at IS NOT NULL"
        )?,
        0
    );
    assert_eq!(count(l,"SELECT count(*) FROM approval_audit WHERE action='merge.rollback' AND outcome='succeeded'")?,0);
    assert_eq!(
        count(
            l,
            "SELECT count(*) FROM companion_outbox WHERE kind='merge.rolled_back'"
        )?,
        0
    );
    l.sql.execute_batch("DROP TRIGGER reject_rollback")?;
    Ok(())
}

#[tokio::test]
async fn db_failure_after_restoration_compensates_changes_and_outbox() -> Result {
    let (l, req) = merged().await?;
    let dir = l
        .paths
        .data_dir
        .join("shadows/pre-rollback")
        .join(&req.merge_id);
    fail_rollback_outbox(&l, &req, store(&l)).await?;
    assert!(!dir.try_exists()?);
    rollback(&l, &req).await?;
    assert_eq!(fs::read(dir.join("files/edit.txt"))?, b"after");
    check_rollback_commit(&l, &req, None).await
}

async fn git_merged() -> Result<(Lab, MergeRollbackReq)> {
    let l = Lab::new()?;
    l.harvest().await?;
    git(&l.root, &["init"])?;
    git(&l.root, &["commit", "--allow-empty", "-m", "base"])?;
    let req = apply(&l).await?;
    Ok((l, req))
}

#[tokio::test]
async fn git_db_failure_after_restoration_releases_snapshot_for_retry() -> Result {
    let (l, req) = git_merged().await?;
    let name = format!("{PREFIX}/pre-rollback/{}", req.merge_id);
    let proof = format!("{name}^{{commit}}");
    let err = store(&l)
        .with_exec(hook(move |spec| has(spec, &proof)))
        .merge_rollback(&l.db, &ProjectWriteLock::default(), req.clone())
        .await
        .expect_err("backup verification failed before any write");
    assert_eq!(err.code, ErrorCode::ShadowMissing);
    assert!(git(&l.root, &["for-each-ref", &name])?.is_empty());
    assert_eq!(fs::read(l.root.join("edit.txt"))?, b"after");
    fail_rollback_outbox(&l, &req, store(&l)).await?;
    assert!(git(&l.root, &["for-each-ref", &name])?.is_empty());
    rollback(&l, &req).await?;
    assert_eq!(
        git(&l.root, &["cat-file", "blob", &format!("{name}:edit.txt")])?,
        b"after"
    );
    check_rollback_commit(&l, &req, None).await
}

#[tokio::test]
async fn git_rollback_replaces_only_verified_orphan_by_old_sha() -> Result {
    let (l, req) = git_merged().await?;
    let name = format!("{PREFIX}/pre-rollback/{}", req.merge_id);
    let blocked = store(&l).with_exec(hook(|spec| has(spec, "update-ref") && has(spec, "-d")));
    fail_rollback_outbox(&l, &req, blocked).await?;
    let old = oid(&l.root, &name)?;
    git(&l.root, &["commit", "--allow-empty", "-m", "new head"])?;
    let (root, raced, expected) = (l.root.clone(), name.clone(), old.clone());
    let race = store(&l).with_exec(hook(move |spec| {
        if has(spec, "update-ref") && has(spec, &raced) {
            assert!(has(spec, &expected));
            git(&root, &["update-ref", &raced, "HEAD", &expected]).expect("concurrent ref change");
        }
        false
    }));
    let err = race
        .merge_rollback(&l.db, &ProjectWriteLock::default(), req.clone())
        .await
        .expect_err("CAS must fail");
    assert_eq!(err.code, ErrorCode::SandboxViolation);
    assert_eq!(oid(&l.root, &name)?, oid(&l.root, "HEAD")?);
    assert_eq!(fs::read(l.root.join("edit.txt"))?, b"after");
    git(&l.root, &["update-ref", &name, &old, "HEAD"])?;
    rollback(&l, &req).await?;
    assert_ne!(oid(&l.root, &name)?, old);
    check_rollback_commit(&l, &req, Some(&old)).await
}

#[tokio::test]
async fn file_rollback_rejects_corruption_then_replaces_verified_orphan() -> Result {
    let (l, req) = merged().await?;
    let shadows = l.paths.data_dir.join("shadows");
    let pre = shadows.join("pre-merge").join(&req.merge_id);
    let dir = shadows.join("pre-rollback").join(&req.merge_id);
    // A prior T3 attempt had the original bytes and no outside.txt.
    fs::create_dir_all(dir.join("files"))?;
    let manifest = fs::read(pre.join("manifest.json"))?;
    let old = hex::encode(Sha256::digest(&manifest));
    fs::write(dir.join("manifest.json"), &manifest)?;
    let file = dir.join("files/edit.txt");
    fs::write(&file, b"corrupt")?;
    assert_eq!(
        rollback(&l, &req).await.expect_err("tampered orphan").code,
        ErrorCode::SandboxViolation
    );
    assert_eq!(fs::read(&file)?, b"corrupt");
    assert_eq!(fs::read(l.root.join("edit.txt"))?, b"after");
    fs::copy(pre.join("files/edit.txt"), &file)?;
    rollback(&l, &req).await?;
    assert_eq!(fs::read(&file)?, b"after");
    assert_eq!(fs::read(dir.join("files/outside.txt"))?, b"outside");
    check_rollback_commit(&l, &req, Some(&old)).await
}

#[tokio::test]
async fn snapshot_failure_and_reservation_failure_are_zero_write() -> Result {
    for reserve in [false, true] {
        let l = Lab::new()?;
        l.harvest().await?;
        let req = request(&l).await?;
        if reserve {
            l.sql.execute_batch("CREATE TRIGGER reject_reserve BEFORE INSERT ON sandbox_merges WHEN NEW.state='applying'
                BEGIN SELECT RAISE(ABORT,'injected'); END;")?;
        } else {
            fs::write(l.paths.data_dir.join("shadows"), b"blocked")?;
        }
        assert!(store(&l)
            .merge_outputs(&l.db, &ProjectWriteLock::default(), req)
            .await
            .is_err());
        assert_eq!(
            count(
                &l,
                "SELECT count(*) FROM sandbox_merges WHERE state='failed'"
            )?,
            1
        );
        assert_eq!(fs::read(l.root.join("edit.txt"))?, b"before");
        assert!(!l.root.join("outside.txt").exists());
    }
    Ok(())
}

#[tokio::test]
async fn signed_rollback_checks_gateway_time_inside_the_transaction() -> Result {
    let (mut lab, _rig, mut phone) = Phone::connected(Barrier::None).await?;
    lab.harvest().await?;
    let req = apply(&lab).await?;
    let created: i64 = lab.sql.query_row(
        "SELECT created_at FROM sandbox_merges WHERE id=?1",
        [&req.merge_id],
        |r| r.get(0),
    )?;
    lab.advance(created + 900_001 - (lab.clock)());
    phone.id = lab.open().await?;
    let id = new_id();
    let params = json!({"mergeId":req.merge_id,"expectedPostMergeState":req.expected_post_merge_state,"idempotencyKey":id});
    let (signed, _) = phone
        .approve(&mut lab, "merge.rollback", params, &id)
        .await?;
    let reply = lab.call(phone.id, "merge.rollback", signed).await?;
    assert_eq!(
        reply["error"]["data"]["detail"]["reason"],
        "RollbackWindowClosed"
    );
    assert_eq!(
        count(
            &lab,
            "SELECT count(*) FROM sandbox_merges WHERE rolled_back_at IS NOT NULL"
        )?,
        0
    );
    Ok(())
}

#[tokio::test]
async fn signed_companion_rollback_and_snapshot_discard() -> Result {
    let (mut l, _rig, phone) = Phone::connected(Barrier::None).await?;
    l.harvest().await?;
    let req = apply(&l).await?;
    let id = new_id();
    let method = "merge.rollback";
    let (raw,meta)=phone.approve(&mut l,method,json!({"mergeId":req.merge_id,"expectedPostMergeState":req.expected_post_merge_state,"idempotencyKey":id}),&id).await?;
    let reply = l.call(phone.id, method, raw).await?;
    assert_eq!(reply["result"], json!({}), "{reply}");
    phone.audit(&l, &id, &meta)?;
    let tree = checkout(&l)?;
    let id = new_id();
    let run = l.runs[0].clone();
    let method = "worktree.discard";
    let (raw, meta) = phone
        .approve(
            &mut l,
            method,
            json!({"worktreeId":run,"snapshot":true}),
            &id,
        )
        .await?;
    let reply = l.call(phone.id, method, raw).await?;
    assert_eq!(reply["result"], json!({}), "{reply}");
    let audit = phone.audit(&l, &id, &meta)?;
    assert_eq!(audit["shadowRef"], format!("{PREFIX}/pre-discard/{run}"));
    assert!(!tree.exists());
    Ok(())
}

#[tokio::test]
async fn discard_replay_checks_ref_scope_and_counter() -> Result {
    let l = Lab::new()?;
    l.seed()?;
    let tree = checkout(&l)?;
    let schema: String = l.sql.query_row(
        "SELECT sql FROM sqlite_master WHERE name='project_worktrees'",
        [],
        |r| r.get(0),
    )?;
    assert!(!schema.contains("shadow_ref"));
    let reference = format!("{PREFIX}/pre-discard/{}", l.runs[0]);
    let req = discard_req(&l, true).await?;
    assert!(oid(&l.root, &reference).is_err());
    let actor = companion(1);
    let call = || manager(&l);
    for _ in 0..2 {
        call()
            .discard_with_snapshot_as(&l.db, actor.clone(), req.clone(), true)
            .await?;
    }
    assert!(!tree.exists());
    assert_eq!(counter(&l)?, 1);
    assert_eq!(
        count(
            &l,
            "SELECT count(*) FROM approval_audit WHERE outcome='replayed'"
        )?,
        1
    );
    assert_eq!(count(&l,"SELECT count(*) FROM approval_audit WHERE json_extract(detail_json,'$.phase')='logical_discard'")?,1);
    let sha = oid(&l.root, &reference)?;
    git(&l.root, &["update-ref", "-d", &reference, &sha])?;
    assert_eq!(
        call()
            .discard_with_snapshot_as(&l.db, actor.clone(), req.clone(), true)
            .await
            .expect_err("missing")
            .code,
        ErrorCode::ShadowMissing
    );
    let mut responses = Vec::new();
    l.sql
        .execute("UPDATE companion_devices SET scopes_json='[\"p2\"]'", [])?;
    for snapshot in [false, true] {
        for worktree_id in [&req.worktree_id, &new_id()] {
            let err = call()
                .discard_with_snapshot_as(
                    &l.db,
                    actor.clone(),
                    ProjectWorktreeDiscardReq {
                        worktree_id: worktree_id.clone(),
                        confirm: None,
                    },
                    snapshot,
                )
                .await
                .expect_err("outside");
            assert_eq!(err.detail, Some(json!({"reason":"OutsideProjectScope"})));
            responses.push(serde_json::to_vec(&err)?);
        }
    }
    assert!(responses.windows(2).all(|p| p[0] == p[1]));
    assert_eq!(counter(&l)?, 1);
    assert_eq!(
        count(&l, "SELECT revocation_epoch FROM companion_settings")?,
        0
    );
    Ok(())
}

#[tokio::test]
async fn discard_false_has_no_shadow_and_cannot_replay_as_protected() -> Result {
    let l = Lab::new()?;
    let tree = checkout(&l)?;
    let req = discard_req(&l, false).await?;
    manager(&l).discard(&l.db, req.clone()).await?;
    assert!(!tree.exists());
    assert!(oid(
        &l.root,
        &format!("{PREFIX}/pre-discard/{}", req.worktree_id)
    )
    .is_err());
    let err = manager(&l)
        .discard_with_snapshot_as(&l.db, ActorContext::desktop(), req, true)
        .await
        .expect_err("unprotected");
    assert_eq!(
        err.detail,
        Some(json!({"field":"snapshot","reason":"discarded_without_snapshot"}))
    );
    Ok(())
}

#[tokio::test]
async fn discard_ignored_file_fails_before_logical_delete_and_transaction_abort_collects_ref(
) -> Result {
    let l = Lab::new()?;
    let tree = checkout(&l)?;
    let req = discard_req(&l, true).await?;
    fs::write(tree.join(".gitignore"), b"local\n")?;
    fs::write(tree.join("local"), b"untracked")?;
    let err = manager(&l)
        .discard_with_snapshot_as(&l.db, ActorContext::desktop(), req.clone(), true)
        .await
        .expect_err("ignored");
    assert_eq!(err.detail, Some(json!({"phase":"snapshot"})));
    assert_eq!(fs::read(tree.join("local"))?, b"untracked");
    fs::remove_file(tree.join("local"))?;
    fs::remove_file(tree.join(".gitignore"))?;
    for (table, action) in [
        ("project_worktrees", "UPDATE"),
        ("approval_audit", "INSERT"),
    ] {
        l.sql.execute_batch(&format!("CREATE TRIGGER fail BEFORE {action} ON {table} {} BEGIN SELECT RAISE(ABORT,'injected'); END;",
            if table=="approval_audit" {"WHEN NEW.outcome='succeeded'"}else{""}))?;
        assert!(manager(&l)
            .discard_with_snapshot_as(&l.db, ActorContext::desktop(), req.clone(), true)
            .await
            .is_err());
        assert!(tree.exists());
        assert!(oid(
            &l.root,
            &format!("{PREFIX}/pre-discard/{}", req.worktree_id)
        )
        .is_err());
        l.sql.execute_batch("DROP TRIGGER fail")?;
    }
    Ok(())
}

#[tokio::test]
async fn gc_retains_nonterminal_and_obeys_exact_seven_day_boundary() -> Result {
    let (l, req) = merged().await?;
    let created = count(&l, "SELECT created_at FROM sandbox_merges")?;
    rollback(&l, &req).await?;
    assert_eq!(
        shadow::gc(&l.db, &store(&l), created + WEEK - 1)
            .await?
            .removed,
        0
    );
    l.sql.execute(
        "UPDATE orchestration_runs SET state='execution',ended_at=NULL WHERE id=?1",
        [&l.runs[0]],
    )?;
    assert_eq!(
        shadow::gc(&l.db, &store(&l), created + WEEK).await?.removed,
        0
    );
    l.sql.execute(
        "UPDATE orchestration_runs SET state='completed',ended_at=1 WHERE id=?1",
        [&l.runs[0]],
    )?;
    assert_eq!(
        shadow::gc(&l.db, &store(&l), created + WEEK).await?.removed,
        2
    );
    assert_eq!(
        shadow::gc(&l.db, &store(&l), created + WEEK).await?.removed,
        0
    );
    assert_eq!(
        count(
            &l,
            "SELECT count(*) FROM approval_audit WHERE action='shadow.gc' AND outcome='succeeded'"
        )?,
        2
    );
    Ok(())
}

#[tokio::test]
async fn desktop_can_restore_after_mobile_expiry_but_not_after_gc() -> Result {
    for expired in [false, true] {
        let (l, req) = merged().await?;
        let created = count(&l, "SELECT created_at FROM sandbox_merges")?;
        let at = created + if expired { WEEK } else { 900_001 };
        let stats = shadow::gc(&l.db, &store(&l), at).await?;
        assert_eq!(stats.removed, usize::from(expired));
        let result = store(&l)
            .rollback_for_test(
                TestOnly::new(),
                &l.db,
                &ProjectWriteLock::default(),
                ActorContext::desktop(),
                req,
                at,
            )
            .await;
        if expired {
            assert_eq!(
                result.expect_err("collected").code,
                ErrorCode::ShadowMissing
            );
        } else {
            result?;
        }
    }
    Ok(())
}

#[tokio::test]
async fn isolated_checkout_cannot_overwrite_recreated_path_and_gc_keeps_pending() -> Result {
    let l = Lab::new()?;
    let checkout = checkout(&l)?;
    let req = discard_req(&l, true).await?;
    let path = checkout.clone();
    let fixture = hook(move |spec| {
        if spec
            .cwd
            .file_name()
            .is_some_and(|name| name.to_string_lossy().starts_with(".discard-stage-"))
            && has(spec, "read-tree")
        {
            fs::create_dir(&path).expect("new checkout path");
            fs::write(path.join("new"), b"external").expect("new file");
        }
        false
    });
    let err = manager(&l)
        .with_exec(fixture)
        .discard_with_snapshot_as(&l.db, ActorContext::desktop(), req.clone(), true)
        .await
        .expect_err("path was recreated");
    assert_eq!(err.code, ErrorCode::MergeConflict);
    let stage = fs::read_dir(checkout.parent().ok_or("parent")?)?
        .collect::<std::io::Result<Vec<_>>>()?
        .into_iter()
        .find(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with(".discard-stage-")
        })
        .ok_or("preserved stage")?
        .path();
    assert!(stage.join(".git").is_file());
    assert_eq!(fs::read(checkout.join("new"))?, b"external");
    assert_eq!(shadow::gc(&l.db, &store(&l), i64::MAX).await?.removed, 0);
    assert!(manager(&l)
        .discard_with_snapshot_as(&l.db, ActorContext::desktop(), req, true)
        .await
        .is_err());
    assert!(stage.join(".git").is_file());
    assert_eq!(fs::read(checkout.join("new"))?, b"external");
    Ok(())
}

#[tokio::test]
async fn cleanup_only_removes_the_matched_registration_and_its_branch() -> Result {
    let l = Lab::new()?;
    let tree = checkout(&l)?;
    let req = discard_req(&l, true).await?;
    let common = l.root.join(".git/worktrees");
    for name in ["active", "stale"] {
        let other = l.paths.data_dir.join(name);
        git(
            &l.root,
            &[
                "worktree",
                "add",
                "--detach",
                other.to_str().ok_or("path")?,
                "HEAD",
            ],
        )?;
        if name == "stale" {
            fs::rename(&other, l.paths.data_dir.join("detached"))?;
        }
    }
    let pointers = || ["active", "stale"].map(|name| fs::read(common.join(name).join("gitdir")));
    let [active, stale] = pointers();
    let old = (active?, stale?);
    let admin = common.join(&req.worktree_id);
    let gitdir = admin.join("gitdir");
    let pointer = fs::read(&gitdir)?;
    let edit = gitdir.clone();
    let fixture = hook(move |spec| {
        if has(spec, "--git-common-dir") {
            fs::write(&edit, b"../wrong/.git\n").expect("changed registration");
        }
        false
    });
    let branch = format!(
        "refs/heads/arrangement/wt-{}",
        req.worktree_id[19..].replace('-', "")
    );
    let head = oid(&l.root, &branch)?;
    assert!(manager(&l)
        .with_exec(fixture)
        .discard_with_snapshot_as(&l.db, ActorContext::desktop(), req.clone(), true)
        .await
        .is_err());
    assert!(tree.join(".git").is_file() && gitdir.is_file());
    assert_eq!(oid(&l.root, &branch)?, head);
    fs::write(&gitdir, pointer)?;
    manager(&l)
        .discard_with_snapshot_as(&l.db, ActorContext::desktop(), req, true)
        .await?;
    assert!(!tree.exists() && !admin.exists());
    assert!(oid(&l.root, &branch).is_err());
    let [active, stale] = pointers();
    assert_eq!((active?, stale?), old);
    Ok(())
}

use arr_kernel::runner::contract::ProgramKind;
use arr_kernel_api::exec::{
    ExecServices, PipeSpec, ProcessHandle, ProcessLauncher, ProcessPipes, SpawnSpec,
};

struct Hook<F>(ExecServices, F);

#[async_trait::async_trait]
impl<F> ProcessLauncher for Hook<F>
where
    F: Fn(&SpawnSpec) -> bool + Sync + Send,
{
    fn resolve_program(&self, p: &Path) -> std::result::Result<(PathBuf, ProgramKind), AppError> {
        self.0.process()?.resolve_program(p)
    }
    async fn spawn(
        &self,
        spec: SpawnSpec,
    ) -> std::result::Result<Box<dyn ProcessHandle>, AppError> {
        if (self.1)(&spec) {
            return Err(AppError::new(
                ErrorCode::ProcessSpawnFailed,
                "injected Git failure",
            ));
        }
        self.0.process()?.spawn(spec).await
    }
    fn open_pipes(&self, spec: PipeSpec) -> std::result::Result<ProcessPipes, AppError> {
        self.0.process()?.open_pipes(spec)
    }
}

fn hook(f: impl Fn(&SpawnSpec) -> bool + Send + Sync + 'static) -> ExecServices {
    ExecServices::new(
        Arc::new(Hook(fake_exec::fixtures(None), f)),
        Arc::new(fake_exec::FakeDriverRegistry),
    )
}

fn has(spec: &SpawnSpec, arg: &str) -> bool {
    spec.args.iter().any(|a| a == arg)
}

#[tokio::test]
async fn git_failure_at_each_plumbing_step_never_applies_or_leaves_an_index() -> Result {
    let l = Lab::new()?;
    l.harvest().await?;
    git(&l.root, &["init"])?;
    git(&l.root, &["commit", "--allow-empty", "-m", "base"])?;
    let req = request(&l).await?;
    for command in [
        "read-tree",
        "hash-object",
        "update-index",
        "cat-file",
        "write-tree",
        "commit-tree",
        "update-ref",
    ] {
        let store = store(&l).with_exec(hook(move |spec| has(spec, command)));
        let req = SandboxMergeReq {
            idempotency_key: new_id(),
            ..req.clone()
        };
        assert!(
            store
                .merge_outputs(&l.db, &ProjectWriteLock::default(), req)
                .await
                .is_err(),
            "{command}"
        );
        assert_eq!(fs::read(l.root.join("edit.txt"))?, b"before");
        assert!(!l.root.join("outside.txt").exists());
        assert_eq!(fs::read_dir(l.paths.data_dir.join("tmp"))?.count(), 0);
    }
    assert_eq!(
        count(
            &l,
            "SELECT count(*) FROM sandbox_merges WHERE state='failed'"
        )?,
        7
    );
    let edit = l.root.join("edit.txt");
    let changed = store(&l).with_exec(hook(move |spec| {
        if has(spec, "HEAD^{commit}") && spec.env.set.contains_key("GIT_AUTHOR_DATE") {
            fs::write(&edit, b"changed during CAS").expect("external edit");
        }
        false
    }));
    let error = changed
        .merge_outputs(
            &l.db,
            &ProjectWriteLock::default(),
            SandboxMergeReq {
                idempotency_key: new_id(),
                ..req.clone()
            },
        )
        .await
        .expect_err("snapshot drift");
    assert_eq!(error.code, ErrorCode::SandboxMergeStale);
    assert_eq!(error.detail, Some(json!({"reason":"target_changed"})));
    assert_eq!(fs::read(l.root.join("edit.txt"))?, b"changed during CAS");
    assert!(!l.root.join("outside.txt").exists());
    let edit = l.root.join("edit.txt");
    fs::write(&edit, b"before")?;
    let store = store(&l).with_exec(hook(move |spec| {
        if has(spec, "update-ref") {
            fs::write(&edit, b"external").expect("external edit");
        }
        false
    }));
    let err = store
        .merge_outputs(&l.db, &ProjectWriteLock::default(), req)
        .await
        .expect_err("post snapshot drift");
    assert_eq!(err.code, ErrorCode::MergeConflict);
    assert_eq!(fs::read(l.root.join("edit.txt"))?, b"external");
    Ok(())
}

#[tokio::test]
async fn missing_moved_and_noncommit_refs_are_never_restored() -> Result {
    let (l, req) = git_merged().await?;
    let reference = format!("{PREFIX}/pre-merge/{}", req.merge_id);
    let sha = oid(&l.root, &reference)?;
    git(&l.root, &["update-ref", "-d", &reference, &sha])?;
    for replacement in [None, Some("HEAD"), Some("HEAD^{tree}")] {
        if let Some(r) = replacement {
            git(&l.root, &["update-ref", &reference, r])?;
        }
        let err = rollback(&l, &req).await.expect_err("missing");
        assert_eq!(err.code, ErrorCode::ShadowMissing);
        assert_eq!(err.detail, Some(json!({"shadowRef":reference})));
        assert_eq!(fs::read(l.root.join("edit.txt"))?, b"after");
    }
    git(&l.root, &["update-ref", &reference, &sha])?;
    let existing = format!("{PREFIX}/pre-rollback/{}", req.merge_id);
    for untrusted in ["HEAD", "HEAD^{tree}", &reference] {
        git(&l.root, &["update-ref", &existing, untrusted])?;
        assert_eq!(
            rollback(&l, &req)
                .await
                .expect_err("not a rollback snapshot")
                .code,
            ErrorCode::SandboxViolation
        );
        assert_eq!(oid(&l.root, &existing)?, oid(&l.root, untrusted)?);
    }
    for target in [&reference[..], "refs/heads/missing"] {
        git(&l.root, &["symbolic-ref", &existing, target])?;
        assert_eq!(
            rollback(&l, &req).await.expect_err("symbolic ref").code,
            ErrorCode::SandboxViolation
        );
        assert_eq!(
            String::from_utf8(git(&l.root, &["symbolic-ref", &existing])?)?.trim(),
            target
        );
    }
    assert_eq!(oid(&l.root, &reference)?, sha);
    assert_eq!(fs::read(l.root.join("edit.txt"))?, b"after");
    Ok(())
}

#[tokio::test]
async fn discard_drift_restores_checkout_and_resumes_from_null_or_negative() -> Result {
    let l = Lab::new()?;
    l.seed()?;
    let tree = checkout(&l)?;
    let req = discard_req(&l, true).await?;
    let reference = format!("{PREFIX}/pre-discard/{}", req.worktree_id);
    let dir = tree.clone();
    let db = l.paths.db_path.clone();
    let fixture = hook(move |spec| {
        if has(spec, "--git-common-dir") {
            let conn = Connection::open(&db).expect("reader");
            let pending:bool=conn.query_row("SELECT discarded_at<0 AND EXISTS(
                SELECT 1 FROM approval_audit WHERE json_extract(detail_json,'$.phase')='logical_discard')
                FROM project_worktrees",[],|r|r.get(0)).expect("committed logical deletion");
            assert!(pending);
            fs::write(dir.join("late"), b"external").expect("late edit");
        }
        false
    });
    let err = manager(&l)
        .with_exec(fixture)
        .discard_with_snapshot_as(&l.db, companion(1), req.clone(), true)
        .await
        .expect_err("drift");
    assert_eq!(err.code, ErrorCode::MergeConflict);
    let reader = Connection::open(&l.paths.db_path)?;
    assert!(reader.query_row(
        "SELECT discarded_at IS NULL FROM project_worktrees",
        [],
        |r| r.get::<_, bool>(0)
    )?);
    assert_eq!(count(&l,"SELECT count(*) FROM approval_audit WHERE outcome='rejected' AND json_extract(detail_json,'$.phase')='git_cleanup'")?,1);
    let sha = oid(&l.root, &reference)?;
    assert_eq!(shadow::gc(&l.db, &store(&l), i64::MAX).await?.removed, 0);
    for (n, stamp) in [(2, None), (3, Some(-1))] {
        l.sql
            .execute("UPDATE project_worktrees SET discarded_at=?1", [stamp])?;
        let err = manager(&l)
            .discard_with_snapshot_as(&l.db, companion(n), req.clone(), true)
            .await
            .expect_err("preserve drift");
        assert_eq!(err.code, ErrorCode::MergeConflict);
        assert_eq!(fs::read(tree.join("late"))?, b"external");
        assert_eq!(oid(&l.root, &reference)?, sha);
    }
    fs::remove_file(tree.join("late"))?;
    let stage = tree.with_file_name(format!(".discard-stage-{}-{}", req.worktree_id, new_id()));
    fs::rename(&tree, &stage)?;
    let actor = companion(4);
    for _ in 0..2 {
        manager(&l)
            .discard_with_snapshot_as(&l.db, actor.clone(), req.clone(), true)
            .await?;
    }
    assert!(!stage.exists());
    assert!(count(&l, "SELECT discarded_at FROM project_worktrees")? > 0);
    assert_eq!(counter(&l)?, 4);
    assert_eq!(
        count(
            &l,
            "SELECT count(*) FROM approval_audit WHERE outcome='replayed'"
        )?,
        1
    );
    assert_eq!(shadow::gc(&l.db, &store(&l), i64::MAX).await?.removed, 1);
    Ok(())
}

#[tokio::test]
async fn orphan_reused_or_replaced_by_cas_and_gc_skips_malformed_names() -> Result {
    for replace in [false, true] {
        let l = Lab::new()?;
        let tree = checkout(&l)?;
        let req = discard_req(&l, true).await?;
        let name = format!("{PREFIX}/pre-discard/{}", req.worktree_id);
        l.sql.execute_batch("CREATE TABLE injected(id TEXT REFERENCES decisions(id) DEFERRABLE INITIALLY DEFERRED);
            CREATE TRIGGER fail_commit AFTER UPDATE ON project_worktrees BEGIN INSERT INTO injected VALUES ('absent'); END;")?;
        let fixture = hook(|spec| has(spec, "update-ref") && has(spec, "-d"));
        let error = manager(&l)
            .with_exec(fixture)
            .discard_with_snapshot_as(&l.db, ActorContext::desktop(), req.clone(), true)
            .await
            .expect_err("commit");
        assert_eq!(error.code, ErrorCode::DbError);
        let orphan = oid(&l.root, &name)?;
        assert!(tree.is_dir());
        l.sql.execute_batch("DROP TRIGGER fail_commit")?;
        assert_eq!(
            count(
                &l,
                "SELECT count(*) FROM approval_audit WHERE action='worktree.discard' AND outcome='succeeded'"
            )?,
            0
        );
        if replace {
            git(&l.root, &["update-ref", &name, "HEAD", &orphan])?;
        }
        manager(&l)
            .discard_with_snapshot_as(&l.db, ActorContext::desktop(), req, true)
            .await?;
        assert_eq!(oid(&l.root, &name)?, orphan);
        assert_eq!(count(&l,"SELECT count(*) FROM approval_audit WHERE json_extract(detail_json,'$.replacedOrphanSha') IS NOT NULL")?,i64::from(replace));
    }
    let l = Lab::new()?;
    checkout(&l)?;
    for suffix in [&l.runs[0], "not-a-run"] {
        git(
            &l.root,
            &[
                "update-ref",
                &format!("{PREFIX}/pre-discard/{suffix}"),
                "HEAD",
            ],
        )?;
    }
    let lock = l.db.lock_project("p1").await?;
    let db = l.db.clone();
    let svc = store(&l);
    let pending = tokio::spawn(async move { shadow::gc(&db, &svc, 0).await });
    tokio::task::yield_now().await;
    assert!(!pending.is_finished());
    drop(lock);
    let stats = pending.await??;
    assert_eq!((stats.removed, stats.unparsable), (1, 1));
    assert_eq!(count(&l,"SELECT count(*) FROM approval_audit WHERE action='shadow.gc' AND json_extract(detail_json,'$.orphan')=1")?,1);
    Ok(())
}

#[cfg(windows)]
#[tokio::test]
async fn open_writer_prevents_removal_and_untracked_bytes_survive_in_snapshot() -> Result {
    use std::os::windows::fs::OpenOptionsExt;
    let l = Lab::new()?;
    let tree = checkout(&l)?;
    let req = discard_req(&l, true).await?;
    let f = tree.join("untracked");
    fs::write(&f, b"$Id$\r\n\0\xff")?;
    for sharing in [1, 7] {
        let writer = fs::File::options()
            .write(true)
            .share_mode(sharing)
            .open(&f)?;
        assert!(manager(&l)
            .discard_with_snapshot_as(&l.db, ActorContext::desktop(), req.clone(), true)
            .await
            .is_err());
        drop(writer);
        assert_eq!(fs::read(&f)?, b"$Id$\r\n\0\xff");
    }
    manager(&l)
        .discard_with_snapshot_as(&l.db, ActorContext::desktop(), req.clone(), true)
        .await?;
    assert_eq!(
        git(
            &l.root,
            &[
                "cat-file",
                "blob",
                &format!("{PREFIX}/pre-discard/{}:untracked", req.worktree_id)
            ]
        )?,
        b"$Id$\r\n\0\xff"
    );
    Ok(())
}

#[tokio::test]
async fn gc_separate_fifty_item_limits_nonterminal_and_old_oid_cas() -> Result {
    use arr_kernel::storage::repo::approval_audit::AuditEntry;
    use std::io::Write;
    use std::process::{Command, Stdio};
    let l = Lab::new()?;
    git(&l.root, &["init"])?;
    git(&l.root, &["commit", "--allow-empty", "-m", "base"])?;
    let head = oid(&l.root, "HEAD")?;
    let mut input = String::new();
    let mut oldest = String::new();
    for i in 1..=51 {
        let id = new_id();
        if i == 1 {
            oldest = id.clone();
        }
        let reference = format!("{PREFIX}/pre-merge/{id}");
        let discard = format!("{PREFIX}/pre-discard/{id}");
        for name in [&reference, &discard, &format!("{PREFIX}/pre-rollback/{id}")] {
            input.push_str(&format!("create {name} {head}\n"));
        }
        l.sql.execute("INSERT INTO turns(id,session_id,seq,user_prompt,created_at) VALUES(?1,'p1',?2,'demo',0)",params![id,i+1])?;
        l.sql.execute("INSERT INTO orchestration_runs(id,project_id,session_id,turn_id,state,route_mode,execution_mode,review_json,aliases_revision,created_at,updated_at,ended_at)
            VALUES(?1,'p1','p1',?1,'completed','auto','sandbox','{}','demo',0,0,1)",[&id])?;
        l.sql.execute("INSERT INTO project_worktrees(run_id,branch,base_sha,created_at,discarded_at) VALUES(?1,?1,?2,0,1)",params![id,head])?;
        l.sql.execute("INSERT INTO sandbox_merges(id,run_id,task_card_id,attempt,target_path,merged_files_json,created_at,shadow_ref,shadow_sha)
            VALUES(?1,?1,?2,1,'demo','[]',?3,?4,?5)",params![id,l.cards[0],i,reference,head])?;
        l.db.append_approval_audit(AuditEntry {
            action: "worktree.discard".into(),
            target_id: id,
            tier: "t3".into(),
            actor_kind: "user".into(),
            actor_device_id: None,
            channel: "desktop".into(),
            webauthn_used: false,
            request_id: None,
            outcome: "succeeded".into(),
            detail: json!({"phase":"logical_discard","shadowRef":discard,"shadowSha":head}),
            occurred_at: i,
        })
        .await?;
    }
    let mut cmd = Command::new("git");
    for (k, _) in
        std::env::vars_os().filter(|(k, _)| k.to_string_lossy().to_uppercase().starts_with("GIT_"))
    {
        cmd.env_remove(k);
    }
    let mut child = cmd
        .current_dir(&l.root)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        )
        .args([
            "-c",
            "core.hooksPath=disabled-hooks",
            "update-ref",
            "--stdin",
        ])
        .stdin(Stdio::piped())
        .spawn()?;
    child
        .stdin
        .take()
        .ok_or("git input")?
        .write_all(input.as_bytes())?;
    assert!(child.wait()?.success());
    l.sql.execute(
        "UPDATE orchestration_runs SET state='execution',ended_at=NULL WHERE id=?1",
        [&oldest],
    )?;
    assert_eq!(shadow::gc(&l.db, &store(&l), 52).await?.removed, 0);
    l.sql.execute(
        "UPDATE orchestration_runs SET state='completed',ended_at=1 WHERE id=?1",
        [&oldest],
    )?;
    let saved = format!("{PREFIX}/pre-rollback/{oldest}");
    let raced = saved.clone();
    let root = l.root.clone();
    let svc = store(&l).with_exec(hook(move |spec| {
        if has(spec, "update-ref") && has(spec, &raced) {
            git(&root, &["update-ref", &raced, "HEAD^{tree}"]).expect("race");
        }
        false
    }));
    let stats = shadow::gc(&l.db, &svc, 52).await?;
    assert_eq!((stats.removed, stats.failed), (2, 1));
    assert_eq!(oid(&l.root, &saved)?, oid(&l.root, "HEAD^{tree}")?);
    assert_eq!(
        count(
            &l,
            "SELECT count(*) FROM approval_audit WHERE action='shadow.gc' AND outcome='succeeded'"
        )?,
        2
    );
    Ok(())
}
