use std::{
    collections::VecDeque,
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use arr_kernel_api::verify::{
    VerifyCheckOutcome, VerifyCheckStatus, VerifyError, VerifyInvocation, VerifyProfileSpec,
    MAX_VERIFY_CONFIG_BYTES, VERIFY_CONFIG_PATH,
};
use arr_types::{
    environment::EnvStrip, redact::Redactor, runner::contract::EnvPlan, types::TranscriptStream,
};
use sha2::{Digest, Sha256};
use tokio::sync::watch;

use crate::{
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ipc::dto::{OrchestrationRunView, TaskCardView},
    paths::{is_link_or_reparse, plain_path},
    runs::RunService,
    storage::{
        repo::{
            artifacts::Artifact,
            card_verifications::CardVerification,
            verify_profiles::{VerifyProfileSnapshot, VerifyProfileSource},
        },
        Storage,
    },
};

use super::{
    detect_verify_suggestions,
    log::{clip_redacted_verify_log, normalize_log, redact_verify_log, MIDDLE_OMITTED},
    validate_verify_profile, WhenChanged,
};

pub(crate) async fn freeze(
    db: &Storage,
    runs: &RunService,
    project: &str,
    root: PathBuf,
) -> Result<Option<(VerifyProfileSnapshot, VerifyProfileSpec)>, AppError> {
    let (root, file, suggestions) = tokio::task::spawn_blocking(move || {
        let file = baseline_file(&root)?;
        let suggestions = file.is_none().then(|| detect_verify_suggestions(&root));
        Ok::<_, AppError>((root, file, suggestions))
    })
    .await
    .map_err(|_| invalid("Could not inspect the verification baseline"))??;
    let Some(provider) = &runs.verifier else {
        if file.is_some() {
            return Err(AppError::new(
                ErrorCode::ExecutionModeForbidden,
                "Verification profile requires the gates module",
            ));
        }
        return Ok(None);
    };
    let (source, toml) = match file {
        Some(file) => (VerifyProfileSource::RepoFile, file),
        // An empty repository has no programs to resolve or admit.
        None if suggestions.as_ref().is_none_or(Vec::is_empty) => (
            VerifyProfileSource::Detected,
            "version = 1\n[defaults]\nmode = \"skip\"\n".into(),
        ),
        None => {
            let process = runs.verifier_process()?;
            let mut manifest = String::from("version = 1\n");
            for suggestion in suggestions.unwrap_or_default() {
                if arr_kernel_api::exec::resolve_verifier_program(process, &suggestion.run, &root)
                    .is_err()
                {
                    // Windows npm.cmd is never promoted into a runnable suggestion.
                    if suggestion.run[0] == "npm.exe" {
                        manifest.push_str(
                            "# npm.cmd is not supported; configure node.exe with npm-cli.js.\n",
                        );
                    }
                    continue;
                }
                let id = &suggestion.run[0];
                manifest.push_str(&format!(
                    "\n[[check]]\nid = \"{id}\"\nlevel = \"unit\"\nrun = [\"{id}\", \"test\"]\n"
                ));
            }
            if !manifest.contains("[[check]]") {
                manifest.push_str("[defaults]\nmode = \"skip\"\n");
            }
            (VerifyProfileSource::Detected, manifest)
        }
    };
    let spec = provider.parse_profile(&toml)?;
    validate_verify_profile(&spec)?;
    let snapshot = db
        .insert_verify_profile_snapshot(project, source, &toml)
        .await?;
    Ok(Some((snapshot, spec)))
}

fn baseline_file(root: &Path) -> Result<Option<String>, AppError> {
    let mut path = root.to_owned();
    let canonical = dunce::canonicalize(root)
        .map_err(|_| invalid("Verification project root is unavailable"))?;
    if !plain_path(root) || !crate::paths::within(&canonical, root) {
        return Err(invalid("Verification project root is not canonical"));
    }
    for part in VERIFY_CONFIG_PATH.split('/') {
        path.push(part);
        match fs::symlink_metadata(&path) {
            Ok(meta) if is_link_or_reparse(&meta) || !(meta.is_file() || meta.is_dir()) => {
                return Err(invalid(
                    "Verification config must not traverse links or special files",
                ));
            }
            Ok(_) => (),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(invalid("Could not inspect verification config")),
        }
    }
    let target =
        dunce::canonicalize(&path).map_err(|_| invalid("Could not resolve verification config"))?;
    if !target.is_file() || !crate::paths::within(&target, &canonical) {
        return Err(invalid(
            "Verification config must be a regular file inside the project",
        ));
    }
    let mut bytes = Vec::new();
    File::open(target)
        .and_then(|file| {
            file.take(MAX_VERIFY_CONFIG_BYTES as u64 + 1)
                .read_to_end(&mut bytes)
        })
        .map_err(|_| invalid("Could not read verification config"))?;
    if bytes.len() > MAX_VERIFY_CONFIG_BYTES || bytes.contains(&0) {
        return Err(invalid("Verification config is invalid or exceeds 64 KiB"));
    }
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|_| invalid("Verification config must be UTF-8"))
}

