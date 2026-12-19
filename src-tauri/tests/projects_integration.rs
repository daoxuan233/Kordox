#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]
#[path = "../../tools/test_support/mod.rs"]
mod test_support;
use test_support::AssertValue as _;

use std::{
    fs,
    path::{Path, PathBuf},
};

use arrangement_studio::{
    error::{AppError, ErrorCode},
    ipc::dto::{
        ArtifactContent, ArtifactEncoding, ArtifactKind, ArtifactReadReq, Effort, FileEntry,
        FileKind, Page, ParserCapabilities, Project, ProjectFilesReq, ProjectRegisterReq,
        ProjectUpdateReq, Role, RunnerKind, SessionCreateReq, SessionListReq, SessionUpdateReq,
        ARTIFACT_IMAGE_INLINE_MAX, ARTIFACT_TEXT_PREVIEW_MAX, PROJECT_FILES_PAGE_MAX,
    },
    paths::AppPaths,
    projects::ProjectService,
    storage::{repo::spans::NewSpan, Storage},
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::{json, Value};
use tempfile::TempDir;

struct Fixture {
    service: ProjectService,
    storage: Storage,
    root: PathBuf,
    _temp: TempDir,
}

impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().assert_value();
        let data_dir = temp.path().join("data");
        let paths = AppPaths {
            db_path: data_dir.join("arrangement.db"),
            data_dir,
            log_dir: temp.path().join("log"),
            config_dir: temp.path().join("config"),
            aliases_path: temp.path().join("config/model-aliases.json"),
            temp_dir: temp.path().join("temp"),
            sandbox_work_dir: temp.path().join("sandbox-work"),
        };
        let root = temp.path().join("CaseProject");
        fs::create_dir(&root).assert_value();
        Self {
            service: ProjectService::default(),
            storage: Storage::init(&paths).assert_value(),
            root,
            _temp: temp,
        }
    }

    async fn register(&self, path: &Path) -> Result<Project, AppError> {
        self.service
            .register(
                &self.storage,
                ProjectRegisterReq {
                    path: path.to_str().assert_value().into(),
                    name: None,
                },
            )
            .await
    }

    async fn update(&self, project_id: &str, mut patch: Value) -> Result<Project, AppError> {
        patch["id"] = json!(project_id);
        let req: ProjectUpdateReq = serde_json::from_value(patch).assert_value();
        self.service.update(&self.storage, req).await
    }

    async fn files(
        &self,
        id: &str,
        query: Option<&str>,
        cursor: Option<String>,
        limit: u32,
    ) -> Result<Page<FileEntry>, AppError> {
        self.service
            .files(
                &self.storage,
                ProjectFilesReq {
                    project_id: id.into(),
                    query: query.map(str::to_owned),
                    cursor,
                    limit,
                },
            )
            .await
    }

    async fn read(
        &self,
        id: &str,
        rel_path: &str,
        cap: Option<u64>,
    ) -> Result<ArtifactContent, AppError> {
        self.service
            .read_artifact(
                &self.storage,
                ArtifactReadReq {
                    project_id: id.into(),
                    rel_path: rel_path.into(),
                    max_preview_bytes: cap,
                },
            )
            .await
    }
}

fn error_code<T>(result: Result<T, AppError>) -> ErrorCode {
    result.err().assert_value_with("expected an AppError").code
}

