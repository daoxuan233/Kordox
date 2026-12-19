//! Local, opt-in consumer of the orchestration emitter. Never runs on the
//! scheduler's write path; the committed event stream is the source of truth.
use std::{
    collections::BTreeSet,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::Arc,
};

use arr_kernel::{
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ipc::dto::{OrchestrationRunView, OrchestrationState},
    paths::is_link_or_reparse,
    storage::{
        repo::{approval_audit::AuditEntry, rollout_traces::RolloutTrace},
        Storage,
    },
};
use kordox_eval::{self as eval, Driver, Header, RecordingPolicy, RedactionKey, Template, Trace};
use serde_json::{json, Value};
use tokio::{sync::Mutex, task::spawn_blocking};

const PAGE: usize = 64;

#[derive(Clone)]
pub struct TraceRecorder {
    storage: Storage,
    data: PathBuf,
    // Serialize publication with opt-out, including duplicate terminal updates.
    publish: Arc<Mutex<()>>,
}

fn missing() -> AppError {
    AppError::new(ErrorCode::NotFound, "Rollout trace not found")
}

fn invalid() -> AppError {
    AppError::new(ErrorCode::ConfigInvalid, "Invalid rollout trace")
}

fn terminal(state: OrchestrationState) -> bool {
    matches!(
        state,
        OrchestrationState::Completed | OrchestrationState::Failed | OrchestrationState::Cancelled
    )
}

fn filename(id: &str) -> Result<String, AppError> {
    let uuid = uuid::Uuid::parse_str(id).map_err(|_| missing())?;
    if uuid.to_string() != id {
        return Err(missing());
    }
    Ok(format!("{id}.jsonl"))
}

impl TraceRecorder {
    pub fn new(storage: Storage, data: PathBuf) -> Self {
        Self {
            storage,
            data,
            publish: Arc::default(),
        }
    }