pub(crate) struct VerifyCardJob {
    pub card: TaskCardView,
    pub snapshot: VerifyProfileSnapshot,
    pub span: Option<String>,
    pub strip: EnvStrip,
    pub budget_secs: u64,
    pub cancel: watch::Receiver<bool>,
}

pub(crate) async fn run_card(
    db: &Storage,
    runs: &RunService,
    run: &OrchestrationRunView,
    job: VerifyCardJob,
) -> Result<Vec<CardVerification>, VerifyError> {
    let VerifyCardJob {
        card,
        snapshot,
        span,
        strip,
        budget_secs,
        mut cancel,
    } = job;
    check_cancelled(&cancel)?;
    if snapshot.project_id != run.project_id
        || run.verify_profile_id.as_ref() != Some(&snapshot.id)
        || snapshot.trusted_at.is_none()
    {
        return Err(AppError::new(
            ErrorCode::GuardForbidden,
            "Verification requires the trusted frozen profile",
        )
        .into());
    }
    let provider = runs
        .verifier
        .as_ref()
        .ok_or_else(|| invalid("Verifier provider is unavailable"))?;
    let (profile, needs) = provider.parse(&snapshot.config_toml)?;
    validate_verify_profile(&profile)?;
    let execution_span = match &span {
        Some(id) => db.get_span(id).await?.map(|span| span.view),
        None => None,
    };
    let weak = execution_span
        .as_ref()
        .and_then(|span| span.sandbox.as_ref())
        .is_some_and(|sandbox| sandbox["strength"] == "Weak");
    let source = runs.verification_worktree(db, run, &card).await?;
    let changed: Vec<_> = card
        .outputs
        .iter()
        .filter(|o| o.attempt == card.attempts)
        .map(|o| o.rel_path.clone())
        .collect();
    let round = card.verify_round.unwrap_or_default();
    let mut existing = db
        .card_verifications_for_round(&card.id, card.attempts, round)
        .await?;
    existing.retain(|result| {
        result.profile_id == snapshot.id && result.harvest_sha.as_ref() == Some(&source.sha)
    });
    let strip = strip.effective();
    let mut env = verification_env(&strip, &profile.defaults.env_passthrough);
    env.set
        .extend(runs.verification_git_env(profile.worktree.allow_repo_hooks)?);
    let redact = Redactor::from_env(|key| {
        strip.matches(key)
            || profile
                .defaults
                .env_passthrough
                .iter()
                .any(|name| name.eq_ignore_ascii_case(key))
    });
    let start = Instant::now();
    let mut results = Vec::with_capacity(profile.checks.len());
    for check in &profile.checks {
        check_cancelled(&cancel)?;
        if let Some(at) = existing.iter().position(|e| e.check_id == check.id) {
            let result = existing.swap_remove(at);
            if result.level != Some(check.level) || result.status == VerifyCheckStatus::Running {
                return Err(invalid("Invalid stored result for the frozen check").into());
            }
            results.push(result);
            continue;
        }
        let started_at = now_utc_ms();
        let check_start = Instant::now();
        let mut result = CardVerification {
            id: String::new(),
            task_card_id: card.id.clone(),
            attempt: card.attempts,
            round,
            profile_id: snapshot.id.clone(),
            harvest_sha: Some(source.sha.clone()),
            check_id: check.id.clone(),
            level: Some(check.level),
            status: VerifyCheckStatus::Skipped,
            exit_code: None,
            duration_ms: None,
            log_sha256: None,
            log_bytes: None,
            excerpt: None,
            full_artifact_id: None,
            started_at,
            ended_at: None,
        };
        if WhenChanged::compile(&check.when_changed)?.matches(&changed)? {
            let cap = Duration::from_secs(budget_secs).saturating_sub(start.elapsed());
            let timeout = Duration::from_secs(u64::from(
                check.timeout_secs.unwrap_or(profile.defaults.timeout_secs),
            ))
            .min(cap);
            let mut log = Archive::new(&runs.data_dir)?;
            if weak {
                log.write(TranscriptStream::Meta, b"weak_isolation: true\n")?;
            }
            if needs.package_sources.is_empty() {
                log.write(
                    TranscriptStream::Meta,
                    b"network: offline; no dependency prefetch\n",
                )?;
            }
            let outcome = if timeout.is_zero() {
                VerifyCheckOutcome {
                    status: VerifyCheckStatus::TimedOut,
                    exit_code: None,
                }
            } else if let Some(ticket) =
                super::remote::route(db, runs, &needs, execution_span.as_ref()).await?
            {
                let owner = serde_json::json!({
                    "runId":run.id, "cardId":card.id, "attempt":card.attempts,
                    "round":round, "checkId":check.id, "harvestSha":source.sha,
                });
                // The remote bundle is the frozen commit, not hydrated local
                // paths or credentials from the controller.
                let worktree = source.checkout(Default::default(), owner).await?;
                let result = super::remote::VerifyRemote {
                    ticket,
                    profile: &profile,
                    check: &check.id,
                    timeout,
                    harvest: &source.sha,
                    checkout: worktree.path(),
                }
                .execute(db, runs, &mut cancel)
                .await;
                worktree.close().await?;
                result?
            } else {
                // A check may write build state. Never let it change the input
                // seen by another check, whether this job is resumed or not.
                let process = runs.verifier_process()?;
                let owner = serde_json::json!({
                    "runId":run.id, "cardId":card.id, "attempt":card.attempts,
                    "round":round, "checkId":check.id, "harvestSha":source.sha,
                });
                let mut worktree = source.checkout(profile.worktree.hydrate, owner).await?;
                if *cancel.borrow() {
                    worktree.close().await?;
                    return Err(VerifyError::Cancelled);
                }
                worktree.begin_check();
                let request = VerifyInvocation {
                    check,
                    worktree: worktree.path(),
                    env: env.clone(),
                    timeout,
                    cancel: &mut cancel,
                };
                let outcome = super::VERIFIER_NEEDS
                    .scope(
                        needs.clone(),
                        provider.run_check_with_cleanup(process, request, &mut |line| {
                            log.write(line.stream, &line.bytes)
                        }),
                    )
                    .await;
                if let Err(VerifyError::Cleanup(error)) = outcome {
                    return Err(VerifyError::Cleanup(worktree.retained(error)));
                }
                worktree.close().await?;
                check_cancelled(&cancel)?;
                match outcome {
                    Ok(outcome) => outcome,
                    Err(VerifyError::Check(error)) => {
                        log.write(
                            TranscriptStream::Meta,
                            format!("Verification could not run: {}\n", error.message).as_bytes(),
                        )?;
                        VerifyCheckOutcome {
                            status: VerifyCheckStatus::Errored,
                            exit_code: None,
                        }
                    }
                    Err(error) => return Err(error),
                }
            };
            result.status = outcome.status;
            result.exit_code = outcome.exit_code;
            result.duration_ms =
                Some(u64::try_from(check_start.elapsed().as_millis()).unwrap_or(u64::MAX));
            let (artifact, excerpt) = log.finish(run, span.clone(), &card, &redact)?;
            let artifact = db.record_artifact(artifact).await?;
            result.log_sha256 = Some(artifact.artifact.sha256);
            result.log_bytes = Some(artifact.artifact.bytes);
            result.full_artifact_id = Some(artifact.id);
            result.excerpt = Some(excerpt);
        } else if weak {
            result.excerpt = Some("weak_isolation: true".into());
        }
        result.ended_at = Some(now_utc_ms().max(started_at));
        results.push(db.insert_card_verification(result).await?);
    }
    check_cancelled(&cancel)?;
    if let Some(result) = existing
        .into_iter()
        .find(|r| r.check_id == super::ast_grep::CHECK)
    {
        if result.status == VerifyCheckStatus::Running {
            return Err(invalid("Incomplete stored memory check").into());
        }
        results.push(result);
    } else {
        let check = super::ast_grep::CardCheck {
            run,
            card: &card,
            source: &source,
            changed,
            budget: Duration::from_secs(budget_secs).saturating_sub(start.elapsed()),
            cancel: &cancel,
        };
        results.extend(check.execute(db, runs).await?);
    }
    Ok(results)
}