#[tokio::test]
async fn registration_canonicalizes_and_restores_the_original_row() {
    let f = Fixture::new();
    let file = f.root.join("keep.txt");
    fs::write(&file, "keep me").assert_value();
    for invalid in [PathBuf::new(), f.root.join("does not exist"), file.clone()] {
        assert_eq!(
            error_code(f.register(&invalid).await),
            ErrorCode::ProjectPathInvalid
        );
    }
    fs::create_dir(f.root.join("child")).assert_value();
    let indirect = f.root.join("child/..");
    let (a, b) = tokio::join!(f.register(&indirect), f.register(&f.root));
    let project = match (a, b) {
        (Ok(project), Err(error)) | (Err(error), Ok(project)) => {
            assert_eq!(error.code, ErrorCode::ProjectAlreadyRegistered);
            project
        }
        _ => panic!("one registration must win"),
    };
    assert_eq!(
        Path::new(&project.root_path),
        dunce::canonicalize(&f.root).assert_value()
    );
    assert_eq!(project.name, "CaseProject");

    let updated = f.update(&project.id, json!({
        "name": "Renamed", "uiCollapsed": true, "sortOrder": -5, "remoteProjectId": "sync:case_01.test-v2"
    })).await.assert_value();
    assert_eq!(updated.name, "Renamed");
    assert!(updated.ui_collapsed);
    assert_eq!(updated.sort_order, -5);

    f.service
        .unregister(&f.storage, &project.id)
        .await
        .assert_value();
    assert!(f.service.list(&f.storage).await.assert_value().is_empty());
    assert!(f
        .storage
        .get_project(&project.id)
        .await
        .assert_value()
        .assert_value()
        .archived_at
        .is_some());
    assert_eq!(fs::read_to_string(file).assert_value(), "keep me");
    let audit = f
        .storage
        .list_audit_logs(Some(&project.id), 10)
        .await
        .assert_value();
    assert_eq!(audit.len(), 1);
    assert_eq!(audit[0].entry.action, "project_unregister");
    assert_eq!(audit[0].entry.subject_type.as_deref(), Some("project"));

    let restored = f.register(&f.root).await.assert_value();
    assert_eq!(restored.id, project.id);
    assert_eq!(restored.created_at, project.created_at);
    assert_eq!(restored.name, "CaseProject");
    assert_eq!(restored.remote_project_id, updated.remote_project_id);
    assert_eq!(f.storage.list_projects(true).await.assert_value().len(), 1);
    assert_eq!(f.service.list(&f.storage).await.assert_value().len(), 1);
}

#[cfg(windows)]
#[tokio::test]
async fn registration_matches_windows_case_variants_even_when_sqlite_does_not() {
    let f = Fixture::new();
    let canonical = dunce::canonicalize(&f.root).assert_value();
    let canonical = canonical.to_str().assert_value();
    let different_case = canonical.to_uppercase();
    assert_ne!(canonical, different_case);
    let stored = f
        .storage
        .create_project("Legacy".into(), different_case)
        .await
        .assert_value();
    assert!(f
        .storage
        .get_project_by_root(canonical)
        .await
        .assert_value()
        .is_none());
    assert_eq!(
        error_code(f.register(&f.root).await),
        ErrorCode::ProjectAlreadyRegistered
    );
    f.service
        .unregister(&f.storage, &stored.id)
        .await
        .assert_value();
    assert_eq!(f.register(&f.root).await.assert_value().id, stored.id);
    assert_eq!(f.storage.list_projects(true).await.assert_value().len(), 1);
}

#[tokio::test]
async fn project_update_preserves_remote_patch_tristate_and_validates_the_entire_id() {
    let f = Fixture::new();
    let id = f.register(&f.root).await.assert_value().id;
    let valid = format!("Az0._:-{}", "a".repeat(121));
    for invalid in [
        "",
        "white space",
        "x/y",
        "id\n",
        "\u{4e2d}",
        &"x".repeat(129),
    ] {
        assert_eq!(
            error_code(f.update(&id, json!({"remoteProjectId": invalid})).await),
            ErrorCode::InvalidArgument
        );
    }
    let added = f
        .update(&id, json!({"remoteProjectId": valid}))
        .await
        .assert_value();
    assert_eq!(added.remote_project_id.as_deref(), Some(valid.as_str()));
    let omitted = f
        .update(&id, json!({"uiCollapsed": true}))
        .await
        .assert_value();
    assert_eq!(omitted.remote_project_id, added.remote_project_id);
    let cleared = f
        .update(&id, json!({"remoteProjectId": null}))
        .await
        .assert_value();
    assert!(cleared.remote_project_id.is_none());
}

