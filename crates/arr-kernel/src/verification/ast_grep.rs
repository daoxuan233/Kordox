//! Local-only verification of approved, synced repository memory.
use std::{
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, Weak},
    time::{Duration, Instant},
};

use arr_kernel_api::{
    memory::{
        BinaryIdentity, HardCheckOutcome, HardCheckRequest, HardCheckRunner, UnavailableReason,
        CAP_MEMORY_HARD_CHECK,
    },
    verify::{
        valid_changed_path, VerifyCheckStatus as Status, VerifyError, VerifyLevel,
        MAX_VERIFY_EXCERPT_BYTES,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use tokio::sync::watch;

use crate::{
    clock::now_utc_ms,
    ipc::dto::{AstGrepSource, OrchestrationRunView, TaskCardView},
    kernel::Kernel,
    paths::{is_link_or_reparse, plain_path},
    runs::RunService,
    sandbox::{FilesystemSandboxStore, VerificationSource},
    storage::{
        repo::{
            approval_audit::db_error,
            card_verifications::CardVerification,
            memory::{active_items, ActiveMemoryItem},
            settings::feature_settings,
        },
        Storage,
    },
};

pub(super) const CHECK: &str = "memory.ast_grep";

// As with HookRegistry::bind_reviews, key by the execution instance, never by
// project, device, or an ambient "current" kernel. Neither endpoint is retained.
type Binding = (Weak<FilesystemSandboxStore>, Weak<dyn HardCheckRunner>);
static BINDINGS: Mutex<Vec<Binding>> = Mutex::new(Vec::new());

impl RunService {
    pub fn with_hard_check(self, kernel: &Kernel) -> Self {
        let key = Arc::downgrade(&self.sandbox);
        let mut bindings = BINDINGS
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        bindings.retain(|(k, _)| k.strong_count() > 0 && !k.ptr_eq(&key));
        if let Some(runner) = kernel
            .capabilities()
            .get(CAP_MEMORY_HARD_CHECK)
            .and_then(|s| s.downcast_ref::<Arc<dyn HardCheckRunner>>().cloned())
        {
            bindings.push((key, Arc::downgrade(&runner)));
        }
        self
    }

    pub fn hard_check_runner(&self) -> Option<Arc<dyn HardCheckRunner>> {
        let key = Arc::downgrade(&self.sandbox);
        BINDINGS
            .lock()
            .ok()?
            .iter()
            .find(|(k, _)| k.ptr_eq(&key))?
            .1
            .upgrade()
    }
}

pub fn version_pair(version: &str) -> Option<(u64, u64)> {
    let parsed = semver::Version::parse(version).ok()?;
    Some((parsed.major, parsed.minor))
}

/// A fresh 0700 directory. Fixed names (HOME) are used only inside a fresh attempt.
pub fn private_dir(parent: &Path, name: Option<&str>) -> io::Result<tempfile::TempDir> {
    let mut builder = tempfile::Builder::new();
    if let Some(name) = name {
        builder.prefix(name).rand_bytes(0);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o700));
    }
    builder.tempdir_in(parent)
}

/// Pin a regular file without following a substituted link or blocking on a FIFO.
pub fn open_regular(path: &Path) -> io::Result<File> {
    let regular = |m: fs::Metadata| m.is_file() && !is_link_or_reparse(&m);
    if !regular(path.symlink_metadata()?) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let mut options = File::options();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // O_NOFOLLOW | O_NONBLOCK on the two supported Unix backends.
        #[cfg(target_os = "linux")]
        options.custom_flags(0o400000 | 0o4000);
        #[cfg(target_os = "macos")]
        options.custom_flags(0x100 | 0x4);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let file = options.open(path)?;
    if !regular(file.metadata()?) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(file)
}

fn scoped(prefix: &str, path: &str) -> bool {
    let prefix = prefix.trim_end_matches('/');
    prefix.is_empty()
        || path == prefix
        || path
            .strip_prefix(prefix)
            .is_some_and(|tail| tail.starts_with('/'))
}

fn approved_bytes(root: &Path, item: &ActiveMemoryItem) -> Option<Vec<u8>> {
    if !valid_changed_path(&item.file_path) || !plain_path(root) {
        return None;
    }
    let root = dunce::canonicalize(root).ok()?;
    let mut path = root.clone();
    for component in item.file_path.split('/') {
        path.push(component);
        if !plain_path(&path) {
            return None;
        }
    }
    if dunce::canonicalize(&path).ok()? != path || !path.starts_with(&root) {
        return None;
    }
    let mut bytes = vec![];
    open_regular(&path)
        .ok()?
        .take(4097)
        .read_to_end(&mut bytes)
        .ok()?;
    (bytes.len() <= 4096 && hex::encode(Sha256::digest(&bytes)) == item.content_sha256)
        .then_some(bytes)
}