fn check_cancelled(cancel: &watch::Receiver<bool>) -> Result<(), VerifyError> {
    if *cancel.borrow() {
        Err(VerifyError::Cancelled)
    } else {
        Ok(())
    }
}

pub(super) fn verification_env(strip: &EnvStrip, passthrough: &[String]) -> EnvPlan {
    const BASE: &[&str] = &[
        "PATH",
        "SYSTEMROOT",
        "WINDIR",
        "TEMP",
        "TMP",
        "TMPDIR",
        "HOME",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "LANG",
        "LC_ALL",
        "PATHEXT",
        "PROCESSOR_ARCHITECTURE",
        "NUMBER_OF_PROCESSORS",
    ];
    EnvPlan {
        inherit: false,
        remove: Vec::new(),
        set: std::env::vars_os()
            .filter_map(|(key, value)| {
                let key = key.into_string().ok()?;
                if key.to_ascii_uppercase().starts_with("GIT_")
                    || strip.matches(&key)
                    || !(BASE.iter().any(|k| key.eq_ignore_ascii_case(k))
                        || passthrough.iter().any(|k| key.eq_ignore_ascii_case(k)))
                {
                    return None;
                }
                Some((key, value.into_string().ok()?))
            })
            .collect(),
    }
}

struct Archive {
    file: tempfile::NamedTempFile,
    hash: Sha256,
    bytes: u64,
    streams: [LogWindow; 3],
}

