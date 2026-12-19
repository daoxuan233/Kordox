#[path = "fixtures/v12_m4/merge_queue/lab.rs"]
mod lab;
#[path = "fixtures/v12_m4/merge_queue/module.rs"]
mod module;

use lab::{card, Lab, TestResult};
use module::{Counters, Module};
use serde_json::Value;
use std::sync::{atomic::Ordering::SeqCst, Arc};

type Files<'a> = &'a [(&'a str, &'a [u8])];

#[derive(Debug, PartialEq)]
enum Outcome {
    Tree(String),
    Conflict(Value),
    Unsupported,
}

async fn integrate(
    base: Files<'_>,
    ours: Files<'_>,
    theirs: Files<'_>,
    fallback: bool,
) -> TestResult<Outcome> {
    let lab = Lab::new()?;
    let p = lab.revision("", base)?;
    let head = lab.revision(&p, ours)?;
    let harvest = lab.revision(&p, theirs)?;
    lab.target(&head)?;
    card(&lab.sql, "r1", "TC-01", &[], &p, &harvest)?;
    lab.sql.execute_batch(
        "CREATE TABLE rejected(id TEXT);
        CREATE TRIGGER rejected_entry AFTER UPDATE ON merge_queue_entries
        WHEN old.state='integrating' AND new.state='queued'
        BEGIN INSERT INTO rejected VALUES(new.id); END;",
    )?;
    let module = Module(Arc::new(Counters {
        fallback,
        ..Default::default()
    }));
    let state = lab.user_state()?;
    let host = lab.start(Arc::new(module.clone()), Some(module.0.launcher.clone()))?;
    lab.until("EXISTS(SELECT 1 FROM rejected) OR EXISTS(SELECT 1 FROM merge_queue_entries WHERE state IN ('batched','conflicted'))").await?;
    host.stop().await?;
    assert_eq!(lab.user_state()?, state);
    assert_eq!(module.0.native.load(SeqCst), if fallback { 0 } else { 2 });
    let commits = module.0.commits.load(SeqCst);
    let outcome = match lab
        .value::<String>("SELECT state FROM merge_queue_entries")?
        .as_str()
    {
        "batched" => {
            assert_eq!(commits, 1);
            let commit: String = lab.value(
                "SELECT integration_commit FROM merge_queue_entries WHERE integration_pos=1",
            )?;
            Outcome::Tree(lab.git(&["rev-parse", &format!("{commit}^{{tree}}")])?)
        }
        "conflicted" => {
            assert_eq!(commits, 0);
            let summary:String=lab.value("SELECT conflict_json FROM merge_queue_entries WHERE integration_pos IS NULL AND integration_commit IS NULL")?;
            Outcome::Conflict(serde_json::from_str(&summary)?)
        }
        "queued" => {
            assert!(fallback);
            assert_eq!(commits, 0);
            assert_eq!(module.0.apply.load(SeqCst), 0);
            assert!(lab.value::<bool>("SELECT integration_pos IS NULL AND conflict_json IS NULL AND integration_commit IS NULL FROM merge_queue_entries")?);
            assert!(lab.value::<bool>("SELECT state='active' AND pause_reason IS NULL AND head_commit=green_commit FROM merge_queues")?);
            assert_eq!(
                lab.value::<i64>("SELECT count(*) FROM merge_queue_batches")?,
                0
            );
            Outcome::Unsupported
        }
        other => return Err(other.to_owned().into()),
    };
    if fallback && outcome != Outcome::Unsupported {
        assert_eq!(module.0.apply.load(SeqCst), usize::from(!theirs.is_empty()));
    }
    Ok(outcome)
}

async fn compare(
    base: Files<'_>,
    ours: Files<'_>,
    theirs: Files<'_>,
    unsupported: bool,
) -> TestResult {
    let native = integrate(base, ours, theirs, false).await?;
    assert!(matches!(native, Outcome::Tree(_)));
    let applied = integrate(base, ours, theirs, true).await?;
    assert_eq!(
        applied,
        if unsupported {
            Outcome::Unsupported
        } else {
            native
        }
    );
    Ok(())
}

#[tokio::test]
async fn disjoint_files_and_disjoint_hunks_are_identical() -> TestResult {
    compare(
        &[("a", b"old"), ("b", b"old")],
        &[("a", b"ours")],
        &[("b", b"theirs")],
        false,
    )
    .await?;
    compare(
        &[("file", b"1\n2\n3\n4\n5\n6\n7\n8\n")],
        &[("file", b"one\n2\n3\n4\n5\n6\n7\n8\n")],
        &[("file", b"1\n2\n3\n4\n5\n6\n7\neight\n")],
        false,
    )
    .await
}

#[tokio::test]
async fn binary_add_delete_preserve_mode_and_empty_patch() -> TestResult {
    compare(
        &[("drop", b"gone"), ("blob", b"\0\xff"), ("script", b"run")],
        &[("+script", b"run")],
        &[("-drop", b""), ("blob", b"\0\xfe"), ("added", b"new")],
        false,
    )
    .await?;
    compare(&[("file", b"x")], &[("file", b"ours")], &[], false).await
}

#[tokio::test]
async fn conflict_compares_stages_not_marker_tree() -> TestResult {
    let mut results = vec![];
    for fallback in [false, true] {
        let Outcome::Conflict(summary) = integrate(
            &[("with space", b"base\n")],
            &[("with space", b"ours\n")],
            &[("with space", b"theirs\n")],
            fallback,
        )
        .await?
        else {
            return Err("expected conflict".into());
        };
        assert_eq!(summary["paths"], serde_json::json!(["with space"]));
        assert_eq!(summary["stages"].as_array().ok_or("stages")?.len(), 3);
        results.push(summary);
    }
    assert_eq!(results[0], results[1]);
    Ok(())
}

#[tokio::test]
async fn rename_against_edit_on_either_side_requires_native() -> TestResult {
    let base: Files<'_> = &[("old.txt", b"old\n")];
    let rename: Files<'_> = &[("-old.txt", b""), ("new.txt", b"old\n")];
    let edit: Files<'_> = &[("old.txt", b"edited\n")];
    compare(base, rename, edit, true).await?;
    compare(base, edit, rename, true).await
}

#[tokio::test]
async fn path_shape_and_gitlink_require_native() -> TestResult {
    compare(
        &[("a", b"original")],
        &[("-a", b""), ("a/b", b"other")],
        &[("z", b"file")],
        true,
    )
    .await?;
    compare(&[], &[("a", b"one")], &[("@sub", b"")], true).await
}

#[tokio::test]
async fn changed_path_matching_merge_or_filter_requires_native() -> TestResult {
    compare(
        &[(".gitattributes", b"*.txt merge=custom\n")],
        &[],
        &[("changed.txt", b"new")],
        true,
    )
    .await?;
    compare(
        &[],
        &[(".gitattributes", b"*.txt filter=custom\n")],
        &[("changed.txt", b"new")],
        true,
    )
    .await?;
    compare(
        &[(".gitattributes", b"*.txt filter=custom\n")],
        &[],
        &[("other", b"new")],
        false,
    )
    .await
}