#[tokio::test]
async fn file_pages_use_sorted_path_cursors_and_respect_gitignore() {
    let f = Fixture::new();
    fs::create_dir(f.root.join("nested")).assert_value();
    fs::write(f.root.join(".gitignore"), "*.log\n!keep.log\n").assert_value();
    fs::write(f.root.join("nested/.gitignore"), "ignore.md\n").assert_value();
    for path in [
        "Zebra.md",
        "keep.log",
        "ignored.log",
        "nested/Alpha.md",
        "nested/ignore.md",
    ] {
        fs::write(f.root.join(path), "data").assert_value();
    }
    let id = f.register(&f.root).await.assert_value().id;
    // A .gitignore works in a registered folder even before it becomes a Git repository.
    let first = f.files(&id, Some(".MD"), None, 1).await.assert_value();
    assert_eq!(first.items[0].rel_path, "Zebra.md");
    assert_eq!(first.items[0].bytes, Some(4));
    assert!(!first.truncated);
    let cursor = first.next_cursor.assert_value_with("second page");
    let second = f
        .files(&id, Some(".MD"), Some(cursor.clone()), 1)
        .await
        .assert_value();
    assert_eq!(second.items[0].rel_path, "nested/Alpha.md");
    assert!(second.next_cursor.is_none());
    // Removing the row which supplied the cursor does not shift later rows.
    fs::remove_file(f.root.join("Zebra.md")).assert_value();
    assert_eq!(
        f.files(&id, Some(".MD"), Some(cursor), 1)
            .await
            .assert_value()
            .items[0]
            .rel_path,
        "nested/Alpha.md"
    );

    fs::create_dir(f.root.join(".git")).assert_value();
    fs::write(f.root.join(".git/private"), "not listed").assert_value();
    let all = f
        .files(&id, None, None, PROJECT_FILES_PAGE_MAX)
        .await
        .assert_value();
    assert_eq!(
        all.items
            .iter()
            .map(|item| item.rel_path.as_str())
            .collect::<Vec<_>>(),
        [
            ".gitignore",
            "keep.log",
            "nested",
            "nested/.gitignore",
            "nested/Alpha.md"
        ]
    );
    assert_eq!(all.items[2].kind, FileKind::Dir);
    assert_eq!(all.items[2].bytes, None);
    for limit in [0, PROJECT_FILES_PAGE_MAX + 1, u32::MAX] {
        assert_eq!(
            error_code(f.files(&id, None, None, limit).await),
            ErrorCode::InvalidArgument
        );
    }
}

#[tokio::test]
async fn file_walk_cap_is_counted_before_query_filtering() {
    let f = Fixture::new();
    let id = f.register(&f.root).await.assert_value().id;
    for index in 0..50_000 {
        fs::File::create(f.root.join(format!("entry-{index:05}"))).assert_value();
    }
    let at_cap = f
        .files(&id, Some("not present"), None, 1)
        .await
        .assert_value();
    assert!(!at_cap.truncated);
    fs::File::create(f.root.join("late-entry")).assert_value();
    let over_cap = f
        .files(&id, Some("late-entry"), None, 1)
        .await
        .assert_value();
    assert!(over_cap.truncated);
    assert!(over_cap.items.is_empty());
    assert!(over_cap.next_cursor.is_none());
}