fn identity(source: AstGrepSource) -> BinaryIdentity {
    match source {
        AstGrepSource::Bundled => BinaryIdentity::Bundled,
        AstGrepSource::External {
            path,
            sha256,
            version,
            confirmed_at,
        } => BinaryIdentity::External {
            path: path.into(),
            sha256,
            version,
            confirmed_at: i64::try_from(confirmed_at).unwrap_or(0),
        },
    }
}

#[derive(Deserialize, Serialize)]
pub struct Location {
    pub path: String,
    pub line: u32,
}

// L1's Passed variant carries only a count. Scope warning locations to the
// single synchronous invocation; never use a process-wide "last result".
tokio::task_local! {
    static WARNINGS: std::cell::RefCell<Vec<Location>>;
}

pub fn passed(locations: Vec<Location>) -> HardCheckOutcome {
    let matches = locations.len() as u32;
    let _ = WARNINGS.try_with(|slot| slot.replace(locations));
    HardCheckOutcome::Passed { matches }
}

#[derive(Default)]
struct Report {
    matches: Vec<serde_json::Value>,
    skipped: Vec<serde_json::Value>,
    reason: Option<&'static str>,
    failed: bool,
    errored: bool,
    passed: bool,
    timed_out: bool,
}

impl Report {
    fn skip(&mut self, rule: &str, reason: &'static str) {
        self.skipped.push(json!({"ruleId":rule,"reason":reason}));
    }

    fn apply(
        &mut self,
        rule: &str,
        paths: &[String],
        result: HardCheckOutcome,
        warnings: Vec<Location>,
    ) {
        let hits = match result {
            HardCheckOutcome::Passed { .. } => {
                self.passed = true;
                warnings
            }
            HardCheckOutcome::Failed { excerpt, .. } => {
                self.failed = true;
                serde_json::from_str::<Vec<Location>>(&excerpt).unwrap_or_default()
            }
            HardCheckOutcome::Skipped(reason) => {
                let reason = match reason {
                    UnavailableReason::SandboxUnsupported => "sandbox_unsupported",
                    _ => "executor_unavailable",
                };
                self.reason = Some(reason);
                self.skip(rule, reason);
                return;
            }
            HardCheckOutcome::Errored { .. } => {
                self.errored = true;
                return;
            }
        };
        // Only project validated locations, never tool text, source snippets or absolute paths.
        for hit in hits {
            if hit.line != 0 && paths.contains(&hit.path) {
                self.matches
                    .push(json!({"ruleId":rule,"path":hit.path,"line":hit.line}));
            }
        }
    }

    fn finish(self, row: &mut CardVerification) {
        (row.status, row.exit_code) = if self.failed {
            (Status::Failed, Some(1))
        } else if self.errored {
            (Status::Errored, None)
        } else if self.timed_out {
            (Status::TimedOut, None)
        } else if self.passed && self.reason.is_none() {
            (Status::Passed, Some(0))
        } else {
            (Status::Skipped, None)
        };
        let mut payload =
            json!({"schema":"kordox.ast-grep-matches/1","matches":[],"skippedRules":[]});
        if let Some(reason) = self.reason {
            payload["reason"] = json!(reason);
        }
        // Bound the serialized representation without slicing through JSON or UTF-8.
        let mut left = MAX_VERIFY_EXCERPT_BYTES - payload.to_string().len();
        for (key, items) in [("matches", self.matches), ("skippedRules", self.skipped)] {
            let mut included = vec![];
            for item in items {
                let bytes = item.to_string().len() + usize::from(!included.is_empty());
                if bytes > left {
                    break;
                }
                left -= bytes;
                included.push(item);
            }
            payload[key] = serde_json::Value::Array(included);
        }
        row.excerpt = Some(payload.to_string());
    }
}

struct Rule {
    id: String,
    paths: Vec<String>,
    bytes: Vec<u8>,
}

fn prepare(
    root: PathBuf,
    items: Vec<ActiveMemoryItem>,
    changed: Vec<String>,
) -> (Report, Vec<Rule>) {
    let mut report = Report::default();
    let mut rules = vec![];
    for item in items {
        let paths: Vec<_> = changed
            .iter()
            .filter(|p| scoped(&item.scope_prefix, p))
            .cloned()
            .collect();
        if paths.is_empty() {
            continue;
        }
        if item.sync_state != "synced" {
            report.skip(&item.rule_id, "not_synced");
        } else if let Some(bytes) = approved_bytes(&root, &item) {
            rules.push(Rule {
                id: item.rule_id,
                paths,
                bytes,
            });
        } else {
            report.skip(&item.rule_id, "content_changed");
        }
    }
    (report, rules)
}

pub(super) struct CardCheck<'a> {
    pub run: &'a OrchestrationRunView,
    pub card: &'a TaskCardView,
    pub source: &'a VerificationSource,
    pub changed: Vec<String>,
    pub budget: Duration,
    pub cancel: &'a watch::Receiver<bool>,
}

