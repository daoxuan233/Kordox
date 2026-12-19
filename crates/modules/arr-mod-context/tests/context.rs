use std::{
    fs,
    time::{Duration, SystemTime},
};

use arr_kernel_api::context::{
    AssembleRequest, BundleInput, ContextAssembler, ContextAudience, ContextBudget,
    ContextBundleProvider, ContextMaterial, ContextSource, DegradationLevel, EntryKind, RuleScope,
    MAX_CHUNK_BYTES, MIN_CHUNK_BYTES, RETENTION_MS,
};
use arr_mod_context::{validate_manifest, BundleStore};

type TestResult = Result<(), Box<dyn std::error::Error>>;

fn entry(path: &str, data: &[u8]) -> BundleInput {
    BundleInput {
        path: path.into(),
        kind: EntryKind::File,
        source: ContextSource::Bytes(data.to_vec()),
    }
}

#[test]
fn canonical_roundtrip_dedup_and_expiration() -> TestResult {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?;
    let data = root.join("data");
    let work = root.join("work");
    fs::create_dir(&work)?;
    let first = BundleStore::new(&data, MAX_CHUNK_BYTES);
    let second = BundleStore::new(&data, MAX_CHUNK_BYTES);
    let a = first.build(
        None,
        vec![entry("nested/a.txt", b"abc"), entry("b.txt", b"abc")],
    )?;
    let b = second.build(
        None,
        vec![entry("b.txt", b"abc"), entry("nested/a.txt", b"abc")],
    )?;
    assert_eq!(a, b);
    assert_eq!(a.chunk_sizes()?.len(), 1);
    let hash = "6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85";
    assert_eq!(a.entries[0].blake3, hash);
    let chunk = data.join(format!("bundles/chunks/64/{hash}.zst"));
    assert_eq!(zstd::bulk::decompress(&fs::read(&chunk)?, 3)?, b"abc");
    let out = second.materialize(&b, &work)?;
    assert_eq!(fs::read(out.join("nested/a.txt"))?, b"abc");
    assert!(out.join("TASK.md").is_file() && out.join("MANIFEST.md").is_file());
    assert_eq!(first.materialize(&a, &work)?, out);
    fs::write(out.join("nested/a.txt"), b"tampered")?;
    assert!(first.materialize(&a, &work).is_err());
    let now = SystemTime::now();
    fs::File::options()
        .write(true)
        .open(&chunk)?
        .set_modified(now - Duration::from_millis(RETENTION_MS as u64 + 1_000))?;
    assert_eq!(first.prune(now)?, 1);
    assert!(!chunk.exists());
    Ok(())
}

#[test]
fn rejects_unsafe_manifests_and_oversized_binary_becomes_pointer() -> TestResult {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?;
    let store = BundleStore::new(&root, MIN_CHUNK_BYTES);
    for path in [
        "../outside",
        "dir/..",
        "C:drive",
        "NUL.txt",
        ".git/config",
        "Task.md",
        "MANIFEST.md/child",
    ] {
        assert!(
            store.build(None, vec![entry(path, b"bad")]).is_err(),
            "{path}"
        );
    }
    assert!(store
        .build(None, vec![entry("a", b"1"), entry("A/b", b"2")])
        .is_err());
    let path = root.join("large.bin");
    let size = 128 * 1024 * 1024 + 1;
    fs::File::create(&path)?.set_len(size)?;
    let manifest = store.build(
        None,
        vec![BundleInput {
            path: "large.bin".into(),
            kind: EntryKind::File,
            source: ContextSource::File {
                path: path.clone(),
                binary: true,
            },
        }],
    )?;
    assert_eq!(manifest.entries[0].path, "large.bin.kordox-pointer");
    assert!(manifest.entries[0].size < 100);
    let detected_file = store.build(
        None,
        vec![BundleInput {
            path: "large.bin".into(),
            kind: EntryKind::Doc,
            source: ContextSource::File {
                path,
                binary: false,
            },
        }],
    )?;
    let detected_bytes = store.build(
        None,
        vec![BundleInput {
            path: "large.bin".into(),
            kind: EntryKind::Doc,
            source: ContextSource::Bytes(vec![0; size as usize]),
        }],
    )?;
    assert_eq!(detected_file, detected_bytes);
    assert_eq!(detected_bytes.entries[0].path, "large.bin.kordox-pointer");
    assert!(detected_bytes.entries[0].size < 100);
    let mut bad = manifest.clone();
    bad.entries[0].size = 1;
    assert!(validate_manifest(&bad).is_err());
    let hash = &manifest.entries[0].chunks[0];
    assert!(store
        .accept_chunk(hash, 1, &zstd::bulk::compress(b"!", 3)?)
        .is_err());
    Ok(())
}

