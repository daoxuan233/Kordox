use std::{
    collections::{BTreeMap, BTreeSet},
    fmt::{self, Write as _},
    fs::{self, File, Metadata},
    io::{self, BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use arr_kernel_api::{exec::ExecServices, HookPoint};
use arr_types::harvest::{Change, PackageJsonChange, ScanInput, GATES_HOOK};
use serde_json::json;
use sha2::{Digest, Sha256};
use similar::TextDiff;

use crate::{
    clock::now_utc_ms,
    error::AppError,
    ipc::dto::{SandboxChangeKind, SandboxOutputView},
    kernel::HookRegistry,
    storage::{
        repo::card_worktrees::{CardWorktree, State},
        Storage,
    },
};

use super::{
    file_error, harvest_gate, path,
    seed::{MAX_OVERLAY, OVERLAY_FILE},
    violation, FilesystemSandboxStore, HarvestCtx, HarvestOutput, HarvestReport, Overlay,
    SandboxSeed,
};

// Legacy non-Git preview only. Git harvest and gate inputs never use this limit.
const DIFF_MAX: usize = 64 * 1024;
const TRUNCATED: &str = "\n[Sandbox diff truncated at 64 KiB]\n";
const RETENTION_MS: i64 = 14 * 24 * 60 * 60 * 1000;

#[derive(Clone)]
pub(crate) struct SeedGate {
    pub seed: SandboxSeed,
    pub task_card_id: String,
    pub hooks: Arc<HookRegistry>,
}

impl SeedGate {
    fn pending_row(&self, base: String) -> CardWorktree {
        CardWorktree {
            id: crate::ids::new_id(),
            run_id: self.seed.run_id.clone(),
            task_card_id: self.task_card_id.clone(),
            attempt: self.seed.attempt,
            path: String::new(), // Seed attempts never own a retained card checkout.
            base_sha: base,
            harvest_sha: None,
            harvest_ref: None,
            integrity: json!({"mode": "seed"}),
            state: State::Provisioning,
            updated_at: now_utc_ms(),
            discarded_at: None,
        }
    }

    async fn begin(db: &Storage, mut row: CardWorktree) -> Result<CardWorktree, AppError> {
        db.insert_card_worktree(row.clone()).await?;
        for state in [State::Ready, State::Executing, State::Harvesting] {
            row = db.transition_card_worktree(row, state).await?;
        }
        Ok(row)
    }

    pub(crate) async fn review_bundle(
        &self,
        db: &Storage,
        exec: &ExecServices,
        root: &Path,
        base: &str,
        sha: &str,
    ) -> Result<CardWorktree, AppError> {
        let root = path::root(root)?;
        let mut row = Self::begin(db, self.pending_row(base.into())).await?;
        let result = async {
            let git = super::worktree::project_git(exec, &root).await?;
            harvest_gate::enforce(db, &row, harvest_gate::check_disk(&root)?).await?;
            let (_, findings) =
                harvest_gate::scan_commit(db, &self.hooks, &row, &git, sha, &self.seed.write_scope)
                    .await?;
            db.record_harvest_findings(row.id.clone(), findings).await?;
            row.harvest_sha = Some(sha.into());
            Ok(())
        }
        .await;
        if let Err(error) = result {
            if let Err(save) = db.transition_card_worktree(row, State::Failed).await {
                if !arr_kernel_api::exec::tree_unconfirmed(&error) {
                    return Err(save);
                }
                tracing::warn!(code = ?save.code, "Could not record unconfirmed bundle review");
            }
            return Err(error);
        }
        Ok(row)
    }
}

impl FilesystemSandboxStore {
    pub(crate) async fn harvest_seed(
        &self,
        db: &Storage,
        gate: &SeedGate,
        ctx: HarvestCtx,
        work: PathBuf,
        remote: bool,
    ) -> Result<HarvestReport, AppError> {
        let store = self.clone();
        if remote {
            let reviewed = db
                .card_worktrees(&gate.seed.run_id)
                .await?
                .iter()
                .any(|row| {
                    row.is_seed()
                        && row.task_card_id == gate.task_card_id
                        && row.attempt == gate.seed.attempt
                        && row.state == State::Harvested
                });
            if !reviewed {
                return Err(violation(
                    "Remote result did not pass the controller harvest gate",
                ));
            }
            return tokio::task::spawn_blocking(move || store.harvest_attempt(&ctx, &work))
                .await
                .map_err(|_| violation("Seed harvest did not finish"))?;
        }
        let (ctx, work, findings) = tokio::task::spawn_blocking(move || {
            let findings = harvest_gate::check_disk_layout(&work, false)?;
            Ok::<_, AppError>((ctx, work, findings))
        })
        .await
        .map_err(|_| violation("Seed path inspection did not finish"))??;
        if findings.is_empty() && !gate.hooks.has_hooks(HookPoint::AfterHarvest) {
            return tokio::task::spawn_blocking(move || store.harvest_attempt(&ctx, &work))
                .await
                .map_err(|_| violation("Seed harvest did not finish"))?;
        }
        let base = serde_json::to_vec(&ctx.seed.seed_manifest)
            .map_err(|_| violation("Invalid seed manifest"))?;
        let row = gate.pending_row(harvest_gate::digest(&base));
        if !findings.is_empty() {
            let row = SeedGate::begin(db, row).await?;
            let result = harvest_gate::enforce(db, &row, findings).await;
            db.transition_card_worktree(row, State::Failed).await?;
            result?;
            return Err(violation("Seed integrity failure did not block harvest"));
        }
        let scan = gate.hooks.registered(HookPoint::AfterHarvest, GATES_HOOK);
        let result = async {
            let (report, input) = tokio::task::spawn_blocking(move || {
                let report = store.harvest_attempt(&ctx, &work)?;
                let input = scan.then(|| seed_scan(&ctx, &report)).transpose()?;
                Ok::<_, AppError>((report, input))
            })
            .await
            .map_err(|_| violation("Seed harvest did not finish"))??;
            let outputs: Vec<_> = report.outputs.iter().map(|output| &output.view).collect();
            let sha = harvest_gate::digest(
                &serde_json::to_vec(&outputs)
                    .map_err(|_| violation("Could not bind seed outputs to their findings"))?,
            );
            let findings = harvest_gate::scan(&gate.hooks, &row, &sha, input).await?;
            Ok::<_, AppError>((report, sha, findings))
        }
        .await;
        match result {
            Ok((report, _, findings)) if findings.is_empty() => Ok(report),
            Ok((report, sha, findings)) => {
                let mut row = SeedGate::begin(db, row).await?;
                db.record_harvest_findings(row.id.clone(), findings).await?;
                row.harvest_sha = Some(sha);
                db.transition_card_worktree(row, State::Harvested).await?;
                Ok(report)
            }
            Err(error) => {
                let row = SeedGate::begin(db, row).await?;
                db.transition_card_worktree(row, State::Failed).await?;
                Err(error)
            }
        }
    }

    pub(super) fn harvest_attempt(
        &self,
        ctx: &HarvestCtx,
        work_dir: &Path,
    ) -> Result<HarvestReport, AppError> {
        let work = self.work(work_dir)?;
        if work != ctx.seed.work
            || path::root(&self.data_dir)?.join("sandboxes") != ctx.seed.archives
        {
            return Err(violation("Harvest directories do not match the seed"));
        }
        // Reject the entire attempt on a link before creating any archive.
        let files = inventory(&work)?;
        let identity = &ctx.seed.identity;
        let archives = self
            .archives(true)?
            .ok_or_else(|| violation("Sandbox archive is unavailable"))?;
        let card = path::ensure_dirs(
            &archives,
            &format!("{}/{}", identity.run_id, identity.card_key),
        )?;
        let destination = card.join(format!("a{}", identity.number));
        let stage = Stage::new(&card, &destination)?;
        for name in ["before", "files"] {
            fs::create_dir(stage.0.join(name)).map_err(file_error)?;
        }
        let mut diff = DiffBuffer::default();
        let mut outputs = Vec::new();
        let mut overlay: Overlay = ctx.seed.overlay.clone();
        let names: BTreeSet<_> = files.keys().chain(ctx.seed.scope.keys()).collect();

        for key in names {
            let scope = ctx.seed.scope.get(key);
            let prior = scope.and_then(|rel| ctx.seed.baseline.get(rel));
            let live = files.get(key);
            let rel = match live.or(scope) {
                Some(rel) => rel,
                None => continue,
            };
            let stored = format!("files/{rel}");
            let copied = live
                .map(|name| copy_output(&work, name, &stage.0, &stored))
                .transpose()?;

            let kind = match (prior, &copied) {
                (None, None) => continue,
                (Some(prior), Some(file))
                    if prior.len() as u64 == file.bytes
                        && hex::encode(Sha256::digest(prior)) == file.sha256 =>
                {
                    fs::remove_file(stage.0.join(&stored)).map_err(file_error)?;
                    continue;
                }
                (None, Some(_)) => SandboxChangeKind::Added,
                (Some(_), Some(_)) => SandboxChangeKind::Modified,
                (Some(_), None) => SandboxChangeKind::Deleted,
            };
            diff.file(rel, prior.map(Vec::as_slice), copied.as_ref());
            if let Some(prior) = prior {
                path::write_new(&stage.0, &format!("before/{rel}"), prior)?;
            }
            let in_scope = scope.is_some();
            if in_scope {
                overlay.retain(|name, _| path::scope_key(name) != *key);
                overlay.insert(rel.clone(), copied.as_ref().map(|_| identity.number));
            }
            outputs.push(HarvestOutput {
                view: SandboxOutputView {
                    rel_path: rel.clone(),
                    change_kind: kind,
                    in_scope,
                    sha256: copied.as_ref().map(|file| file.sha256.clone()),
                    bytes: copied.as_ref().map(|file| file.bytes),
                    attempt: identity.number,
                },
                stored_rel: copied
                    .map(|_| format!("{}/{stored}", identity.relative(identity.number))),
            });
        }

        let manifest = serde_json::to_vec(&overlay)
            .map_err(|_| violation("Could not encode sandbox overlay"))?;
        if manifest.len() > MAX_OVERLAY {
            return Err(violation("Sandbox overlay exceeds the manifest budget"));
        }
        path::write_new(&stage.0, OVERLAY_FILE, &manifest)?;
        let seed_manifest = serde_json::to_vec(&ctx.seed.seed_manifest)
            .map_err(|_| violation("Could not encode sandbox seed manifest"))?;
        path::write_new(&stage.0, "seed_manifest.json", &seed_manifest)?;
        fs::rename(&stage.0, &destination).map_err(file_error)?;
        Ok(HarvestReport {
            outputs,
            diff: diff.finish(),
            diff_archive: None,
            run_id: identity.run_id.clone(),
            card_key: identity.card_key.clone(),
            task_card_id: ctx.task_card_id.clone(),
            step_id: ctx.step_id.clone(),
            attempt: identity.number,
            seed_manifest_sha256: hex::encode(Sha256::digest(&seed_manifest)),
        })
    }

    pub async fn card_context_diff(
        &self,
        db: &Storage,
        provider: Arc<dyn arr_kernel_api::context::ContextBundleProvider>,
        run: &str,
        card: &str,
        attempt: u32,
    ) -> Result<Vec<u8>, AppError> {
        let id = super::Attempt::new(run, card, attempt)?;
        let (size, hash) = db
            .card_diff_archive(run.into(), card.into(), attempt)
            .await?;
        if size > arr_cnp::node::MAX_BUNDLE_BYTES {
            return Err(violation(
                "Archived patch exceeds the review transfer limit",
            ));
        }
        let patch = self
            .data_dir
            .join("sandboxes")
            .join(id.relative(attempt))
            .join("diff.patch");
        tokio::task::spawn_blocking(move || {
            let file = provider.open_review_input(&patch)?;
            if file.metadata().map_err(file_error)?.len() != size {
                return Err(violation("Archived patch length differs from harvest"));
            }
            let mut bytes = Vec::new();
            file.take(size + 1)
                .read_to_end(&mut bytes)
                .map_err(file_error)?;
            if bytes.len() as u64 != size || harvest_gate::digest(&bytes) != hash {
                return Err(violation("Archived patch differs from harvest"));
            }
            Ok(bytes)
        })
        .await
        .map_err(|_| violation("Archived patch read interrupted"))?
    }

    pub async fn context_diff(
        &self,
        run: &str,
        card: &str,
        attempt: u32,
        exec: &arr_kernel_api::exec::ExecServices,
    ) -> Result<Vec<u8>, AppError> {
        let identity = super::Attempt::new(run, card, attempt)?;
        let archives = self
            .archives(false)?
            .ok_or_else(|| violation("Sandbox archive is unavailable"))?;
        let (archive, _) = path::existing(&archives, &identity.relative(attempt))?
            .filter(|(_, meta)| meta.is_dir())
            .ok_or_else(|| violation("Sandbox harvest is missing"))?;
        let archive = tokio::task::spawn_blocking(move || {
            let mut before_and_after = 0u64;
            for snapshot in ["before", "files"] {
                let (dir, _) = path::existing(&archive, snapshot)?
                    .filter(|(_, meta)| meta.is_dir())
                    .ok_or_else(|| violation("Sandbox patch snapshot is missing"))?;
                walk_tree(&dir, |_, meta| {
                    if meta.is_file() {
                        before_and_after = before_and_after.saturating_add(meta.len());
                        if before_and_after > arr_cnp::node::MAX_BUNDLE_BYTES {
                            return Err(violation(
                                "Sandbox snapshots exceed the Git transfer limit",
                            ));
                        }
                    }
                    Ok(())
                })?;
            }
            Ok::<_, AppError>(archive)
        })
        .await
        .map_err(|_| violation("Sandbox patch snapshot check failed"))??;
        // Review the archived snapshots, not the live project or a 64 KiB preview.
        crate::transport::wire::git::Git(crate::transport::SupervisedGit(exec.clone()))
            .snapshot_diff(&archive)
            .await
    }

    /// Startup hook: remove only archives of runs terminal for at least 14 days.
    /// Output rows are retained so historical review still has the manifest.
    pub async fn cleanup_expired(&self, storage: &Storage, now_ms: i64) -> Result<usize, AppError> {
        let Some(archives) = self.archives(false)? else {
            return Ok(0);
        };
        let (runs, projects) = storage
            .sandbox_cleanup_candidates(now_ms.saturating_sub(RETENTION_MS))
            .await?;
        tokio::task::spawn_blocking(move || {
            let archives = path::root(&archives)?;
            let mut removed = 0;
            for run in runs {
                path::run_id(&run)?;
                let Some((dir, metadata)) = path::existing(&archives, &run)? else {
                    continue;
                };
                if !metadata.is_dir()
                    || projects.iter().any(|project| {
                        let project = dunce::simplified(Path::new(project));
                        path::within(&dir, project) || path::within(project, &dir)
                    })
                {
                    return Err(violation("Unsafe sandbox cleanup directory"));
                }
                walk_tree(&dir, |_, _| Ok(()))?;
                fs::remove_dir_all(dir).map_err(file_error)?;
                removed += 1;
            }
            Ok(removed)
        })
        .await
        .map_err(|_| violation("Sandbox cleanup task failed"))?
    }
}

fn seed_scan(ctx: &HarvestCtx, report: &HarvestReport) -> Result<ScanInput, AppError> {
    let mut changes = Vec::new();
    let mut patch = String::new();
    for output in &report.outputs {
        let rel = &output.view.rel_path;
        let before = ctx
            .seed
            .scope
            .get(&path::scope_key(rel))
            .and_then(|rel| ctx.seed.baseline.get(rel));
        let after = output
            .stored_rel
            .as_deref()
            .map(|stored| {
                let (file, _) = path::existing(&ctx.seed.archives, stored)?
                    .filter(|(_, meta)| meta.is_file())
                    .ok_or_else(|| violation("Seed archive file is missing"))?;
                let bytes = fs::read(file).map_err(file_error)?;
                if output.view.sha256.as_deref() != Some(&harvest_gate::digest(&bytes)) {
                    return Err(violation("Seed archive changed before harvest review"));
                }
                Ok(bytes)
            })
            .transpose()?;
        if let Some(bytes) = &after {
            let previous = String::from_utf8_lossy(before.map_or(&[], Vec::as_slice));
            let current = String::from_utf8_lossy(bytes);
            let _ = writeln!(patch, "diff --git a/{rel} b/{rel}");
            let _ = write!(
                patch,
                "{}",
                TextDiff::from_lines(&previous, &current)
                    .unified_diff()
                    .context_radius(0)
                    .header(&format!("a/{rel}"), &format!("b/{rel}"))
            );
        }
        changes.push(Change {
            path: rel.clone(),
            symlink: false, // Seed workspaces reject all links, even tree-local ones.
            package_json: rel
                .rsplit('/')
                .next()
                .filter(|name| name.eq_ignore_ascii_case("package.json"))
                .map(|_| PackageJsonChange {
                    before: before.cloned(),
                    after,
                }),
        });
    }
    Ok(ScanInput {
        write_scope: ctx.seed.scope.values().cloned().collect(),
        changes,
        patch: patch.into_bytes(),
    })
}

fn inventory(root: &Path) -> Result<BTreeMap<String, String>, AppError> {
    let mut files = BTreeMap::new();
    walk_tree(root, |rel, metadata| {
        path::relative(rel)?;
        if metadata.is_file() && files.insert(path::scope_key(rel), rel.to_owned()).is_some() {
            return Err(violation("Sandbox contains ambiguous file names"));
        }
        Ok(())
    })?;
    Ok(files)
}

fn walk_tree(
    root: &Path,
    mut visit: impl FnMut(&str, &Metadata) -> Result<(), AppError>,
) -> Result<(), AppError> {
    let mut pending = vec![(root.to_owned(), String::new())];
    while let Some((dir, prefix)) = pending.pop() {
        for entry in fs::read_dir(dir).map_err(file_error)? {
            let entry = entry.map_err(file_error)?;
            let name = entry
                .file_name()
                .into_string()
                .map_err(|_| violation("Sandbox path is not Unicode"))?;
            let rel = if prefix.is_empty() {
                name
            } else {
                format!("{prefix}/{name}")
            };
            let metadata = fs::symlink_metadata(entry.path()).map_err(file_error)?;
            path::plain(&metadata)?;
            visit(&rel, &metadata)?;
            if metadata.is_dir() {
                pending.push((entry.path(), rel));
            }
        }
    }
    Ok(())
}

pub(super) struct Stage(pub(super) PathBuf);

impl Stage {
    pub(super) fn new(card: &Path, destination: &Path) -> Result<Self, AppError> {
        match fs::symlink_metadata(destination) {
            Ok(_) => return Err(violation("Sandbox attempt already has an archive")),
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Err(error) => return Err(file_error(error)),
        }
        let dir = card.join(format!("stage-{}", uuid::Uuid::now_v7()));
        fs::create_dir(&dir).map_err(file_error)?;
        Ok(Self(dir))
    }
}

impl Drop for Stage {
    fn drop(&mut self) {
        if let Err(err) = fs::remove_dir_all(&self.0) {
            if err.kind() != io::ErrorKind::NotFound {
                tracing::warn!("Could not remove incomplete sandbox archive");
            }
        }
    }
}

struct Copied {
    sha256: String,
    bytes: u64,
    prefix: Vec<u8>,
}

fn copy_output(work: &Path, name: &str, stage: &Path, stored: &str) -> Result<Copied, AppError> {
    let (path, _) = path::existing(work, name)?
        .filter(|(_, metadata)| metadata.is_file())
        .ok_or_else(|| violation("Sandbox output changed during harvest"))?;
    let mut source = BufReader::with_capacity(DIFF_MAX, File::open(path).map_err(file_error)?);
    let mut archive = path::new_file(stage, stored)?;
    let mut hash = Sha256::new();
    let mut prefix = Vec::new();
    let mut bytes = 0;
    loop {
        let chunk = source.fill_buf().map_err(file_error)?;
        if chunk.is_empty() {
            break;
        }
        archive.write_all(chunk).map_err(file_error)?;
        hash.update(chunk);
        prefix.extend_from_slice(&chunk[..chunk.len().min(DIFF_MAX - prefix.len())]);
        let len = chunk.len();
        bytes += len as u64;
        source.consume(len);
    }
    Ok(Copied {
        sha256: hex::encode(hash.finalize()),
        bytes,
        prefix,
    })
}

#[derive(Default)]
struct DiffBuffer {
    text: String,
    clipped: bool,
    full: bool,
}

impl DiffBuffer {
    fn file(&mut self, rel: &str, before: Option<&[u8]>, after: Option<&Copied>) {
        if self.full {
            return;
        }
        let old_label = before.map_or_else(|| "/dev/null".into(), |_| format!("a/{rel}"));
        let new_label = after.map_or_else(|| "/dev/null".into(), |_| format!("b/{rel}"));
        let before = before.unwrap_or_default();
        let after_size = after.map_or(0, |file| file.bytes);
        let after = after.map_or(&[][..], |file| file.prefix.as_slice());
        let clipped = before.len() > DIFF_MAX || after_size > after.len() as u64;
        let old = diff_text(
            &before[..before.len().min(DIFF_MAX)],
            before.len() > DIFF_MAX,
        );
        let new = diff_text(after, after_size > after.len() as u64);
        match (old, new) {
            (Some(old), Some(new)) => {
                let diff = TextDiff::configure()
                    .timeout(Duration::from_millis(50))
                    .diff_lines(old, new);
                if old == new {
                    let _ = writeln!(self, "--- {old_label}\n+++ {new_label}");
                } else {
                    let _ = write!(
                        self,
                        "{}",
                        diff.unified_diff().header(&old_label, &new_label)
                    );
                }
                self.clipped |= clipped;
            }
            _ => {
                let _ = writeln!(self, "Binary files {old_label} and {new_label} differ");
            }
        }
    }

    fn finish(mut self) -> String {
        if self.clipped || self.full {
            self.text.push_str(TRUNCATED);
        }
        self.text
    }
}

fn diff_text(bytes: &[u8], clipped: bool) -> Option<&str> {
    if bytes.contains(&0) {
        return None;
    }
    match std::str::from_utf8(bytes) {
        Ok(text) => Some(text),
        Err(err) if clipped && err.error_len().is_none() => {
            std::str::from_utf8(&bytes[..err.valid_up_to()]).ok()
        }
        Err(_) => None,
    }
}

impl fmt::Write for DiffBuffer {
    fn write_str(&mut self, value: &str) -> fmt::Result {
        let cap = DIFF_MAX - TRUNCATED.len() - self.text.len();
        if value.len() > cap {
            self.text.push_str(&value[..value.floor_char_boundary(cap)]);
            self.full = true;
            return Err(fmt::Error);
        }
        self.text.push_str(value);
        Ok(())
    }
}