#[derive(Default)]
struct LogWindow {
    head: Vec<u8>,
    tail: VecDeque<u8>,
    tail_starts_line: bool,
    pem_prefix: usize,
    structured: bool,
    saw_newline: bool,
    quote_in_gap: bool,
    assignment_delimiters: usize,
    utf8_remaining: u8,
    utf8_c2: bool,
    truncated: bool,
}

const LOG_HEAD_BYTES: usize = 256 * 1024;
const LOG_TAIL_BYTES: usize = 512 * 1024;
const PEM_START: &[u8] = b"-----BEGIN ";

impl Archive {
    fn new(data: &Path) -> Result<Self, AppError> {
        let dir = data.join("verifier-logs");
        if !plain_path(data) {
            return Err(invalid(
                "Verification archive base is not a regular directory",
            ));
        }
        fs::create_dir_all(&dir).map_err(archive_error)?;
        if !plain_path(&dir) {
            return Err(invalid(
                "Verification archive directory is not a regular directory",
            ));
        }
        Ok(Self {
            file: tempfile::NamedTempFile::new_in(dir).map_err(archive_error)?,
            hash: Sha256::new(),
            bytes: 0,
            streams: Default::default(),
        })
    }

    fn write(&mut self, stream: TranscriptStream, bytes: &[u8]) -> Result<(), AppError> {
        self.file.write_all(bytes).map_err(archive_error)?;
        self.hash.update(bytes);
        self.bytes += bytes.len() as u64;
        let index = match stream {
            TranscriptStream::Stdout => 0,
            TranscriptStream::Stderr => 1,
            TranscriptStream::Meta => 2,
        };
        self.streams[index].push(bytes);
        Ok(())
    }

