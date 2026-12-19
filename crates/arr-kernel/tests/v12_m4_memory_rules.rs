#[path = "fixtures/v12_m4/memory_rules/fixture.rs"]
mod fixture;

use arr_kernel::ipc::dto::*;
use arr_kernel_api::{memory::*, AppError, ErrorCode, KernelModule, ModuleManifest, Registrar};
use fixture::{
    database::{card, TestResult},
    req, Rig, FILES,
};
use rusqlite::params;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs, sync::Arc};

const DAY: i64 = 86_400_000;

// The desktop suite runs the real provider. Here, return a known block and
// sentinel eviction list to check that the kernel doesn't compile its own.
struct Probe;
impl KernelModule for Probe {
    fn manifest(&self) -> ModuleManifest {
        ModuleManifest {
            id: "memory-probe",
            version: "1",
            api: arr_kernel_api::API_REQ,
            provides: &[CAP_MEMORY_RULES],
            requires: &[],
        }
    }
    fn register(&self, r: &mut dyn Registrar) -> Result<(), AppError> {
        let rules: Arc<dyn MemoryRules> = Arc::new(Self);
        r.provide_typed(CAP_MEMORY_RULES, Arc::new(rules))
    }
}
impl MemoryRules for Probe {
    fn should_capture(&self, _: &DecisionFacts) -> bool {
        false
    }
    fn validate_static(&self, _: &CandidateDraft) -> Result<(), InvalidReason> {
        Ok(())
    }
    fn compile(&self, rules: &[SoftRule]) -> CompiledBlock {
        let body = if rules.is_empty() {
            "Empty\n"
        } else {
            "Confirmed\n"
        };
        let digest = hex::encode(Sha256::digest(body));
        CompiledBlock {
            text: format!(
                "<!-- kordox:rules:begin v1 sha256={digest} -->\n{body}<!-- kordox:rules:end -->\n"
            ),
            body_sha256: digest,
            omitted_rule_ids: vec!["R-CCCC".into(), "R-AAAA".into()],
        }
    }
}

fn rig() -> TestResult<Rig> {
    Rig::new(Some(Arc::new(Probe)))
}

#[tokio::test]
async fn managed_documents_preserve_outer_bytes_and_reject_only_the_edited_file() -> TestResult {
    let r = rig()?;
    let docs: Value =
        serde_json::from_str(include_str!("fixtures/v12_m4/memory_rules/documents.json"))?;
    for name in FILES {
        fs::write(r.root.join(name), docs[name].as_str().ok_or("document")?)?;
    }
    let id = r.soft("Review once").await?;
    let first = r.sync(&id).await?;
    let snapshot = || FILES.map(|name| fs::read(r.root.join(name)).expect("document"));
    let original = snapshot();
    assert_eq!(first.synced_at, r.sync(&id).await?.synced_at);
    assert_eq!(original, snapshot());
    let agents = std::str::from_utf8(&original[0])?;
    assert!(agents.starts_with("\u{feff}# Project\r\nKeep this line.\r\n<!-- kordox:"));
    assert!(!agents.replace("\r\n", "").contains('\n'));
    assert_eq!(std::str::from_utf8(&original[1])?, docs["CLAUDE.md"]);
    assert!(original[2].starts_with(b"Team notes\n<!-- kordox:"));
    let blocks = json!(r.list().await?.blocks);
    assert_eq!(blocks[0]["state"], "ok");
    assert_eq!(blocks[1]["state"], "manually_edited");
    assert_eq!(blocks[2]["state"], "ok");
    assert_eq!(blocks[0]["evicted"], json!(["R-CCCC", "R-AAAA"]));
    let mut suffix = original[2].clone();
    suffix.extend_from_slice(b"\xc3\xa9Unterminated suffix");
    fs::write(r.root.join(FILES[2]), &suffix)?;
    fs::write(r.root.join(FILES[0]), agents.trim_end())?;
    r.retire(&id).await?;
    let after = snapshot();
    assert!(after[0].ends_with(b"\r\nEmpty\r\n<!-- kordox:rules:end -->"));
    assert_eq!(after[1], original[1]);
    assert!(after[2].ends_with(b"Empty\n<!-- kordox:rules:end -->\n\xc3\xa9Unterminated suffix"));
    Ok(())
}

