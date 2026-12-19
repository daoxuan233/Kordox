#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]

#[path = "common/context_composition.rs"]
mod context_composition;
#[path = "common/lan_bundle.rs"]
mod lan_bundle;

use context_composition::nested_target;

#[test]
fn r3_prompt_120kb_diff_has_no_sha_placeholder() -> Result<(), Box<dyn std::error::Error>> {
    // As in context_composition, exercise the real isolation and BLAKE3 providers
    // at L4 without adding either module to the kernel's dependency graph.
    let target = nested_target::directory()?;
    let output = std::process::Command::new(env!("CARGO"))
        .env("CARGO_TARGET_DIR", &target)
        .args(["test", "--target-dir"])
        .arg(target)
        .args([
            "--offline",
            "--locked",
            "-p",
            "arrangement-studio",
            "--test",
            "orch_core_suite",
            "r3_archive_roundtrip",
            "--",
            "--exact",
            "--nocapture",
        ])
        .output()?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && stdout.contains("1 passed; 0 failed; 0 ignored"),
        "{stdout}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(())
}

#[test]
fn card_worktree_r3_context_reads_commit_range() -> Result<(), Box<dyn std::error::Error>> {
    context_composition::check("commit_range_bundle")
}
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;

use arr_kernel::{
    paths::AppPaths,
    sandbox::{FilesystemSandboxStore, HarvestCtx, SandboxSeed, SandboxStore},
    storage::Storage,
};
use arr_kernel_api::context::MIN_CHUNK_BYTES;
use std::{io, path::Path};

fn scratch_dir() -> io::Result<tempfile::TempDir> {
    let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target");
    std::fs::create_dir_all(&scratch)?;
    tempfile::tempdir_in(scratch)
}

async fn stage_seed(
    root: &Path,
    lines: usize,
) -> Result<(Storage, FilesystemSandboxStore, String), Box<dyn std::error::Error>> {
    let data = root.join("data");
    let paths = AppPaths {
        db_path: data.join("studio.db"),
        log_dir: data.join("logs"),
        config_dir: data.join("config"),
        aliases_path: data.join("aliases.json"),
        temp_dir: data.join("temp"),
        sandbox_work_dir: data.join("sandboxes"),
        data_dir: data,
    };
    let storage = Storage::init(&paths)?;
    let sandbox = FilesystemSandboxStore::new(&paths);
    let run = arr_kernel::ids::new_id();
    let project = root.join("project");
    let checkout = paths
        .span_sandbox_dir(&arr_kernel::ids::new_id())?
        .join("work");
    std::fs::create_dir_all(&checkout)?;
    std::fs::create_dir(&project)?;
    std::fs::write(project.join("long.txt"), b"before\n")?;
    std::fs::write(project.join("zzz.txt"), b"last file before\n")?;
    let seed = sandbox.seed(
        &SandboxSeed {
            base_head: None,
            project_root: project.clone(),
            run_id: run.clone(),
            card_key: "TC-01".into(),
            attempt: 1,
            write_scope: vec!["long.txt".into(), "zzz.txt".into()],
        },
        &checkout,
    )?;
    let mut body = String::new();
    for line in 0..lines {
        use std::fmt::Write as _;
        writeln!(
            &mut body,
            "{line:06}: abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMN"
        )?;
    }
    std::fs::write(checkout.join("long.txt"), body)?;
    std::fs::write(checkout.join("zzz.txt"), "final hunk\n")?;
    let card = arr_kernel::ids::new_id();
    let step = arr_kernel::ids::new_id();
    let report = sandbox.harvest(
        &HarvestCtx {
            task_card_id: card.clone(),
            step_id: step.clone(),
            seed,
        },
        &checkout,
    )?;
    assert!(report.diff.contains("truncated at 64 KiB") && !report.diff.contains("+final hunk"));
    assert_eq!(report.diff_archive, None);
    {
        use rusqlite::params;
        let db = rusqlite::Connection::open(&paths.db_path)?;
        db.execute(
            "INSERT INTO projects(id,name,root_path,created_at) VALUES ('p','Fixture',?1,0)",
            [project.to_str().ok_or("path")?],
        )?;
        db.execute_batch(
            "INSERT INTO sessions(id,project_id,title,status,created_at,updated_at)
             VALUES ('s','p','fixture','idle',0,0);
             INSERT INTO turns(id,session_id,seq,user_prompt,created_at) VALUES ('t','s',1,'test',0)",
        )?;
        db.execute(
            "INSERT INTO orchestration_runs(id,project_id,session_id,turn_id,state,route_mode,
             execution_mode,review_json,aliases_revision,created_at,updated_at)
             VALUES (?1,'p','s','t','execution','auto','sandbox',?2,'test',0,0)",
            params![
                run,
                serde_json::to_string(&arr_kernel::ipc::dto::ReviewConfig::default())?
            ],
        )?;
        db.execute(
            "INSERT INTO task_cards(id,run_id,card_key,seq,title,goal,write_scope_json,
             acceptance_json,stage,r3_limit,created_at,updated_at)
             VALUES (?1,?2,'TC-01',1,'Test','Test','[]','[]','dispatched',2,0,0)",
            params![card, run],
        )?;
        db.execute(
            "INSERT INTO orchestration_steps(id,run_id,task_card_id,seq,phase,kind,role,
             attempt,state,created_at,output_json)
             VALUES (?1,?2,?3,1,'execution','execution','codex',1,'done',0,?4)",
            params![step, run, card, r#"{"workflowNodeId":"edit"}"#],
        )?;
        storage.record_outputs(&report).await?;
        let output: String = db.query_row(
            "SELECT output_json FROM orchestration_steps WHERE id=?1",
            [&step],
            |row| row.get(0),
        )?;
        let output: serde_json::Value = serde_json::from_str(&output)?;
        assert_eq!(output["diff"], report.diff);
        assert!(output["diffArchive"].is_null());
    }
    Ok((storage, sandbox, run))
}