    fn preview(&mut self, redact: &Redactor) -> String {
        let mut preview = String::new();
        // Keep the full artifact byte-exact; only redacted text can cross
        // pipe boundaries into the excerpt.
        for stream in &mut self.streams {
            let text = stream.preview(redact);
            if !text.is_empty() {
                if !preview.is_empty() && !preview.ends_with('\n') {
                    preview.push('\n');
                }
                preview.push_str(&text);
            }
        }
        preview
    }

    fn finish(
        mut self,
        run: &OrchestrationRunView,
        span: Option<String>,
        card: &TaskCardView,
        redact: &Redactor,
    ) -> Result<(Artifact, String), AppError> {
        let text = self.preview(redact);
        let files: Vec<_> = card
            .outputs
            .iter()
            .filter(|o| o.attempt == card.attempts && o.in_scope)
            .filter(|o| {
                text.match_indices(&o.rel_path).any(|(at, path)| {
                    let suffix = &text[at + path.len()..];
                    suffix
                        .strip_prefix(':')
                        .is_some_and(|s| s.starts_with(|ch: char| ch.is_ascii_digit()))
                })
            })
            .map(|o| o.rel_path.clone())
            .collect();
        let excerpt = clip_redacted_verify_log(&text, &files, redact).excerpt;
        let name = format!("{}.log", crate::ids::new_id());
        let path = self.file.path().with_file_name(&name);
        self.file.as_file().sync_all().map_err(archive_error)?;
        self.file
            .persist_noclobber(path)
            .map_err(|e| archive_error(e.error))?;
        Ok((
            Artifact {
                project_id: run.project_id.clone(),
                session_id: Some(run.session_id.clone()),
                span_id: span,
                rel_path: format!("verifier-logs/{name}"),
                kind: "verify_log".into(),
                sha256: hex::encode(self.hash.finalize()),
                bytes: self.bytes,
                observed_at: now_utc_ms(),
            },
            excerpt,
        ))
    }
}

impl LogWindow {
    fn push(&mut self, bytes: &[u8]) {
        // Don't expose a value tail whose JSON/PEM context may have fallen
        // into the gap, including context disguised by terminal sequences.
        for &byte in bytes {
            self.saw_newline |= byte == b'\n';
            self.assignment_delimiters = self
                .assignment_delimiters
                .saturating_add(usize::from(matches!(byte, b'=' | b':')));
            let c1 = matches!(byte, 0x90..=0x9f);
            if self.utf8_remaining != 0 && byte & 0xc0 == 0x80 {
                self.structured |= c1 && self.utf8_c2;
                self.utf8_remaining -= 1;
            } else {
                self.structured |= c1 || matches!(byte, b'{' | b'[' | b'\x1b');
                self.utf8_c2 = byte == 0xc2;
                self.utf8_remaining = match byte {
                    0xc2..=0xdf => 1,
                    0xe0..=0xef => 2,
                    0xf0..=0xf4 => 3,
                    _ => 0,
                };
            }
            if self.pem_prefix < PEM_START.len() && !matches!(byte, 0..=8 | 11..=31 | 127) {
                if byte == PEM_START[self.pem_prefix] {
                    self.pem_prefix += 1;
                } else if byte == b'-' {
                    self.pem_prefix = if self.pem_prefix == 5 { 5 } else { 1 };
                } else {
                    self.pem_prefix = 0;
                }
            }
        }
        let (head, rest) = bytes.split_at(bytes.len().min(LOG_HEAD_BYTES - self.head.len()));
        self.head.extend_from_slice(head);
        let discarded = rest.len().saturating_sub(LOG_TAIL_BYTES);
        if discarded > 0 {
            self.tail_starts_line = rest[discarded - 1] == b'\n';
        }
        let (omitted, rest) = rest.split_at(discarded);
        let evict = (self.tail.len() + rest.len()).saturating_sub(LOG_TAIL_BYTES);
        self.truncated |= discarded != 0 || evict != 0;
        if discarded == 0 && evict > 0 {
            self.tail_starts_line = self.tail[evict - 1] == b'\n';
        }
        let quote = |byte| matches!(byte, b'\'' | b'"');
        self.quote_in_gap |=
            self.tail.drain(..evict).any(quote) || omitted.iter().copied().any(quote);
        self.tail.extend(rest);
    }