#[tokio::test]
async fn symlinked_claude_md_does_not_block_sync_or_list() -> TestResult {
    let r = rig()?;
    let [agents, claude, gemini] = FILES.map(|name| r.root.join(name));
    fs::write(&agents, "Team notes\n")?;
    #[cfg(unix)]
    std::os::unix::fs::symlink(&agents, &claude)?;
    #[cfg(windows)]
    if let Err(err) = std::os::windows::fs::symlink_file(&agents, &claude) {
        if err.raw_os_error() != Some(1314) {
            return Err(err.into());
        }
        // Windows without symlink privileges: exercise another unsafe target.
        fs::create_dir(&claude)?;
        fs::write(claude.join("keep"), "untouched")?;
    }
    let linked = claude.is_symlink();
    let id = r.soft("Review").await?;
    assert_eq!(json!(r.sync(&id).await?.sync_state), "synced");
    let page = r.list().await?;
    assert_eq!(page.items.len(), 1);
    assert_eq!(page.items[0].item_id, id);
    assert_eq!(json!(page.items[0].sync_state), "synced");
    assert_eq!(page.blocks.len(), FILES.len());
    for (block, name) in page.blocks.iter().zip(FILES) {
        assert_eq!(block.file, name);
        let expected = if name == "CLAUDE.md" {
            "manually_edited"
        } else {
            "ok"
        };
        assert_eq!(json!(block.state), expected);
    }
    let block = fs::read_to_string(gemini)?;
    assert!(block.starts_with("<!-- kordox:rules:begin v1 sha256="));
    assert!(block.ends_with("\nConfirmed\n<!-- kordox:rules:end -->\n"));
    assert_eq!(fs::read_to_string(&agents)?, format!("Team notes\n{block}"));
    if linked {
        assert_eq!(fs::read_link(claude)?, agents);
    } else {
        assert!(claude.is_dir());
        assert_eq!(fs::read(claude.join("keep"))?, b"untouched");
    }
    Ok(())
}

#[tokio::test]
async fn non_utf8_and_readonly_documents_are_never_replaced() -> TestResult {
    let r = rig()?;
    let [agents, claude, gemini] = FILES.map(|name| r.root.join(name));
    let utf16 = b"\xff\xfeA\0";
    fs::write(&agents, utf16)?;
    fs::write(&claude, "read only")?;
    let original = claude.metadata()?.permissions();
    let mut readonly = original.clone();
    readonly.set_readonly(true);
    fs::set_permissions(&claude, readonly)?;
    let id = r.soft("Review").await?;
    r.tick(1).await?;
    let page = r.list().await?;
    assert_eq!(json!(page.items[0].sync_state), "synced");
    assert_eq!(json!(page.blocks[0].state), "manually_edited");
    assert_eq!(json!(page.blocks[1].state), "manually_edited");
    assert_eq!(json!(page.blocks[2].state), "ok");
    assert_eq!(fs::read(agents)?, utf16);
    assert_eq!(fs::read(&claude)?, b"read only");
    fs::set_permissions(claude, original)?;

    let mut invalid = fs::read(&gemini)?;
    invalid.extend_from_slice(b"\xffUnterminated suffix");
    fs::write(&gemini, &invalid)?;
    r.retire(&id).await?;
    assert_eq!(fs::read(gemini)?, invalid);
    assert_eq!(json!(r.list().await?.blocks[2].state), "manually_edited");
    Ok(())
}

#[tokio::test]
async fn unsafe_purged_rule_does_not_block_other_rules() -> TestResult {
    let r = rig()?;
    let old = r.soft("Old").await?;
    let path = r.root.join(r.sync(&old).await?.file_path);
    r.sql.execute(
        "UPDATE repo_memory_items SET candidate_id=NULL WHERE id=?1",
        [&old],
    )?;
    fs::remove_file(&path)?;
    fs::create_dir(&path)?;
    let new = r.soft("New").await?;
    assert_eq!(json!(r.sync(&new).await?.sync_state), "synced");
    assert_eq!(r.list().await?.items.len(), 2);
    for name in FILES {
        assert!(fs::read_to_string(r.root.join(name))?.contains("\nConfirmed\n"));
    }
    r.retire(&new).await?;
    for name in FILES {
        assert!(fs::read_to_string(r.root.join(name))?.contains("\nEmpty\n"));
    }
    assert!(path.is_dir());
    Ok(())
}

#[tokio::test]
async fn background_sync_never_creates_tests_and_desktop_only_audits_creation() -> TestResult {
    let r = rig()?;
    let soft = r.soft("Review").await?;
    let ast = r
        .accept(
            "ast_grep_rule",
            json!({"ruleYaml":"id: retry\nlanguage: rust\n"}),
        )
        .await?;
    let test = r.regression("tests/retry.rs").await?;
    r.tick(1).await?;
    let page = r.list().await?;
    for id in [&soft, &ast] {
        let item = page.items.iter().find(|i| i.item_id == *id).ok_or("rule")?;
        assert_eq!(json!(item.sync_state), "synced");
        assert_eq!(
            hex::encode(Sha256::digest(fs::read(r.root.join(&item.file_path))?)),
            item.content_sha256
        );
    }
    let path = r.root.join("tests/retry.rs");
    assert!(!path.exists());
    fs::create_dir(r.root.join("tests"))?;
    fs::write(&path, "user file")?;
    assert_eq!(json!(r.sync(&test).await?.sync_state), "conflict");
    assert_eq!(fs::read(&path)?, b"user file");
    fs::remove_file(&path)?;
    assert_eq!(json!(r.sync(&test).await?.sync_state), "synced");
    assert_eq!(fs::read(&path)?, b"fn retry() {}");
    r.sync(&test).await?;
    let count:i64=r.sql.query_row("SELECT count(*) FROM approval_audit WHERE action='memory.item.sync' AND tier='t1' AND channel='desktop' AND target_id=?1",[&test],|row|row.get(0))?;
    assert_eq!(count, 1);
    assert_eq!(
        r.engine
            .memory_item_retire(req(&test))
            .await
            .unwrap_err()
            .code,
        ErrorCode::InvalidArgument
    );
    assert!(path.exists());
    Ok(())
}