#[tokio::test]
async fn sessions_are_filtered_by_both_archives_and_detail_orders_turns() {
    let f = Fixture::new();
    let project = f.register(&f.root).await.assert_value();
    let other_root = f.root.join("other");
    fs::create_dir(&other_root).assert_value();
    let other = f.register(&other_root).await.assert_value();
    let req = SessionCreateReq {
        project_id: project.id.clone(),
        title: None,
    };
    let session = f
        .service
        .create_session(&f.storage, req.clone())
        .await
        .assert_value();
    assert_eq!(session.title, "\u{65b0}\u{4f1a}\u{8bdd}");
    let other_session = f
        .service
        .create_session(
            &f.storage,
            SessionCreateReq {
                project_id: other.id.clone(),
                title: Some("Other".into()),
            },
        )
        .await
        .assert_value();
    let updated = f
        .service
        .update_session(
            &f.storage,
            SessionUpdateReq {
                id: session.id.clone(),
                title: Some("Edited".into()),
                archived: Some(true),
            },
        )
        .await
        .assert_value();
    assert_eq!(updated.title, "Edited");
    for (include_archived, expected) in [(None, 0), (Some(true), 1)] {
        let list = f
            .service
            .list_sessions(
                &f.storage,
                SessionListReq {
                    project_id: Some(project.id.clone()),
                    include_archived,
                },
            )
            .await
            .assert_value();
        assert_eq!(list.len(), expected);
    }

    let first = f
        .storage
        .append_turn(&session.id, "first".into(), vec!["notes.md".into()])
        .await
        .assert_value();
    let second = f
        .storage
        .append_turn(&session.id, "second".into(), vec![])
        .await
        .assert_value();
    let mut span_ids = Vec::new();
    for turn_id in [&second.id, &first.id] {
        span_ids.push(
            f.storage
                .create_span(NewSpan {
                    slot: None,
                    seat: None,
                    turn_id: turn_id.clone(),
                    parent_span_id: None,
                    role: Role::Controller,
                    provider: "openai".into(),
                    executable: "codex".into(),
                    model_alias: "sol".into(),
                    cli_model: "fixture".into(),
                    effort: Effort::High,
                    exec_node: "test".into(),
                    runner: RunnerKind::Local,
                    aliases_revision: "test".into(),
                    parser_caps: ParserCapabilities::default(),
                })
                .await
                .assert_value()
                .view
                .id,
        );
    }
    f.storage
        .set_turn_reply(&first.id, Some("reply".into()), Some(span_ids[1].clone()))
        .await
        .assert_value();
    let detail = f.storage.session_detail(&session.id).await.assert_value();
    assert_eq!(detail.session.title, "Edited");
    assert_eq!(
        detail.turns.iter().map(|turn| turn.seq).collect::<Vec<_>>(),
        [1, 2]
    );
    assert_eq!(detail.turns[0].reply_text.as_deref(), Some("reply"));
    assert_eq!(detail.turns[0].spans[0].id, span_ids[1]);
    assert_eq!(detail.turns[1].spans[0].id, span_ids[0]);

    f.service
        .unregister(&f.storage, &project.id)
        .await
        .assert_value();
    assert!(f
        .service
        .list_sessions(
            &f.storage,
            SessionListReq {
                project_id: Some(project.id),
                include_archived: Some(true),
            }
        )
        .await
        .assert_value()
        .is_empty());
    let visible = f
        .service
        .list_sessions(
            &f.storage,
            SessionListReq {
                project_id: None,
                include_archived: Some(true),
            },
        )
        .await
        .assert_value();
    assert_eq!(visible.len(), 1);
    assert_eq!(visible[0].id, other_session.id);
    assert_eq!(
        error_code(f.service.create_session(&f.storage, req).await),
        ErrorCode::NotFound
    );
    f.register(&f.root).await.assert_value();
    assert_eq!(
        f.service
            .list_sessions(
                &f.storage,
                SessionListReq {
                    project_id: None,
                    include_archived: Some(true),
                }
            )
            .await
            .assert_value()
            .len(),
        2
    );
}

#[tokio::test]
async fn artifact_refuses_windows_path_forms_before_opening_any_file() {
    let f = Fixture::new();
    let id = f.register(&f.root).await.assert_value().id;
    for path in [
        "../x",
        r"..\x",
        r"C:\Windows\win.ini",
        r"C:x",
        r"\\?\C:\",
        r"\\server\x",
        r"\rooted.txt",
        "/x",
        "a.txt:ads",
        "nested/.. /x",
        "CON",
        "CON.txt",
        "PRN",
        "AUX",
        "NUL.txt",
        "nested/cOm9.tar.gz",
        "LPT1 .txt",
        "COM\u{b9}.txt",
        "a\0b",
    ] {
        assert_eq!(
            error_code(f.read(&id, path, None).await),
            ErrorCode::PathOutsideProject,
            "{path:?}"
        );
    }
    assert_eq!(
        error_code(f.read(&id, "missing.txt", None).await),
        ErrorCode::NotFound
    );
    assert_eq!(
        error_code(f.read(&id, "missing.txt", Some(0)).await),
        ErrorCode::InvalidArgument
    );
}

