mod zip;

use std::{
    fmt::Write as _,
    fs::{self, File, OpenOptions},
    io::BufWriter,
    path::{Component, Path, PathBuf},
};

use arr_types::redact::Redactor;
use serde::Serialize;
use serde_json::json;

use crate::{
    aliases::model::EnvStrip,
    error::{AppError, ErrorCode},
    ipc::dto::{OrchExportReq, OrchExportRes},
    paths::{plain_path, within},
    storage::{replay::Replay, repo::audit_logs::AuditEntry, Storage},
};

use self::zip::{io_error, json_error, FileMeta, Zip};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Manifest<'a> {
    run_id: &'a str,
    version: u32,
    exported_at_utc_ms: i64,
    files: Vec<FileMeta>,
}

pub async fn bundle(
    storage: &Storage,
    data_dir: PathBuf,
    strip: EnvStrip,
    req: OrchExportReq,
) -> Result<OrchExportRes, AppError> {
    let run_id = req.run_id;
    let result = storage
        .with_replay(run_id.clone(), move |replay| {
            let path = checked_path(
                Path::new(&req.output_path),
                &data_dir,
                Path::new(&replay.project_root),
            )?;
            let strip = strip.effective();
            write_replay(
                path,
                &replay,
                &Redactor::from_env(|name| strip.matches(name)),
            )
        })
        .await?;
    storage
        .append_audit_log(AuditEntry {
            actor: "user".into(),
            action: "orch_export_bundle".into(),
            subject_type: Some("run".into()),
            subject_id: Some(run_id),
            payload: Some(json!({"bytes": result.bytes, "filesCount": result.files_count})),
        })
        .await?;
    Ok(result)
}

fn write_replay(
    path: PathBuf,
    replay: &Replay<'_>,
    redact: &Redactor,
) -> Result<OrchExportRes, AppError> {
    let (file, mut created) = Output::create(path)?;
    let mut zip = Zip::new(BufWriter::new(&file));
    let mut files = vec![
        zip.entry("summary.md", |out| {
            out.write_all(redact.text(&summary(replay)).as_bytes())
                .map_err(io_error)
        })?,
        write_json(&mut zip, "decisions.json", &replay.decisions, redact)?,
        write_json(&mut zip, "board_snapshot.json", &replay.board, redact)?,
        write_json(&mut zip, "audit_logs.json", &replay.audit, redact)?,
    ];
    if replay.run.workflow_template.is_some() {
        files.push(write_json(
            &mut zip,
            "workflow.json",
            &json!({"run": replay.run, "diffsByStepId": replay.workflow_diffs}),
            redact,
        )?);
    }
    for id in &replay.spans {
        if !uuid::Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == *id) {
            return Err(AppError::new(
                ErrorCode::DbError,
                "Invalid span ID in replay",
            ));
        }
        let mut private_key = false;
        files.push(zip.entry(&format!("transcripts/{id}.jsonl"), |out| {
            replay.each_line(id, |mut line| {
                line.line = redact.stream_text(&line.line, &mut private_key);
                line.stream = redact.text(&line.stream);
                serde_json::to_writer(&mut *out, &line).map_err(json_error)?;
                out.write_all(b"\n").map_err(io_error)
            })
        })?);
    }
    // The manifest describes the other entries; it cannot hash itself.
    let files_count = files.len() as u32 + 1;
    let manifest = Manifest {
        run_id: &replay.run.id,
        version: 1,
        exported_at_utc_ms: replay.at,
        files,
    };
    let manifest = write_json(&mut zip, "manifest.json", &manifest, redact)?;
    let bytes = zip.finish()?;
    file.sync_all().map_err(io_error)?;
    drop(file);
    created.complete = true;
    Ok(OrchExportRes {
        output_path: created.path.to_string_lossy().into_owned(),
        bytes,
        files_count,
        manifest_sha256: manifest.sha256,
    })
}

fn write_json<W: std::io::Write + std::io::Seek>(
    zip: &mut Zip<W>,
    path: &str,
    value: &impl Serialize,
    redact: &Redactor,
) -> Result<FileMeta, AppError> {
    let mut value = serde_json::to_value(value).map_err(json_error)?;
    redact.value(&mut value);
    zip.entry(path, |out| {
        serde_json::to_writer_pretty(out, &value).map_err(json_error)
    })
}