    fn preview(&mut self, redact: &Redactor) -> String {
        let mut head = std::mem::take(&mut self.head);
        if !self.truncated {
            head.extend(self.tail.drain(..));
            return redact_verify_log(&head, redact);
        }
        let structured = self.structured || self.pem_prefix == PEM_START.len();
        // A key or separator in the omitted part could turn the retained
        // tail into an unlabelled value. Only keep fragments of plain text.
        let mut retain_fragments = !structured
            && !self.saw_newline
            && !self.quote_in_gap
            && self.assignment_delimiters
                == head.iter().filter(|&&b| matches!(b, b'=' | b':')).count()
            && plain_head(&normalize_log(&head));
        if retain_fragments {
            let last = head
                .iter()
                .rposition(|&byte| byte & 0xc0 != 0x80)
                .unwrap_or(0);
            if std::str::from_utf8(&head[last..]).is_err() {
                head.truncate(last);
            }
            while self.tail.front().is_some_and(|byte| byte & 0xc0 == 0x80) {
                self.tail.pop_front();
            }
            // Whitespace is not a safe restart: "Bearer" and its argument can
            // straddle it. Require a visible break in credential syntax at
            // both cuts; otherwise omit the partial record altogether.
            let boundary = |ch| redact.is_plain_fragment_boundary(ch);
            retain_fragments = std::str::from_utf8(&head)
                .ok()
                .and_then(|s| s.chars().next_back())
                .is_some_and(boundary)
                && std::str::from_utf8(self.tail.make_contiguous())
                    .ok()
                    .and_then(|s| s.chars().next())
                    .is_some_and(boundary);
        }
        if !retain_fragments {
            // Do not pass a record fragment to the redactor without its key.
            head.truncate(
                head.iter()
                    .rposition(|&byte| byte == b'\n')
                    .map_or(0, |i| i + 1),
            );
        }
        let mut preview = redact_verify_log(&head, redact);
        if !preview.is_empty() && !preview.ends_with('\n') {
            preview.push('\n');
        }
        preview.push_str(MIDDLE_OMITTED);
        preview.push('\n');
        if !structured {
            if !retain_fragments && !self.tail_starts_line {
                let start = self
                    .tail
                    .iter()
                    .position(|&byte| byte == b'\n')
                    .map_or(self.tail.len(), |i| i + 1);
                self.tail.drain(..start);
            }
            preview.push_str(&redact_verify_log(self.tail.make_contiguous(), redact));
        }
        preview
    }
}

// With no quotes in the omitted bytes, a head ending outside a quoted
// field also establishes the quote context at the start of the tail.
fn plain_head(normalized: &str) -> bool {
    if Redactor::has_sensitive_assignment(normalized) {
        return false;
    }
    let mut quote = None;
    let mut escaped = false;
    for byte in normalized.bytes() {
        if let Some(open) = quote {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == open {
                quote = None;
            }
        } else if matches!(byte, b'\'' | b'"') {
            quote = Some(byte);
        }
    }
    quote.is_none()
}

fn archive_error(_: std::io::Error) -> AppError {
    AppError::new(
        ErrorCode::ProcessSpawnFailed,
        "Could not write verification archive",
    )
}

fn invalid(message: &'static str) -> AppError {
    AppError::new(ErrorCode::ConfigInvalid, message)
}

#[cfg(test)]
mod tests {
    use super::*;

    const OUT: TranscriptStream = TranscriptStream::Stdout;
    const ERR: TranscriptStream = TranscriptStream::Stderr;