#[cfg(any(unix, windows))]
#[tokio::test]
async fn artifact_and_walk_do_not_follow_a_link_outside_the_project() {
    let f = Fixture::new();
    let outside = f.root.with_extension("outside");
    fs::create_dir(&outside).assert_value();
    fs::write(outside.join("outside.txt"), "not in project").assert_value();
    let link = f.root.join("junction");
    #[cfg(windows)]
    {
        let output = std::process::Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference = 'Stop'; New-Item -ItemType Junction -Path $env:ARR_TEST_LINK -Value $env:ARR_TEST_TARGET | Out-Null"])
            .env("ARR_TEST_LINK", &link)
            .env("ARR_TEST_TARGET", &outside)
            .output().assert_value();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, &link).assert_value();
    let id = f.register(&f.root).await.assert_value().id;
    assert_eq!(
        error_code(f.read(&id, "junction/outside.txt", None).await),
        ErrorCode::PathOutsideProject
    );
    assert!(f
        .files(&id, None, None, 200)
        .await
        .assert_value()
        .items
        .is_empty());
}

#[tokio::test]
async fn hashes_raw_bytes_independently_of_preview() {
    let f = Fixture::new();
    let id = f.register(&f.root).await.assert_value().id;
    // Reference hashes calculated with Node's crypto module, not the Rust streaming implementation.
    let fixtures = [
        (
            "empty.txt",
            vec![],
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        ),
        (
            "crlf.txt",
            b"line one\r\nline two\r\n".to_vec(),
            "6612d9c94c2da8d2544e1188348fc7baf717ffff1bacde51929a166404a41ffc",
        ),
        (
            "bom [literal].txt",
            b"\xef\xbb\xbfa\r\n".to_vec(),
            "ea3948106c12d96eaf84d4bb8be214b194c3442acb99a3005251960b0ec2ba63",
        ),
        (
            "binary.dat",
            vec![0; 5 * 1024 * 1024],
            "c036cbb7553a909f8b8877d4461924307f27ecb66cff928eeeafd569c3887e29",
        ),
        (
            "large.txt",
            vec![b'x'; 50 * 1024 * 1024],
            "a27017450ed5f6ac334ffa9be401a5ae1f24465aac9b98a790d0eec6833599d9",
        ),
    ];
    for (name, bytes, sha) in fixtures {
        let path = f.root.join(name);
        fs::write(&path, &bytes).assert_value();
        let result = f.read(&id, name, Some(u64::MAX)).await.assert_value();
        assert_eq!(result.bytes, bytes.len() as u64);
        assert_eq!(result.sha256, sha);
        assert!(!result.utf8_lossy);
        match name {
            "binary.dat" => {
                assert_eq!(result.kind, ArtifactKind::Binary);
                assert!(result.content.is_none());
                assert!(result.encoding.is_none());
                assert!(!result.truncated);
                let small = f.read(&id, name, Some(1)).await.assert_value();
                assert!(!small.truncated);
                assert_eq!(small.sha256, sha);
            }
            "large.txt" => {
                assert_eq!(result.kind, ArtifactKind::Text);
                assert!(result.truncated);
                assert_eq!(
                    result.content.assert_value().len() as u64,
                    ARTIFACT_TEXT_PREVIEW_MAX
                );
            }
            _ => {
                assert_eq!(result.kind, ArtifactKind::Text);
                assert_eq!(result.encoding, Some(ArtifactEncoding::Utf8));
                assert!(!result.truncated);
                let display = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes);
                assert_eq!(result.content.assert_value().as_bytes(), display);
            }
        }
        #[cfg(windows)]
        if name == "bom [literal].txt" || name == "large.txt" {
            assert_eq!(powershell_hash(&path), result.sha256);
        }
    }
}

#[cfg(windows)]
fn powershell_hash(path: &Path) -> String {
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/hash-check.ps1");
    let output = std::process::Command::new("powershell")
        .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])
        .arg(dunce::canonicalize(script).assert_value())
        .arg("-Path")
        .arg(path)
        .output()
        .assert_value();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout)
        .assert_value()
        .trim()
        .to_owned()
}