#[tokio::test]
async fn retirement_is_explicit_keeps_edits_and_rolls_back_on_audit_failure() -> TestResult {
    let r = rig()?;
    let one = r.soft("One").await?;
    let two = r.soft("Two").await?;
    let clean = r.root.join(r.sync(&one).await?.file_path);
    let changed = r.root.join(r.sync(&two).await?.file_path);
    fs::write(&changed, "user changes")?;
    r.sql.execute_batch("CREATE TRIGGER reject_retire BEFORE INSERT ON approval_audit WHEN NEW.action='memory.item.retire'
        BEGIN SELECT RAISE(ABORT,'deny'); END;")?;
    assert!(r.retire(&one).await.is_err());
    assert!(clean.is_file());
    assert_eq!(
        r.list()
            .await?
            .items
            .iter()
            .filter(|i| i.retired_at.is_some())
            .count(),
        0
    );
    r.sql.execute_batch("DROP TRIGGER reject_retire")?;
    assert!(!r.retire(&one).await?.file_kept);
    assert!(!clean.exists());
    assert!(r.retire(&two).await?.file_kept);
    assert_eq!(fs::read(&changed)?, b"user changes");
    assert!(r.sync(&one).await.is_err());
    let count: i64 = r.sql.query_row(
        "SELECT count(*) FROM repo_memory_items i JOIN approval_audit a ON a.target_id=i.id
        WHERE i.state='retired' AND i.retired_at IS NOT NULL AND a.action='memory.item.retire'
        AND a.tier='t1' AND a.channel='desktop' AND a.outcome='succeeded'",
        [],
        |row| row.get(0),
    )?;
    assert_eq!(count, 2);
    Ok(())
}

#[tokio::test]
async fn targets_must_be_canonical_and_match_the_approved_namespace() -> TestResult {
    let r = rig()?;
    for path in [
        "C:/tests/file.rs",
        "tests/dir\\escape.rs",
        "tests/git~1/evil.rs",
        "tests/./file.rs",
    ] {
        let id = r.regression(path).await?;
        assert!(r.sync(&id).await.is_err());
    }
    let id = r.soft("Rule").await?;
    let file = r.root.join(r.sync(&id).await?.file_path);
    let other = r.root.join(".kordox/rules/R-other.md");
    fs::copy(&file, &other)?;
    r.sql.execute(
        "UPDATE repo_memory_items SET file_path='.kordox/rules/R-other.md' WHERE id=?1",
        [&id],
    )?;
    assert!(r.retire(&id).await.is_err());
    assert!(other.exists() && file.exists());
    Ok(())
}

#[tokio::test]
async fn link_parent_cannot_escape_the_project() -> TestResult {
    let r = rig()?;
    let outside = tempfile::tempdir()?;
    let link = r.root.join("tests");
    #[cfg(unix)]
    std::os::unix::fs::symlink(outside.path(), &link)?;
    #[cfg(windows)]
    if let Err(err) = std::os::windows::fs::symlink_dir(outside.path(), &link) {
        if err.raw_os_error() != Some(1314) {
            return Err(err.into());
        }
        // A junction is a reparse point and needs no developer-mode privilege.
        let status = std::process::Command::new("cmd")
            .args(["/d", "/c", "mklink", "/J"])
            .arg(&link)
            .arg(outside.path())
            .status()?;
        assert!(status.success());
    }
    let test = r.regression("tests/retry.rs").await?;
    assert!(r.sync(&test).await.is_err());
    assert!(!outside.path().join("retry.rs").exists());
    Ok(())
}

#[tokio::test]
async fn unavailable_rules_cannot_mutate_files() -> TestResult {
    let r = Rig::new(None)?;
    r.sql.execute_batch("INSERT INTO repo_memory_items(id,project_id,rule_id,kind,scope_prefix,file_path,content_sha256,sync_state,state,created_at)
        VALUES('i','p','R-ABCD','soft_rule','','.kordox/rules/R-ABCD.md',hex(zeroblob(32)),'pending_sync','active',1)")?;
    r.tick(100 * DAY).await?;
    assert!(r.sync("i").await.is_err() && r.retire("i").await.is_err());
    let page = r.list().await?;
    assert_eq!(page.blocks.len(), 3);
    assert!(page
        .blocks
        .iter()
        .all(|b| json!(b.state) == "rules_unavailable"));
    assert_eq!(fs::read_dir(r.root)?.count(), 0);
    Ok(())
}

#[test]
fn no_git_process_or_index_writes() {
    for source in [
        include_str!("../src/orchestrator/memory/sync.rs"),
        include_str!("../src/orchestrator/memory/hits.rs"),
        include_str!("../src/orchestrator/memory/retire.rs"),
    ] {
        for forbidden in [
            "Command::",
            "exec.process(",
            ".git(",
            "git add",
            "git commit",
            "git stash",
        ] {
            assert!(!source.contains(forbidden), "{forbidden}");
        }
    }
}

fn seed(r: &Rig) -> TestResult {
    r.sql.execute_batch("INSERT INTO repo_memory_items(id,project_id,rule_id,kind,scope_prefix,file_path,content_sha256,sync_state,state,created_at)
        VALUES('s','p','R-ABCD','soft_rule','','.kordox/rules/R-ABCD.md',hex(zeroblob(32)),'conflict','active',0),
              ('a','p','R-BCDE','ast_grep_rule','','.kordox/memory/ast-grep/R-BCDE.yml',hex(zeroblob(32)),'conflict','active',0),
              ('t','p','R-CDEF','regression_test','','tests/retry.rs',hex(zeroblob(32)),'pending_sync','active',0);")?;
    Ok(())
}

#[tokio::test]
async fn suggestions_have_an_inclusive_age_boundary_and_only_explicit_retirement() -> TestResult {
    let r = rig()?;
    seed(&r)?;
    let count = || {
        r.sql.query_row(
            "SELECT count(*) FROM repo_memory_items WHERE retire_suggested_at IS NOT NULL",
            [],
            |row| row.get::<_, i64>(0),
        )
    };
    r.tick(89 * DAY).await?;
    assert_eq!(count()?, 0);
    let suggestions = || {
        r.engine
            .memory_retire_suggestions(MemoryRetireSuggestionsReq {
                project_id: "p".into(),
            })
    };
    assert_eq!(suggestions().await?.len(), 2);
    assert_eq!(count()?, 0);
    r.sql.execute("INSERT INTO repo_memory_hits(id,item_id,kind,created_at) VALUES('h','a','ast_grep_match',?1)",[DAY])?;
    r.tick(90 * DAY).await?;
    assert_eq!(count()?, 1);
    r.tick(91 * DAY).await?;
    assert_eq!(count()?, 1);
    let stamp: i64 = r.sql.query_row(
        "SELECT retire_suggested_at FROM repo_memory_items WHERE id='s'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(stamp, 90 * DAY);
    r.tick(91 * DAY + 1).await?;
    assert_eq!(count()?, 2);
    assert!(r.list().await?.items.iter().all(|i| i.retired_at.is_none()));
    Ok(())
}

#[tokio::test]
async fn concurrent_replay_deduplicates_each_source_and_clears_suggestions() -> TestResult {
    let r = rig()?;
    seed(&r)?;
    let now = 100 * DAY;
    r.tick(now).await?;
    card(&r.sql, "r1", "TC-01", &[], &"a".repeat(40), &"b".repeat(40))?;
    r.sql
        .execute_batch(include_str!("fixtures/v12_m4/memory_rules/sources.sql"))?;
    let (a, b) = tokio::join!(r.tick(now), r.tick(now));
    a?;
    b?;
    r.tick(now + 1).await?;
    for (id, kind, expected) in [
        ("s", "review_citation", 2),
        ("a", "ast_grep_match", 2),
        ("t", "test_failure", 2),
    ] {
        let counts:(i64,i64,i64,Option<i64>)=r.sql.query_row(
            "SELECT i.hit_count,count(h.id),count(DISTINCT h.detail_json->>'src'),i.retire_suggested_at
             FROM repo_memory_items i LEFT JOIN repo_memory_hits h ON i.id=h.item_id AND h.kind=?2 WHERE i.id=?1",
            params![id,kind],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?;
        assert_eq!(counts, (expected, expected, expected, None), "{kind}");
    }
    let at: i64 = r.sql.query_row(
        "SELECT last_hit_at FROM repo_memory_items WHERE id='s'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(at, now);
    let total: i64 = r
        .sql
        .query_row("SELECT count(*) FROM repo_memory_hits", [], |row| {
            row.get(0)
        })?;
    assert_eq!(total, 6);
    Ok(())
}