    #[test]
    fn large_unterminated_archive_keeps_bounded_head_and_rolling_tail(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let mut log = Archive::new(dir.path())?;
        log.write(OUT, b"initial failure context\n")?;
        let chunk = vec![b'x'; 64 * 1024];
        for _ in 0..260 {
            log.write(OUT, &chunk)?;
            let stream = &log.streams[0];
            assert!(stream.head.len() + stream.tail.len() <= LOG_HEAD_BYTES + LOG_TAIL_BYTES);
        }
        log.write(OUT, b"\nfinal diagnostic with line number\n")?;
        assert!(log.bytes > 16 * 1024 * 1024);
        assert_eq!(log.file.as_file().metadata()?.len(), log.bytes);
        let redact = Redactor::diagnostics();
        let clipped = clip_redacted_verify_log(&log.preview(redact), &[], redact);
        assert!(clipped.truncated);
        for detail in [
            "initial failure context",
            "Middle of verifier log omitted",
            "final diagnostic with line number",
        ] {
            assert!(clipped.excerpt.contains(detail));
        }
        Ok(())
    }

    #[test]
    fn a_single_line_over_16_mib_retains_utf8_head_and_tail() -> Result<(), AppError> {
        let dir = tempfile::tempdir().map_err(archive_error)?;
        let mut log = Archive::new(dir.path())?;
        log.write(OUT, b"header: ")?;
        let chunk = "\u{754c}".repeat(32 * 1024);
        for _ in 0..257 {
            log.write(OUT, chunk.as_bytes())?;
        }
        log.write(OUT, b" tail!")?;
        assert!(log.bytes > 16 * 1024 * 1024);
        assert_eq!(
            log.file.as_file().metadata().map_err(archive_error)?.len(),
            log.bytes
        );
        let redact = Redactor::diagnostics();
        let preview = log.preview(redact);
        assert!(preview.len() <= LOG_HEAD_BYTES + LOG_TAIL_BYTES + MIDDLE_OMITTED.len() + 2);
        assert!(preview.starts_with("header: \u{754c}"));
        assert!(preview.ends_with("\u{754c} tail!"));
        assert!(!preview.contains('\u{fffd}'));
        let clipped = clip_redacted_verify_log(&preview, &[], redact);
        assert!(clipped.truncated);
        assert!(clipped.excerpt.contains("header:"));
        assert!(clipped.excerpt.contains(" tail"));
        Ok(())
    }

    #[test]
    fn single_line_bearer_crossing_the_omitted_gap_never_exposes_a_suffix() {
        for prefix in [b"Authorization: ".as_slice(), b""] {
            let mut stream = LogWindow::default();
            // The head is safe independently; only the tail cut loses context.
            stream.push(&vec![b'x'; LOG_HEAD_BYTES - 1]);
            stream.push(b";");
            let padding = vec![b' '; 64 * 1024];
            for _ in 0..256 {
                stream.push(&padding);
            }
            stream.push(prefix);
            stream.push(b"Bearer ");
            stream.push(&vec![b'X'; LOG_TAIL_BYTES]);
            stream.push(b"private-suffix");
            assert_eq!(stream.tail.front(), Some(&b'X'));
            let preview = stream.preview(Redactor::diagnostics());
            assert_eq!(preview, format!("{MIDDLE_OMITTED}\n"));
        }
    }

    #[test]
    fn normalized_assignment_and_quoted_semicolons_cannot_restart_a_long_record() {
        for prefix in [b"to\x07ken=".as_slice(), b"to\x07ken=\"", b"ordinary=\""] {
            let mut stream = LogWindow::default();
            stream.push(prefix);
            stream.push(&vec![b'x'; LOG_HEAD_BYTES - prefix.len() - 1]);
            stream.push(b";");
            let padding = vec![b'x'; 64 * 1024];
            for _ in 0..257 {
                stream.push(&padding);
            }
            stream.push(b";private-suffix");
            stream.push(&vec![b'x'; LOG_TAIL_BYTES - b";private-suffix".len() - 1]);
            stream.push(if prefix.ends_with(b"\"") { b"\"" } else { b"x" });
            assert_eq!(stream.tail.front(), Some(&b';'));
            assert_eq!(
                stream.preview(Redactor::diagnostics()),
                format!("{MIDDLE_OMITTED}\n")
            );
        }
        let mut stream = LogWindow::default();
        stream.push(b"diagnostic \"safe; field\" ");
        stream.push(&vec![b';'; LOG_HEAD_BYTES + LOG_TAIL_BYTES]);
        stream.push(b" unquoted tail");
        let text = stream.preview(Redactor::diagnostics());
        assert!(text.starts_with("diagnostic \"safe; field\""));
        assert!(text.ends_with(" unquoted tail"));
    }