    pub fn on_update(&self, view: &OrchestrationRunView) {
        if terminal(view.state) {
            let recorder = self.clone();
            let project = view.project_id.clone();
            let run = view.id.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(error) = recorder.record_run(&project, &run).await {
                    tracing::warn!(code = ?error.code, "Could not record local rollout trace");
                }
            });
        }
    }

    pub async fn enabled(&self, project: &str) -> Result<bool, AppError> {
        self.storage.trace_record_enabled_get(project).await
    }

    pub async fn set_enabled(&self, project: &str, enabled: bool) -> Result<bool, AppError> {
        let _guard = self.publish.lock().await;
        self.storage
            .trace_record_enabled_set(project, enabled)
            .await
    }

    pub async fn inspect(&self, project: &str, run: &str) -> Result<String, AppError> {
        let _guard = self.publish.lock().await;
        if !self.enabled(project).await? {
            return Err(missing());
        }
        let name = filename(run)?;
        let view = self.storage.get_run_view(run).await?;
        if view.project_id != project || !terminal(view.state) {
            return Err(missing());
        }
        let data = self.data.clone();
        spawn_blocking(move || {
            let dir = trace_dir(&data, false).map_err(|_| missing())?;
            let bytes = read_trace(&dir.join(name)).map_err(|_| missing())?;
            let text = String::from_utf8(bytes).map_err(|_| invalid())?;
            // validate checks both raw lines (self_check) and decoded JSON strings.
            let mut trace = eval::validate(text.as_bytes()).map_err(|_| invalid())?;
            if trace.header.redaction != eval::REDACTION_VERSION {
                return Err(invalid());
            }
            check_run(&trace.records, &view)?;
            for row in &mut trace.records {
                identifiers(row, true, 0)?;
            }
            Ok(text)
        })
        .await
        .map_err(|_| invalid())?
    }

    pub async fn record_run(&self, project: &str, run: &str) -> Result<(), AppError> {
        if !self.enabled(project).await? {
            return Ok(());
        }
        let name = filename(run)?;
        let view = self.storage.get_run_view(run).await?;
        if view.project_id != project || !terminal(view.state) {
            return Ok(());
        }
        let trace = self.trace(&view).await?;
        let _guard = self.publish.lock().await;
        // An opt-out during paging must take effect before any filesystem access.
        if !self.enabled(project).await? {
            return Ok(());
        }
        let data = self.data.clone();
        let outcome = spawn_blocking(move || publish(&data, &name, &trace))
            .await
            .map_err(|_| invalid())?;
        let (path, bytes) = match outcome {
            Ok(None) => return Ok(()),
            Ok(Some(file)) => file,
            Err(eval::Error::Rejected(hit)) => {
                self.storage
                    .append_approval_audit(AuditEntry {
                        action: "trace.rejected".into(),
                        target_id: run.to_owned(),
                        tier: "t0".into(),
                        actor_kind: "system".into(),
                        actor_device_id: None,
                        channel: "system".into(),
                        webauthn_used: false,
                        request_id: None,
                        outcome: "rejected".into(),
                        detail: json!({"ruleId":hit.rule_id}),
                        occurred_at: now_utc_ms(),
                    })
                    .await?;
                return Err(invalid());
            }
            Err(_) => return Err(invalid()),
        };
        let index = RolloutTrace {
            id: run.to_owned(),
            run_id: Some(run.to_owned()),
            format_version: 1,
            redaction_version: eval::REDACTION_VERSION.into(),
            sha256: eval::sha256(&bytes),
            bytes: bytes.len() as i64,
            created_at: view.created_at,
        };
        if let Err(error) = self.storage.insert_rollout_trace(index).await {
            let _ = tokio::fs::remove_file(path).await;
            return Err(error);
        }
        Ok(())
    }

    async fn trace(&self, view: &OrchestrationRunView) -> Result<Trace, AppError> {
        let mut records = Vec::new();
        let mut after = 0;
        let mut bytes = 0;
        loop {
            let events = self.storage.events_since(&view.id, after, PAGE).await?;
            let last = events.len() < PAGE;
            for mut event in events {
                after = event.seq;
                // A decision receipt duplicates the entire run view, including
                // local routing metadata. Replay only needs the actual choice.
                if event.kind != "run.started" {
                    if let Some(fields) = event.payload.as_object_mut() {
                        fields.remove("receipt");
                    }
                }
                identifiers(&mut event.payload, false, 0)?;
                let row = json!({"t":"event", "seq":event.seq, "kind":event.kind,
                    "schemaVersion":event.schema_version, "payload":event.payload});
                bytes += row.to_string().len() + 1;
                if bytes > eval::MAX_TRACE_BYTES {
                    return Err(AppError::new(
                        ErrorCode::FileTooLarge,
                        "Rollout trace exceeds limit",
                    ));
                }
                records.push(row);
            }
            if last {
                break;
            }
        }
        check_run(&records, view)?;
        let start = &records[0]["payload"];
        let template = if let Some(template) = start.get("template") {
            serde_json::from_value(template.clone()).map_err(|_| invalid())?
        } else {
            // Storage-created standard runs predate the structured start plan.
            Template {
                id: start["templateId"].as_str().ok_or_else(invalid)?.into(),
                sha256: start["templateDigest"].as_str().ok_or_else(invalid)?.into(),
                builtin: view.workflow_id.is_none(),
            }
        };
        let drivers = view
            .route
            .iter()
            .filter_map(|route| route.seat.as_ref())
            .map(|seat| seat.executable_id.clone())
            .collect::<BTreeSet<_>>();
        let aliases = view
            .route
            .iter()
            .map(|route| route.alias.clone())
            .collect::<BTreeSet<_>>();
        let header = Header {
            format: eval::FORMAT.into(),
            redaction: eval::REDACTION_VERSION,
            kordox: env!("CARGO_PKG_VERSION").into(),
            template,
            engine: start["engine"].as_str().ok_or_else(invalid)?.into(),
            // DriverSpec v1 is the admitted driver contract, not the version
            // of a locally installed CLI (which can change after dispatch).
            drivers: drivers
                .into_iter()
                .map(|id| Driver {
                    id,
                    version: "1".into(),
                })
                .collect(),
            model_aliases: aliases.into_iter().collect(),
            created_at: view.created_at.try_into().map_err(|_| invalid())?,
            synthetic: false,
        };
        Ok(Trace { header, records })
    }
}

fn check_run(rows: &[Value], view: &OrchestrationRunView) -> Result<(), AppError> {
    let start = rows.first().ok_or_else(missing)?;
    if start["kind"] != "run.started" || start["payload"]["receipt"]["runId"] != view.id {
        return Err(missing());
    }
    let mut finished = false;
    for (i, row) in rows.iter().enumerate() {
        if row["t"] != "event" || row["seq"] != i + 1 || (i > 0 && row["kind"] == "run.started") {
            return Err(invalid());
        }
        if row["kind"] == "run.finished" {
            if finished || row["payload"]["state"] != json!(view.state) {
                return Err(invalid());
            }
            finished = true;
        }
    }
    if !finished {
        return Err(invalid());
    }
    Ok(())
}

