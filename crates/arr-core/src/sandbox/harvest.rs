use std::{
    collections::{BTreeMap, BTreeSet},
    fmt::{self, Write as _},
    fs::{self, File, Metadata},
    io::{self, BufRead, BufReader, Write},
    path::{Path, PathBuf},
    time::Duration,
};

use sha2::{Digest, Sha256};
use similar::TextDiff;

use crate::{
    error::AppError,
    ipc::dto::{SandboxChangeKind, SandboxOutputView},
    storage::Storage,
};

use super::{
    file_error, path,
    seed::{MAX_OVERLAY, OVERLAY_FILE},
    violation, FilesystemSandboxStore, HarvestCtx, HarvestOutput, HarvestReport, Overlay,
};

const DIFF_MAX: usize = 64 * 1024;
const TRUNCATED: &str = "\n[Sandbox diff truncated at 64 KiB]\n";
const RETENTION_MS: i64 = 14 * 24 * 60 * 60 * 1000;

impl FilesystemSandboxStore {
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
            run_id: identity.run_id.clone(),
            card_key: identity.card_key.clone(),
            task_card_id: ctx.task_card_id.clone(),
            step_id: ctx.step_id.clone(),
            attempt: identity.number,
            seed_manifest_sha256: hex::encode(Sha256::digest(&seed_manifest)),
        })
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

struct Stage(PathBuf);

impl Stage {
    fn new(card: &Path, destination: &Path) -> Result<Self, AppError> {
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