#[tokio::test]
async fn text_truncation_distinguishes_partial_characters_from_malformed_utf8() {
    let f = Fixture::new();
    let id = f.register(&f.root).await.assert_value().id;
    let name = "notes.txt";
    for (data, cap, content, lossy, truncated) in [
        (b"a\xf0\x9f\x8e\xb5b".as_slice(), 4, "a", false, true),
        (b"a\xe4\xb8\xadb", 4, "a\u{4e2d}", false, true),
        (b"\xff\xe4\xb8\xadb", 2, "\u{fffd}", true, true),
        (b"a\xe4b", 2, "a\u{fffd}", true, true),
        (b"a\xe4\xb8", 2, "a\u{fffd}", true, true),
        (b"a\xe4\xb8", 3, "a\u{fffd}", true, false),
        (b"\xef\xbb\xbfb", 2, "", false, true),
    ] {
        fs::write(f.root.join(name), data).assert_value();
        let expected = f.read(&id, name, None).await.assert_value();
        let preview = f.read(&id, name, Some(cap)).await.assert_value();
        assert_eq!(preview.sha256, expected.sha256);
        assert_eq!(preview.content.as_deref(), Some(content));
        assert_eq!(preview.truncated, truncated);
        assert_eq!(preview.utf8_lossy, lossy);
    }
}

#[tokio::test]
async fn nul_sniff_is_independent_of_preview_limit_and_stops_at_eight_kib() {
    let f = Fixture::new();
    let id = f.register(&f.root).await.assert_value().id;
    let mut data = vec![b'x'; 8 * 1024 + 1];
    for (index, kind) in [(8191, ArtifactKind::Binary), (8192, ArtifactKind::Text)] {
        data[index] = 0;
        fs::write(f.root.join("notes.txt"), &data).assert_value();
        let result = f.read(&id, "notes.txt", Some(1)).await.assert_value();
        assert_eq!(result.kind, kind);
        data[index] = b'x';
    }
}

#[tokio::test]
async fn only_complete_images_are_inlined_and_image_mime_overrides_nul_sniff() {
    let f = Fixture::new();
    let id = f.register(&f.root).await.assert_value().id;
    let mut png = include_bytes!("../icons/32x32.png").to_vec();
    png.resize(ARTIFACT_IMAGE_INLINE_MAX as usize, 0);
    let file = f.root.join("test.png");
    fs::write(&file, &png).assert_value();
    let inline = f.read(&id, "test.png", None).await.assert_value();
    assert_eq!(inline.kind, ArtifactKind::Image);
    assert_eq!(inline.mime, "image/png");
    assert_eq!(inline.encoding, Some(ArtifactEncoding::Base64));
    assert!(!inline.truncated);
    assert_eq!(
        STANDARD
            .decode(inline.content.assert_value())
            .assert_value(),
        png
    );
    let capped = f
        .read(&id, "test.png", Some(ARTIFACT_IMAGE_INLINE_MAX - 1))
        .await
        .assert_value();
    assert_eq!(capped.sha256, inline.sha256);
    assert!(capped.truncated && capped.content.is_none() && capped.encoding.is_none());

    png.push(0xff);
    fs::write(&file, &png).assert_value();
    let oversized = f.read(&id, "test.png", Some(u64::MAX)).await.assert_value();
    assert_eq!(oversized.bytes, ARTIFACT_IMAGE_INLINE_MAX + 1);
    assert!(oversized.truncated && oversized.content.is_none() && oversized.encoding.is_none());
    assert_ne!(oversized.sha256, inline.sha256);
    #[cfg(windows)]
    assert_eq!(powershell_hash(&file), oversized.sha256);

    for (name, contents) in [
        (
            "preview.ico",
            include_bytes!("../icons/icon.ico").as_slice(),
        ),
        (
            "preview.svg",
            b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>".as_slice(),
        ),
    ] {
        fs::write(f.root.join(name), contents).assert_value();
        let image = f.read(&id, name, None).await.assert_value();
        assert_eq!(image.kind, ArtifactKind::Image);
        assert_eq!(image.encoding, Some(ArtifactEncoding::Base64));
        assert_eq!(
            STANDARD.decode(image.content.assert_value()).assert_value(),
            contents
        );
    }
}