#[cfg(any(unix, windows))]
#[test]
fn refuses_linked_storage_ancestors_and_materialized_directories() -> TestResult {
    let dir = tempfile::tempdir()?;
    let root = dir.path().canonicalize()?;
    let outside = root.join("outside");
    fs::create_dir(&outside)?;
    let linked = root.join("linked");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, &linked)?;
    #[cfg(windows)]
    assert!(std::process::Command::new("cmd.exe")
        .args(["/D", "/C", "mklink", "/J"])
        .arg(&linked)
        .arg(&outside)
        .status()?
        .success());

    let clean = BundleStore::new(&root.join("clean"), MIN_CHUNK_BYTES);
    let manifest = clean.build(None, vec![entry("file.txt", b"abc")])?;
    assert!(clean
        .materialize(&manifest, &linked.join("nested"))
        .is_err());
    let tainted = BundleStore::new(&linked, MIN_CHUNK_BYTES);
    assert!(tainted
        .build(None, vec![entry("file.txt", b"abc")])
        .is_err());
    assert!(tainted
        .has_chunk(&manifest.entries[0].chunks[0], 3)
        .is_err());
    assert!(tainted.prune(SystemTime::now()).is_err());

    let work = root.join("work");
    fs::create_dir_all(work.join(".kordox/ctx"))?;
    let dest = work.join(".kordox/ctx").join(&manifest.bundle_id);
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, &dest)?;
    #[cfg(windows)]
    assert!(std::process::Command::new("cmd.exe")
        .args(["/D", "/C", "mklink", "/J"])
        .arg(&dest)
        .arg(&outside)
        .status()?
        .success());
    assert!(clean.materialize(&manifest, &work).is_err());
    assert!(outside.read_dir()?.next().is_none());
    Ok(())
}

fn material(path: &str, kind: EntryKind, text: String) -> ContextMaterial {
    ContextMaterial {
        path: path.into(),
        kind,
        bytes: text.into_bytes(),
        author: None,
        conversation: false,
    }
}

fn request(delivery_max_bytes: usize, materials: Vec<ContextMaterial>) -> AssembleRequest {
    AssembleRequest {
        budget: ContextBudget {
            window_tokens: 131_072,
            delivery_max_bytes,
            audience: ContextAudience::Reviewer,
        },
        task: "Review the evidence".into(),
        materials,
        base_sha: None,
        rules: None,
    }
}

#[test]
fn budget_and_all_degradation_levels() -> TestResult {
    let root = tempfile::tempdir()?;
    let store = BundleStore::new(&root.path().canonicalize()?, MIN_CHUNK_BYTES);
    let mut budget = ContextBudget {
        window_tokens: 1000,
        delivery_max_bytes: usize::MAX,
        audience: ContextAudience::Executor,
    };
    assert_eq!(budget.inline_bytes(), 525);
    budget.audience = ContextAudience::ReviewerSanitized;
    assert_eq!(budget.inline_bytes(), 875);
    budget.delivery_max_bytes = 800;
    assert_eq!(budget.inline_bytes(), 800);

    let diff = format!(
        "diff --git a/file b/file\n@@ -1 +1 @@\n+{}\n",
        "x".repeat(100_000)
    );
    let assembled = store.assemble(request(
        5000,
        vec![
            material("short.md", EntryKind::Doc, "short".into()),
            material("long.md", EntryKind::Doc, "\u{4f60}".repeat(4000)),
            material("review.patch", EntryKind::Diff, diff),
            material("other.md", EntryKind::Doc, "x".repeat(50_000)),
        ],
    ))?;
    assert_eq!(
        assembled
            .levels
            .into_iter()
            .map(|(_, level)| level)
            .collect::<Vec<_>>(),
        [
            DegradationLevel::Full,
            DegradationLevel::HeadTail,
            DegradationLevel::Summarize,
            DegradationLevel::Materialize
        ]
    );
    assert!(assembled.inline.len() <= 5000);
    assert!(assembled.inline.contains("1 files, 1 hunks, +1 -0"));
    assert!(assembled.inline.contains("/MANIFEST.md"));
    assert!(assembled.bundle.is_some());
    Ok(())
}

#[test]
fn sanitized_context_and_rule_order() -> TestResult {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?;
    let work = root.join("work");
    let leaf = work.join("pkg");
    fs::create_dir_all(leaf.join(".kordox/rules"))?;
    fs::write(work.join("AGENTS.md"), "already read")?;
    fs::write(work.join("CLAUDE.md"), "root fallback")?;
    fs::write(leaf.join("CLAUDE.md"), "leaf instructions")?;
    fs::write(leaf.join(".kordox/rules/extra.md"), "leaf extra")?;
    let store = BundleStore::new(&root, MIN_CHUNK_BYTES);
    let mut log = (0..900)
        .map(|i| format!("log line {i}, {}\n", "long ".repeat(6)))
        .collect::<Vec<_>>();
    log[400] = "\u{1b}[31merror[E001]: Alice failed\u{1b}[0m\n".into();
    let mut log = material("build.log", EntryKind::Log, log.concat());
    log.author = Some("Alice".into());
    let mut transcript = material("chat.md", EntryKind::Doc, "private discussion".into());
    transcript.conversation = true;
    let mut request = request(24 * 1024, vec![log, transcript]);
    request.budget.audience = ContextAudience::ReviewerSanitized;
    request.rules = Some(RuleScope {
        worktree: work.clone(),
        directory: "pkg".into(),
        reads_agents_md_verified: true,
    });
    let assembled = store.assemble(request)?;
    assert!(assembled.inline.starts_with(concat!(
        "Review the evidence\n\n## rules.md\n",
        "\n\n## pkg/CLAUDE.md\nleaf instructions",
        "\n\n## pkg/.kordox/rules/extra.md\nleaf extra",
        "\n\n## CLAUDE.md\nroot fallback",
    )));
    assert!(!assembled.inline.contains("already read"));
    assert!(assembled.inline.contains("error[E001]: [author] failed"));
    assert!(!assembled.inline.contains('\u{1b}'));
    assert!(!assembled.inline.contains("private discussion"));
    let bundle = assembled.bundle.ok_or("missing log bundle")?;
    let dest = store.materialize(&bundle, &work)?;
    assert!(!fs::read_to_string(dest.join("build.log"))?.contains("Alice"));
    assert!(!dest.join("chat.md").exists());
    Ok(())
}