    #[test]
    fn archive_redacts_interleaved_pem_and_multiline_json_on_each_pipe() -> Result<(), AppError> {
        let dir = tempfile::tempdir().map_err(archive_error)?;
        let mut log = Archive::new(dir.path())?;
        for (pipe, record) in [
            (OUT, "-----BEGIN PRIVATE KEY-----\n"),
            (ERR, "-----BEGIN PRIVATE KEY-----\n"),
            (ERR, "stderr-key-body\n"),
            (ERR, "-----END PRIVATE KEY-----\n"),
            (OUT, "stdout-key-body\n"),
            (ERR, "stderr detail {\n\"password\":\n"),
            (OUT, "-----END PRIVATE KEY-----\n"),
            (OUT, "stdout detail {\n"),
            (ERR, "\"stderr-json-value\"\n} end\n"),
            (
                OUT,
                "\"nested\": [{\"apiKey\":\n\"stdout-json-value\"}]\n}\n",
            ),
        ] {
            log.write(pipe, record.as_bytes())?;
        }
        let redact = Redactor::diagnostics();
        let preview = log.preview(redact);
        let excerpt = clip_redacted_verify_log(&preview, &[], redact).excerpt;
        for secret in [
            "stdout-key-body",
            "stderr-key-body",
            "stdout-json-value",
            "stderr-json-value",
        ] {
            assert!(
                !preview.contains(secret) && !excerpt.contains(secret),
                "{excerpt}"
            );
        }
        assert!(excerpt.contains("stderr detail") && excerpt.contains("stdout detail"));
        Ok(())
    }

    #[test]
    fn truncated_preview_does_not_expose_partial_records_or_pem_body() -> Result<(), AppError> {
        let dir = tempfile::tempdir().map_err(archive_error)?;
        let mut log = Archive::new(dir.path())?;
        log.write(OUT, b"initial context\ntoken=\"partial-head-secret")?;
        log.write(OUT, &vec![b'x'; LOG_HEAD_BYTES + LOG_TAIL_BYTES])?;
        log.write(OUT, b"partial-tail-secret\"\nfinal diagnostic\n")?;
        let text = log.preview(Redactor::diagnostics());
        assert!(text.contains("initial context"));
        assert!(text.contains("final diagnostic"));
        assert!(!text.contains("partial-"));

        let mut log = Archive::new(dir.path())?;
        log.write(OUT, b"initial context\n")?;
        log.write(OUT, &vec![b'x'; LOG_HEAD_BYTES])?;
        log.write(OUT, b"\n-----BE")?;
        log.write(OUT, b"GIN PRIVATE KEY-----\n")?;
        log.write(OUT, &vec![b'x'; LOG_TAIL_BYTES])?;
        log.write(OUT, b"\nprivate body\n-----END PRIVATE KEY-----\n")?;
        assert!(!log
            .preview(Redactor::diagnostics())
            .contains("private body"));

        let mut log = Archive::new(dir.path())?;
        log.write(OUT, b"initial context\npayload {\n  \"credentials\": [\n")?;
        for _ in 0..32 {
            log.write(OUT, &vec![b' '; 32 * 1024])?;
        }
        log.write(OUT, b"\n\"redaction-context-omitted\"\n]}\n")?;
        let preview = log.preview(Redactor::diagnostics());
        assert!(preview.contains("initial context"));
        assert!(!preview.contains("redaction-context-omitted"));
        Ok(())
    }
}