fn summary(replay: &Replay<'_>) -> String {
    let run = &replay.run;
    let mut text = format!("# Orchestration replay\n\n- Run: `{}`\n- Project: `{}`\n- Session: `{}`\n- State: `{:?}`\n- Mode: `{:?}` / `{:?}`\n- Created (UTC ms): {}\n- Last updated (UTC ms): {}\n- Ended (UTC ms): {}\n- Alias revision: `{}`\n\n## Route\n\n",
        run.id, run.project_id, run.session_id, run.state, run.mode, run.execution, run.created_at, run.updated_at,
        run.ended_at.map_or_else(|| "Still active".into(), |at| at.to_string()), run.aliases_revision);
    if let Some(error) = &run.error_message {
        let _ = writeln!(text, "- Run error: {error}");
    }
    for route in &run.route {
        let _ = writeln!(
            text,
            "- {:?}: `{}` ({:?}, node `{}`)",
            route.role, route.alias, route.effort, route.node
        );
    }
    text.push_str("\n## Task cards\n\n");
    for card in &run.task_cards {
        let _ = writeln!(text, "### {}: {}\n\n{}\n\n- Revision: {}\n- State: `{:?}`\n- Write scope: {}\n- Acceptance: {}\n",
            card.card_key, card.title, card.goal, card.revision, card.exec_state,
            card.write_scope.join(", "), card.acceptance.join("; "));
    }
    text.push_str("## Review verdicts\n\n");
    for review in &run.reviews {
        let _ = writeln!(
            text,
            "- {:?} round {} ({:?}): {}",
            review.gate,
            review.round,
            review.reviewer_role,
            review
                .verdict
                .map_or_else(|| "Pending".into(), |verdict| format!("{verdict:?}"))
        );
    }
    text.push_str("\n## Final reply\n\n");
    text.push_str(
        replay
            .reply
            .as_deref()
            .unwrap_or("No final reply recorded."),
    );
    text.push('\n');
    text
}

fn checked_path(path: &Path, data_dir: &Path, project_root: &Path) -> Result<PathBuf, AppError> {
    let invalid = || {
        AppError::new(
            ErrorCode::InvalidArgument,
            "请选择应用数据与项目目录之外的绝对 .zip 路径；父目录须已存在且不能通过链接访问。",
        )
    };
    if !path.is_absolute()
        || path.components().any(|c| matches!(c, Component::ParentDir))
        || !path
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("zip"))
    {
        return Err(invalid());
    }
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(invalid)?;
    if name.contains([':', '*', '?', '"', '<', '>', '|']) || name.chars().any(char::is_control) {
        return Err(invalid());
    }
    let parent = path.parent().ok_or_else(invalid)?;
    let canonical = dunce::canonicalize(parent).map_err(|_| invalid())?;
    if !canonical.is_dir() || parent.ancestors().any(|p| !plain_path(p)) {
        return Err(invalid());
    }
    for root in [data_dir, project_root] {
        let resolved = dunce::canonicalize(root).unwrap_or_else(|_| root.to_owned());
        if within(&canonical, &resolved) {
            return Err(invalid());
        }
    }
    Ok(canonical.join(name))
}

struct Output {
    path: PathBuf,
    complete: bool,
}

impl Output {
    fn create(path: PathBuf) -> Result<(File, Self), AppError> {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let file = options.open(&path).map_err(|err| {
            if err.kind() == std::io::ErrorKind::AlreadyExists {
                AppError::new(
                    ErrorCode::InvalidArgument,
                    "导出文件已存在；请选择新文件名。",
                )
            } else {
                io_error(err)
            }
        })?;
        Ok((
            file,
            Self {
                path,
                complete: false,
            },
        ))
    }
}

impl Drop for Output {
    fn drop(&mut self) {
        if !self.complete
            && plain_path(&self.path)
            && self
                .path
                .parent()
                .is_some_and(|p| dunce::canonicalize(p).is_ok_and(|canonical| canonical == p))
        {
            let _ = fs::remove_file(&self.path);
        }
    }
}