// Eval HMACs account, device and quota identifiers. Strip local-only fields it
// doesn't know about, including inside JSON-valued strings. On inspection,
// reject rather than returning an edited version of an untrusted file.
fn identifiers(value: &mut Value, inspecting: bool, depth: usize) -> Result<(), AppError> {
    if depth >= 128 {
        return Err(invalid());
    }
    match value {
        Value::Object(fields) => {
            let count = fields.len();
            fields.retain(|name, _| {
                let key = name.replace(['_', '-'], "").to_ascii_lowercase();
                if key.ends_with("deviceid") {
                    return key == "deviceid"; // Only this spelling is HMACed by eval.
                }
                !matches!(
                    key.as_str(),
                    "account"
                        | "accountlabel"
                        | "accountname"
                        | "salt"
                        | "installsalt"
                        | "installationsalt"
                        | "sessionref"
                        | "statedir"
                        | "execnode"
                )
            });
            if inspecting && fields.len() != count {
                return Err(invalid());
            }
            for (name, item) in fields {
                if inspecting && !item.is_null() {
                    let tag = match name.replace(['_', '-'], "").to_ascii_lowercase().as_str() {
                        "email" | "accountemail" | "accountid" => Some("acct:"),
                        "device" | "deviceid" => Some("dev:"),
                        "scope" | "scopekey" | "quotascope" | "quotascopekey" => Some("scope:"),
                        _ => None,
                    };
                    if let Some(tag) = tag {
                        let alias = item
                            .as_str()
                            .and_then(|s| s.strip_prefix(tag))
                            .ok_or_else(invalid)?;
                        if alias.len() != 24 || !alias.bytes().all(|b| b.is_ascii_hexdigit()) {
                            return Err(invalid());
                        }
                    }
                }
                identifiers(item, inspecting, depth + 1)?;
            }
        }
        Value::Array(items) => {
            for item in items {
                identifiers(item, inspecting, depth + 1)?;
            }
        }
        Value::String(text) if text.trim_start().starts_with(['{', '[']) => {
            if let Ok(mut nested) = serde_json::from_str::<Value>(text) {
                identifiers(&mut nested, inspecting, depth + 1)?;
                if !inspecting {
                    *text = nested.to_string();
                }
            }
        }
        _ => {}
    }
    Ok(())
}

fn plain(path: &Path) -> io::Result<fs::Metadata> {
    let meta = fs::symlink_metadata(path)?;
    if is_link_or_reparse(&meta) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(meta)
}

fn trace_dir(data: &Path, create: bool) -> io::Result<PathBuf> {
    plain(data)?;
    let dir = dunce::canonicalize(data)?.join("traces");
    if create {
        match fs::create_dir(&dir) {
            Err(err) if err.kind() != io::ErrorKind::AlreadyExists => return Err(err),
            _ => {}
        }
    }
    if !plain(&dir)?.is_dir() || dunce::canonicalize(&dir)? != dir {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(dir)
}

fn open_plain(path: &Path) -> io::Result<File> {
    let meta = plain(path)?;
    if !meta.is_file() || dunce::canonicalize(path)? != path {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let file = options.open(path)?;
    let opened = file.metadata()?;
    if !opened.is_file() || is_link_or_reparse(&opened) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if opened.nlink() != 1 || (opened.dev(), opened.ino()) != (meta.dev(), meta.ino()) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
    }
    Ok(file)
}

fn read_trace(path: &Path) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    open_plain(path)?
        .take(eval::MAX_TRACE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)?;
    Ok(bytes)
}

fn installation_key(path: &Path) -> io::Result<RedactionKey> {
    // Outside the traces tree, under the application's per-user data directory.
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut salt = [0; 32];
    match options.open(path) {
        Ok(mut file) => {
            salt = arr_cnp::crypto::random().map_err(|_| io::ErrorKind::Other)?;
            file.write_all(&salt)?;
            file.sync_all()?;
        }
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
            let mut file = open_plain(path)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if file.metadata()?.permissions().mode() & 0o077 != 0 {
                    return Err(io::ErrorKind::PermissionDenied.into());
                }
            }
            if file.metadata()?.len() != 32 {
                return Err(io::ErrorKind::InvalidData.into());
            }
            file.read_exact(&mut salt)?;
        }
        Err(err) => return Err(err),
    }
    let key = RedactionKey::new(&salt);
    salt.fill(0);
    std::hint::black_box(&mut salt);
    Ok(key)
}

fn publish(
    data: &Path,
    name: &str,
    trace: &Trace,
) -> Result<Option<(PathBuf, Vec<u8>)>, eval::Error> {
    let target = |_| eval::Error::InvalidTarget;
    let dir = trace_dir(data, true).map_err(target)?;
    let path = dir.join(name);
    match plain(&path) {
        Ok(meta) if meta.is_file() => return Ok(None),
        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
        _ => return Err(eval::Error::InvalidTarget),
    }
    let key = installation_key(
        &dir.parent()
            .ok_or(eval::Error::InvalidTarget)?
            .join(".trace-salt"),
    )
    .map_err(target)?;
    // Eval redacts and validates in memory before creating its synced temp
    // file and atomically persisting it. Only hash the published bytes.
    eval::record(
        RecordingPolicy {
            enabled_for_project: true,
        },
        &key,
        &dir,
        name,
        trace,
        |_| {},
    )?;
    let bytes = read_trace(&path).map_err(target)?;
    Ok(Some((path, bytes)))
}