impl CardCheck<'_> {
    pub async fn execute(
        self,
        db: &Storage,
        runs: &RunService,
    ) -> Result<Option<CardVerification>, VerifyError> {
        let row = CardVerification {
            id: String::new(),
            task_card_id: self.card.id.clone(),
            attempt: self.card.attempts,
            round: self.card.verify_round.unwrap_or_default(),
            profile_id: self
                .run
                .verify_profile_id
                .clone()
                .ok_or_else(|| super::invalid("Missing verification profile"))?,
            harvest_sha: Some(self.source.sha.clone()),
            check_id: CHECK.into(),
            level: Some(VerifyLevel::Lint),
            status: Status::Skipped,
            exit_code: None,
            duration_ms: None,
            log_sha256: None,
            log_bytes: None,
            excerpt: None,
            full_artifact_id: None,
            started_at: now_utc_ms(),
            ended_at: None,
        };
        Attempt {
            project: &self.run.project_id,
            source: Source::Harvest(self.source, &self.run.id),
            cancel: self.cancel,
            budget: self.budget,
        }
        .execute(db, runs, row, self.changed)
        .await
    }
}

enum Source<'a> {
    Harvest(&'a VerificationSource, &'a str),
    Fixture(arr_kernel_api::TestOnly, &'a Path),
}

struct Attempt<'a> {
    project: &'a str,
    source: Source<'a>,
    budget: Duration,
    cancel: &'a watch::Receiver<bool>,
}

#[doc(hidden)]
pub async fn verify_fixture(
    token: arr_kernel_api::TestOnly,
    db: &Storage,
    runs: &RunService,
    project: &str,
    tree: &Path,
    row: CardVerification,
    changed: Vec<String>,
) -> Result<Option<CardVerification>, VerifyError> {
    Attempt {
        project,
        source: Source::Fixture(token, tree),
        cancel: &watch::channel(false).1,
        budget: Duration::from_secs(30),
    }
    .execute(db, runs, row, changed)
    .await
}

impl Attempt<'_> {
    async fn execute(
        self,
        db: &Storage,
        runs: &RunService,
        mut row: CardVerification,
        changed: Vec<String>,
    ) -> Result<Option<CardVerification>, VerifyError> {
        let project = self.project.to_owned();
        let items = db
            .read(move |conn| active_items(conn, &project, "ast_grep_rule").map_err(db_error))
            .await?;
        if !items
            .iter()
            .any(|item| changed.iter().any(|p| scoped(&item.scope_prefix, p)))
        {
            return Ok(None);
        }
        let start = Instant::now();
        let root = db
            .get_project(self.project)
            .await?
            .ok_or_else(|| super::invalid("Missing verification project"))?
            .project
            .root_path;
        let (mut report, rules) =
            tokio::task::spawn_blocking(move || prepare(root.into(), items, changed))
                .await
                .map_err(|_| super::invalid("Cannot read approved rules"))?;
        if !rules.is_empty() {
            if let Some(runner) = runs.hard_check_runner() {
                let binary = identity(feature_settings(db).await?.ast_grep);
                let (tree, checkout) = match self.source {
                    Source::Harvest(source, run) => {
                        let owner = json!({"runId":run,"cardId":row.task_card_id,"attempt":row.attempt,"round":row.round,"checkId":CHECK,"harvestSha":source.sha});
                        let mut tree = source.checkout(Default::default(), owner).await?;
                        tree.begin_check();
                        let path = tree.path().to_owned();
                        (Some(tree), path)
                    }
                    Source::Fixture(_, path) => (None, path.to_owned()),
                };
                for rule in rules {
                    if *self.cancel.borrow() || start.elapsed() >= self.budget {
                        report.timed_out = true;
                        break;
                    }
                    let req = HardCheckRequest {
                        rule_bytes: rule.bytes,
                        checkout: checkout.clone(),
                        changed_paths: rule.paths.clone(),
                        binary: binary.clone(),
                    };
                    let runner = runner.clone();
                    let interrupted = || {
                        let error = super::invalid("Hard check interrupted");
                        VerifyError::Cleanup(match &tree {
                            Some(tree) => tree.retained(error),
                            None => error,
                        })
                    };
                    let (result, warnings) = tokio::task::spawn_blocking(move || {
                        WARNINGS.sync_scope(Default::default(), || {
                            (runner.run(req), WARNINGS.with(|slot| slot.take()))
                        })
                    })
                    .await
                    .map_err(|_| interrupted())?;
                    if matches!(&result,HardCheckOutcome::Errored{reason} if reason=="cleanup_unconfirmed")
                    {
                        return Err(interrupted());
                    }
                    report.apply(&rule.id, &rule.paths, result, warnings);
                }
                if let Some(tree) = tree {
                    tree.close().await?;
                }
            } else {
                report.reason = Some("hard_check_unavailable");
                for rule in rules {
                    report.skip(&rule.id, "hard_check_unavailable");
                }
            }
        }
        if *self.cancel.borrow() {
            return Err(VerifyError::Cancelled);
        }
        report.finish(&mut row);
        row.duration_ms = Some(start.elapsed().as_millis() as u64);
        row.ended_at = Some(now_utc_ms().max(row.started_at));
        Ok(Some(db.insert_card_verification(row).await?))
    }
}