#[tokio::test]
async fn staged_context_diff_preserves_past_64kb() -> Result<(), Box<dyn std::error::Error>> {
    let dir = scratch_dir()?;
    let root = dunce::canonicalize(dir.path())?;
    let (storage, sandbox, run) = stage_seed(&root, 2048).await?;
    // There is no registered launcher, and the live project is no longer the seed.
    std::fs::write(root.join("project/long.txt"), "new project contents\n")?;
    let patch = sandbox
        .seed_context_diff(&storage, &run, "TC-01", 1)
        .await?;
    assert!(patch.len() > 64 * 1024);
    assert!(patch.contains("-before\n+000000: "));
    assert!(patch.contains("+002047: "));
    assert!(patch.ends_with("-last file before\n+final hunk\n"));
    assert_eq!(patch.matches("diff --git ").count(), 2);
    assert_eq!(patch.matches("@@ ").count(), 2);

    let archive = root.join("data/sandboxes").join(&run).join("TC-01/a1");
    std::fs::write(archive.join("files/zzz.txt"), "other hunk\n")?;
    assert!(sandbox
        .seed_context_diff(&storage, &run, "TC-01", 1)
        .await
        .is_err());
    Ok(())
}

#[tokio::test]
async fn large_diff_resumes_and_materializes_original() -> Result<(), Box<dyn std::error::Error>> {
    let dir = scratch_dir()?;
    let root = dunce::canonicalize(dir.path())?;
    let (storage, sandbox, run) = stage_seed(&root, 175_000).await?;
    let diff = sandbox
        .context_diff(&run, "TC-01", 1, &fake_exec::fixtures(None))
        .await?;
    assert!(diff.len() > 2 * MIN_CHUNK_BYTES);
    assert!(diff.ends_with(b"+final hunk\n"));
    let (mut child, ..) = lan_bundle::transfer(&root, storage, diff, None).await?;
    child.kill().await?;
    Ok(())
}
