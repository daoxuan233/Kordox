use crate::git;
use arr_cnp::{
    crypto::sha256,
    error::{AppError, ErrorCode},
    node::*,
};
use arr_mod_context::secure_fs::Dir;
#[cfg(test)]
use arr_node_wire::capture_trace;
use arr_node_wire::{io_error, span_id, wire::protocol_error};
use base64::{prelude::BASE64_STANDARD, Engine};
use std::path::{Path, PathBuf};
use tokio::{
    fs,
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt},
};

pub struct Workspace {
    dir: PathBuf,
    context_store: PathBuf,
    #[cfg(test)]
    capture_trace: capture_trace::Trace,
    #[cfg(test)]
    stop_at_leaf: Option<arr_kernel_api::context::ObjectId>,
    #[cfg(all(test, unix))]
    unlinks:
        std::sync::Arc<std::sync::Mutex<Vec<arr_mod_context::secure_fs::release_probe::Unlink>>>,
}

/// Hold the task directory open until the child exits, including on spawn failure.
pub struct PromptFile(Dir);

impl PromptFile {
    pub fn stage_probe(base: &Path, text: &str) -> Result<Self, AppError> {
        Self::stage(
            Dir::open(base, false).map_err(io_error("Invalid probe directory"))?,
            text,
        )
    }

    fn stage(task: Dir, text: &str) -> Result<Self, AppError> {
        use std::io::Write;
        let io = |_| AppError::new(ErrorCode::NodeUnavailable, "Could not prepare node prompt");
        let mut file = task.new_file("prompt.txt").map_err(io)?;
        let prompt = Self(task);
        let written = file.write_all(text.as_bytes());
        drop(file);
        written.map_err(io)?;
        Ok(prompt)
    }
}

impl Drop for PromptFile {
    fn drop(&mut self) {
        // Discard retries cleanup if the OS still has a reader open.
        let _ = self.0.remove_file("prompt.txt");
    }
}

impl Workspace {
    pub fn new(root: &Path, owner: &str, id: &str) -> Result<Self, AppError> {
        Ok(Self {
            dir: root.join("tasks").join(owner).join(span_id(id)?),
            context_store: root.join("context-peers").join(owner),
            #[cfg(test)]
            capture_trace: Default::default(),
            #[cfg(test)]
            stop_at_leaf: None,
            #[cfg(all(test, unix))]
            unlinks: Default::default(),
        })
    }

    pub fn checkout(&self) -> PathBuf {
        self.dir.join("work")
    }

    pub async fn verify_input(&self, sha: &str) -> Result<PathBuf, AppError> {
        if self.base().await? != sha || git::head(&self.checkout()).await? != sha {
            return Err(git::conflict(
                "Verifier input does not match the harvest commit",
            ));
        }
        // Use the span reservation to prevent restarting a mutable verifier checkout.
        self.begin(&RunStart {
            span_id: self
                .dir
                .file_name()
                .and_then(|id| id.to_str())
                .ok_or_else(protocol_error)?
                .into(),
            driver_id: String::new(),
            model: String::new(),
            effort: arr_cnp::types::Effort::Low,
            prompt: String::new(),
            write_scope: WriteScope::ReadOnly,
            allowed_paths: None,
            workspace_ref: self
                .dir
                .file_name()
                .and_then(|id| id.to_str())
                .map(str::to_owned),
        })
        .await
    }

    pub fn stage_prompt(&self, text: &str) -> Result<PromptFile, AppError> {
        let task = Dir::open(&self.dir, false).map_err(io_error("Invalid task directory"))?;
        task.child("work", false)
            .map_err(io_error("Invalid node checkout"))?;
        PromptFile::stage(task, text)
    }

    pub async fn readback(&self) -> Result<RunStatus, AppError> {
        let bytes = fs::read(self.dir.join("status.json")).await.map_err(|_| {
            AppError::new(ErrorCode::NotFound, "Node task has no recorded execution")
        })?;
        serde_json::from_slice(&bytes).map_err(|_| protocol_error())
    }

    pub async fn begin(&self, run: &RunStart) -> Result<PathBuf, AppError> {
        fs::create_dir_all(&self.dir)
            .await
            .map_err(io_error("Could not create node task"))?;
        let cwd = self.checkout();
        if run.write_scope == WriteScope::WorkspaceWrite {
            let task = arr_mod_context::secure_fs::Dir::open(&self.dir, false)
                .map_err(io_error("Could not validate context reservation"))?;
            if crate::context::reservation(&task)?.is_some() {
                return Err(git::conflict("A context bundle requires a read-only job"));
            }
        }
        if self.dir.join("incoming").exists() && !self.dir.join("base").is_file() {
            return Err(bundle_incomplete(
                "Commit the bundle before starting the job",
            ));
        }
        if (run.write_scope == WriteScope::WorkspaceWrite || run.workspace_ref.is_some())
            && (run.workspace_ref.as_deref() != Some(run.span_id.as_str())
                || !self.dir.join("base").is_file())
        {
            return Err(git::conflict(
                "A synchronized workspace is required for writes",
            ));
        }
        if !cwd.is_dir() {
            fs::create_dir(&cwd)
                .await
                .map_err(io_error("Could not create isolated working directory"))?;
        }
        let mut file = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(self.dir.join("status.json"))
            .await
            .map_err(|error| {
                if error.kind() == std::io::ErrorKind::AlreadyExists {
                    AppError::new(
                        ErrorCode::RemoteResultUnknown,
                        "Span already accepted; read back its status",
                    )
                } else {
                    io_error("Could not reserve span")(error)
                }
            })?;
        let status = RunStatus {
            span_id: run.span_id.clone(),
            state: RunState::Running,
            error: None,
        };
        file.write_all(&serde_json::to_vec(&status).map_err(|_| protocol_error())?)
            .await
            .map_err(io_error("Could not record span"))?;
        file.sync_all()
            .await
            .map_err(io_error("Could not flush span state"))?;
        Ok(cwd)
    }

    pub async fn save_status(&self, status: &RunStatus) -> Result<(), AppError> {
        let next = self.dir.join("status.next");
        fs::write(
            &next,
            serde_json::to_vec(status).map_err(|_| protocol_error())?,
        )
        .await
        .map_err(io_error("Could not save task status"))?;
        fs::rename(next, self.dir.join("status.json"))
            .await
            .map_err(io_error("Could not publish task status"))
    }

    pub async fn sync(&self, chunk: SyncBundle) -> Result<BundleProgress, AppError> {
        if !git::valid_oid(&chunk.base)
            || self.dir.join("status.json").exists()
            || self.dir.join("base").exists()
            || self.dir.join("incoming").exists()
        {
            return Err(git::conflict(
                "Task workspace is already reserved or has an invalid base",
            ));
        }
        let data = BASE64_STANDARD
            .decode(chunk.data)
            .map_err(|_| protocol_error())?;
        if data.is_empty() || data.len() > BUNDLE_CHUNK_BYTES {
            return Err(protocol_error());
        }
        let end = chunk
            .offset
            .checked_add(data.len() as u64)
            .filter(|end| *end <= MAX_BUNDLE_BYTES)
            .ok_or_else(protocol_error)?;
        fs::create_dir_all(&self.dir)
            .await
            .map_err(io_error("Could not create workspace staging"))?;
        let path = self.dir.join("input.bundle");
        let mut file = fs::OpenOptions::new()
            .create(true)
            .truncate(chunk.offset == 0)
            .write(true)
            .open(&path)
            .await
            .map_err(io_error("Could not open bundle"))?;
        if file
            .metadata()
            .await
            .map_err(io_error("Could not read bundle offset"))?
            .len()
            != chunk.offset
        {
            return Err(protocol_error());
        }
        file.seek(std::io::SeekFrom::Start(chunk.offset))
            .await
            .map_err(io_error("Could not seek bundle"))?;
        file.write_all(&data)
            .await
            .map_err(io_error("Could not append bundle chunk"))?;
        file.flush()
            .await
            .map_err(io_error("Could not flush bundle chunk"))?;
        drop(file);
        if chunk.done {
            let stage =
                tempfile::tempdir_in(&self.dir).map_err(io_error("Could not stage checkout"))?;
            git::checkout_bundle(stage.path(), &path, &chunk.base).await?;
            fs::rename(stage.path(), self.checkout())
                .await
                .map_err(io_error("Could not publish checkout"))?;
            fs::write(self.dir.join("base"), &chunk.base)
                .await
                .map_err(io_error("Could not record workspace base"))?;
            fs::remove_file(path)
                .await
                .map_err(io_error("Could not remove staged bundle"))?;
        }
        Ok(BundleProgress {
            next_offset: end,
            ready: chunk.done,
        })
    }

    fn check_manifest(&self, manifest: &BundleManifest) -> Result<(), AppError> {
        let count = manifest.bytes.div_ceil(BUNDLE_V2_CHUNK_BYTES as u64);
        if manifest.bytes == 0
            || manifest.bytes > MAX_BUNDLE_BYTES
            || !git::valid_oid(&manifest.base)
            || manifest.sha256.len() as u64 != count
            || manifest
                .sha256
                .iter()
                .any(|hash| hash.len() != 64 || !git::valid_oid(hash))
        {
            return Err(protocol_error());
        }
        if self.dir.join("status.json").exists() || self.dir.join("input.bundle").exists() {
            return Err(git::conflict("Workspace is already reserved"));
        }
        Ok(())
    }

    async fn ensure_manifest(
        &self,
        manifest: &BundleManifest,
        create: bool,
    ) -> Result<PathBuf, AppError> {
        self.check_manifest(manifest)?;
        let incoming = self.dir.join("incoming");
        let path = incoming.join("manifest.json");
        match fs::read(&path).await {
            Ok(data)
                if serde_json::from_slice::<BundleManifest>(&data)
                    .as_ref()
                    .ok()
                    == Some(manifest) => {}
            Ok(_) => return Err(bundle_incomplete("Workspace bundle manifest changed")),
            Err(error)
                if error.kind() == std::io::ErrorKind::NotFound
                    && create
                    && !self.dir.join("base").exists() =>
            {
                fs::create_dir_all(&incoming)
                    .await
                    .map_err(io_error("Could not stage bundle transfer"))?;
                publish_file(
                    &path,
                    &serde_json::to_vec(manifest).map_err(|_| protocol_error())?,
                )
                .await?;
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Err(bundle_incomplete("Workspace bundle manifest is missing"));
            }
            Err(error) => return Err(io_error("Could not read bundle manifest")(error)),
        }
        Ok(incoming)
    }

    pub async fn put(&self, req: BundlePut) -> Result<(), AppError> {
        let BundlePut { manifest, chunk } = req;
        let incoming = self.ensure_manifest(&manifest, chunk.is_none()).await?;
        if let Some(chunk) = chunk {
            let index = chunk.index as usize;
            let expected = manifest.sha256.get(index).ok_or_else(protocol_error)?;
            let bytes = BASE64_STANDARD
                .decode(chunk.data)
                .map_err(|_| protocol_error())?;
            if manifest.chunk_size(index) != Some(bytes.len()) || *expected != sha256(&bytes) {
                return Err(bundle_incomplete(
                    "Workspace bundle chunk hash or length did not match",
                ));
            }
            if !self.dir.join("base").exists() {
                publish_file(&incoming.join(format!("{index}.part")), &bytes).await?;
            }
        }
        Ok(())
    }

    pub async fn ack(&self, manifest: &BundleManifest) -> Result<BundleAck, AppError> {
        let incoming = self.ensure_manifest(manifest, false).await?;
        self.acknowledged(&incoming, manifest).await
    }

    async fn acknowledged(
        &self,
        incoming: &Path,
        manifest: &BundleManifest,
    ) -> Result<BundleAck, AppError> {
        if self.dir.join("base").exists() {
            if self.base().await? != manifest.base || !self.checkout().is_dir() {
                return Err(bundle_incomplete(
                    "Committed workspace does not match the manifest",
                ));
            }
            return Ok(BundleAck {
                received: vec![true; manifest.sha256.len()],
                ready: true,
            });
        }
        let mut received = Vec::with_capacity(manifest.sha256.len());
        for index in 0..manifest.sha256.len() {
            received.push(checked_part(incoming, manifest, index).await?.is_some());
        }
        Ok(BundleAck {
            received,
            ready: false,
        })
    }

    pub async fn commit(&self, manifest: &BundleManifest) -> Result<BundleProgress, AppError> {
        let incoming = self.ensure_manifest(manifest, false).await?;
        if self.dir.join("base").exists() {
            self.acknowledged(&incoming, manifest).await?;
        } else {
            let stage =
                tempfile::tempdir_in(&self.dir).map_err(io_error("Could not stage workspace"))?;
            let bundle = stage.path().join("workspace.bundle");
            let mut file = fs::File::create(&bundle)
                .await
                .map_err(io_error("Could not assemble bundle"))?;
            for index in 0..manifest.sha256.len() {
                let bytes = checked_part(&incoming, manifest, index)
                    .await?
                    .ok_or_else(|| {
                        bundle_incomplete("Workspace bundle is missing a valid chunk")
                    })?;
                file.write_all(&bytes)
                    .await
                    .map_err(io_error("Could not assemble bundle"))?;
            }
            file.sync_all()
                .await
                .map_err(io_error("Could not flush bundle"))?;
            drop(file);
            let checkout = stage.path().join("work");
            fs::create_dir(&checkout)
                .await
                .map_err(io_error("Could not stage checkout"))?;
            git::checkout_bundle(&checkout, &bundle, &manifest.base).await?;
            // A prior commit may have stopped between publishing the checkout and its marker.
            if self.checkout().exists() {
                let task = arr_mod_context::secure_fs::Dir::open(&self.dir, false)
                    .map_err(io_error("Could not check checkout reservation"))?;
                if crate::context::reservation(&task)?.is_some() {
                    return Err(git::conflict("Cannot reset a context-reserved checkout"));
                }
                fs::remove_dir_all(self.checkout())
                    .await
                    .map_err(io_error("Could not reset incomplete checkout"))?;
            }
            fs::rename(checkout, self.checkout())
                .await
                .map_err(io_error("Could not publish checkout"))?;
            publish_file(&self.dir.join("base"), manifest.base.as_bytes()).await?;
            for index in 0..manifest.sha256.len() {
                let _ = fs::remove_file(incoming.join(format!("{index}.part"))).await;
            }
        }
        Ok(BundleProgress {
            next_offset: manifest.bytes,
            ready: true,
        })
    }

    pub async fn capture(&self, scope: Option<&[String]>) -> Result<(), AppError> {
        let git = git::capture_git();
        #[cfg(test)]
        let git = arr_node_wire::git::Git(capture_trace::Observed(&self.capture_trace, git.0));
        let base = self.base().await?;
        let path = self.dir.clone();
        let creator = arr_mod_context::BundleStore::new(
            &self.context_store,
            arr_kernel_api::context::MIN_CHUNK_BYTES,
        );
        #[cfg(test)]
        let stop = self.stop_at_leaf;
        #[cfg(all(test, unix))]
        let unlinks = self.unlinks.clone();
        tokio::task::spawn_blocking(move || {
            let task = arr_mod_context::secure_fs::Dir::open(&path, false)
                .map_err(io_error("Could not open context state"))?;
            let receipt = task
                .receipt()
                .map_err(io_error("Could not read context receipt"))?;
            match (crate::context::reservation(&task)?, receipt) {
                (None, None) => Ok(()),
                (Some(id), Some(receipt))
                    if path.file_name().and_then(|s| s.to_str()) == Some(&receipt.attempt)
                        && receipt.bundle_dirs.len() == 1
                        && receipt.bundle_dirs[0].bundle_id == id =>
                {
                    let work = task
                        .child("work", false)
                        .map_err(io_error("Could not open checkout"))?;
                    let release = || creator.release_in(&work, &receipt);
                    #[cfg(test)]
                    let release = || match stop {
                        Some(id) => {
                            arr_mod_context::secure_fs::release_probe::with_stop(id, release)
                        }
                        None => release(),
                    };
                    #[cfg(all(test, unix))]
                    let release = || {
                        let (result, calls) =
                            arr_mod_context::secure_fs::release_probe::trace_unlinks(release);
                        *unlinks.lock().unwrap_or_else(|e| e.into_inner()) = calls;
                        result
                    };
                    release().map_err(|err| {
                        AppError::new(
                            ErrorCode::ContextBundleIncomplete,
                            format!("Cannot release context: {err}"),
                        )
                    })
                }
                _ => Err(bundle_incomplete(
                    "Missing or mismatched materialization receipt",
                )),
            }
        })
        .await
        .map_err(|_| bundle_incomplete("Context release interrupted"))??;
        let head = git.capture(&self.checkout(), &base).await?;
        git.verify_scope(&self.checkout(), &base, &head, scope)
            .await?;
        let actual = git
            .bundle(
                &self.checkout(),
                &self.dir.join("output.bundle"),
                Some(&base),
            )
            .await?;
        if actual != head {
            return Err(git::conflict("Node result changed during harvest"));
        }
        fs::write(self.dir.join("head"), head)
            .await
            .map_err(io_error("Could not save result commit"))
    }

    async fn base(&self) -> Result<String, AppError> {
        fs::read_to_string(self.dir.join("base"))
            .await
            .map_err(io_error("Workspace base unavailable"))
    }

    async fn result(&self) -> Result<(String, String), AppError> {
        let status = self.readback().await?;
        if status.state != RunState::Succeeded {
            return Err(git::conflict("Workspace result requires a successful run"));
        }
        Ok((
            self.base().await?,
            fs::read_to_string(self.dir.join("head"))
                .await
                .map_err(io_error("Workspace result unavailable"))?,
        ))
    }

    pub async fn diff(&self) -> Result<WorkspaceDiff, AppError> {
        let (base, head) = self.result().await?;
        git::diff(&self.checkout(), &base, &head).await
    }

    pub async fn harvest(&self, offset: u64) -> Result<BundleChunk, AppError> {
        let (base, head) = self.result().await?;
        let mut file = fs::File::open(self.dir.join("output.bundle"))
            .await
            .map_err(io_error("Result bundle unavailable"))?;
        let length = file
            .metadata()
            .await
            .map_err(io_error("Could not read bundle size"))?
            .len();
        if offset >= length || length > MAX_BUNDLE_BYTES {
            return Err(protocol_error());
        }
        let count = (length - offset).min(BUNDLE_CHUNK_BYTES as u64) as usize;
        let mut bytes = vec![0; count];
        file.seek(std::io::SeekFrom::Start(offset))
            .await
            .map_err(io_error("Could not seek bundle"))?;
        file.read_exact(&mut bytes)
            .await
            .map_err(io_error("Could not read bundle"))?;
        Ok(BundleChunk {
            base,
            head,
            offset,
            data: BASE64_STANDARD.encode(bytes),
            done: offset + count as u64 == length,
        })
    }

    pub fn discard(&self) -> Result<(), AppError> {
        // Keep the execution ledger so discarding a workspace cannot make a span retryable.
        match Dir::open(&self.dir, false).and_then(|task| task.remove_file("prompt.txt")) {
            Ok(()) => (),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
            Err(error) => return Err(io_error("Could not remove node prompt")(error)),
        }
        crate::context::discard_staging(&self.dir)?;
        let store = arr_mod_context::BundleStore::new(
            &self.context_store,
            arr_kernel_api::context::MIN_CHUNK_BYTES,
        );
        let attempt = self
            .dir
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(protocol_error)?;
        store.retire_checkout(&self.dir, attempt)?;
        match std::fs::remove_dir_all(self.checkout()) {
            Ok(()) => (),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
            Err(error) => return Err(io_error("Could not remove workspace")(error)),
        }
        crate::context::clear_reservation(&self.dir)?;
        match std::fs::remove_dir_all(self.dir.join("incoming")) {
            Ok(()) => (),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
            Err(error) => return Err(io_error("Could not remove bundle transfer")(error)),
        }
        for name in ["input.bundle", "output.bundle", "head", "base"] {
            match std::fs::remove_file(self.dir.join(name)) {
                Ok(()) => (),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
                Err(error) => return Err(io_error("Could not remove workspace artifact")(error)),
            }
        }
        match arr_mod_context::secure_fs::Dir::open(&self.dir, false) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            task => task
                .and_then(|dir| dir.sync())
                .map_err(io_error("Could not flush discarded task")),
        }
    }
}

async fn checked_part(
    dir: &Path,
    manifest: &BundleManifest,
    index: usize,
) -> Result<Option<Vec<u8>>, AppError> {
    let path = dir.join(format!("{index}.part"));
    let file = match fs::File::open(path).await {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(io_error("Could not read bundle chunk")(error)),
    };
    let mut bytes = Vec::new();
    file.take(BUNDLE_V2_CHUNK_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(io_error("Could not read bundle chunk"))?;
    Ok((manifest.chunk_size(index) == Some(bytes.len())
        && manifest.sha256[index] == sha256(&bytes))
    .then_some(bytes))
}

async fn publish_file(path: &Path, data: &[u8]) -> Result<(), AppError> {
    let temp = path.with_extension("next");
    let mut file = fs::File::create(&temp)
        .await
        .map_err(io_error("Could not stage bundle file"))?;
    file.write_all(data)
        .await
        .map_err(io_error("Could not write bundle file"))?;
    file.sync_all()
        .await
        .map_err(io_error("Could not flush bundle file"))?;
    drop(file);
    fs::rename(temp, path)
        .await
        .map_err(io_error("Could not publish bundle file"))
}

fn bundle_incomplete(message: &str) -> AppError {
    AppError::new(ErrorCode::ContextBundleIncomplete, message)
}

#[cfg(test)]
#[path = "../../../tools/test_support/context_leaf.rs"]
mod context_leaf;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discard_retries_task_flush_after_removing_artifacts(
    ) -> Result<(), Box<dyn std::error::Error>> {
        use arr_mod_context::secure_fs::{sync_probe::with_failure, Dir};
        let tmp = tempfile::tempdir()?;
        let root = dunce::canonicalize(tmp.path())?;
        let ws = Workspace::new(&root, "ssh", "one")?;
        ws.discard()?; // No task directory to flush.
        let task = Dir::open(&ws.dir, true)?;
        for name in ["work", "incoming", "context-incoming"] {
            task.child(name, true)?;
        }
        for name in [
            "context-reserved",
            "context-receipt.json",
            "input.bundle",
            "output.bundle",
            "prompt.txt",
            "head",
            "base",
            "status.json",
        ] {
            task.publish(name, b"fixture")?;
        }
        for _ in 0..2 {
            assert!(with_failure(&task, || ws.discard())?.is_err());
            assert_eq!(task.names()?, [std::ffi::OsString::from("status.json")]);
        }
        ws.discard()?;
        assert_eq!(task.read("status.json", 7)?, b"fixture");
        Ok(())
    }

    #[derive(Clone, Copy, Debug)]
    enum ReleaseCase {
        Unowned,
        AlteredReceipt,
        StaleAtEntry { directory: bool, move_aside: bool },
        Window { directory: bool, move_aside: bool },
        StopAfterCheck { directory: bool },
    }

    #[tokio::test]
    async fn capture_releases_only_owned_ctx() -> Result<(), Box<dyn std::error::Error>> {
        owned_ctx_case(ReleaseCase::Unowned).await?;
        owned_ctx_case(ReleaseCase::AlteredReceipt).await?;
        for directory in [false, true] {
            for move_aside in [false, true] {
                owned_ctx_case(ReleaseCase::StaleAtEntry {
                    directory,
                    move_aside,
                })
                .await?;
                owned_ctx_case(ReleaseCase::Window {
                    directory,
                    move_aside,
                })
                .await?;
            }
            owned_ctx_case(ReleaseCase::StopAfterCheck { directory }).await?;
        }
        Ok(())
    }

    async fn owned_ctx_case(case: ReleaseCase) -> Result<(), Box<dyn std::error::Error>> {
        use arr_kernel_api::context::{
            BundleInput, ContextBundleProvider, ContextSource, EntryKind, MIN_CHUNK_BYTES,
        };
        use arr_mod_context::{secure_fs::Dir, BundleStore};
        let temp = tempfile::tempdir()?;
        let root = dunce::canonicalize(temp.path())?;
        let mut ws = Workspace::new(&root, "ssh", "owned")?;
        let checkout = ws.checkout();
        std::fs::create_dir_all(&checkout)?;
        let run = |args: &[&str]| -> std::io::Result<Vec<u8>> {
            let output = std::process::Command::new("git")
                .current_dir(&checkout)
                .args(args)
                .output()?;
            if !output.status.success() {
                return Err(std::io::Error::other("fixture git failed"));
            }
            Ok(output.stdout)
        };
        run(&["init", "-q"])?;
        run(&[
            "-c",
            "user.name=fixture",
            "-c",
            "user.email=f@localhost",
            "commit",
            "--allow-empty",
            "-qm",
            "base",
        ])?;
        let head = run(&["rev-parse", "HEAD"])?;
        let base = std::str::from_utf8(&head)?.trim_end();
        run(&["read-tree", "HEAD"])?;
        std::fs::write(ws.dir.join("base"), base)?;
        let store = BundleStore::new(&ws.context_store, MIN_CHUNK_BYTES);
        let manifest = store.build(
            None,
            vec![BundleInput {
                path: "nested/input.md".into(),
                kind: EntryKind::Doc,
                source: ContextSource::Bytes(b"evidence".to_vec()),
            }],
        )?;
        let dest = checkout.join(".kordox/ctx").join(&manifest.bundle_id);
        std::fs::create_dir_all(&dest)?;
        std::fs::write(dest.join("keep"), b"existing")?;
        let state = Dir::open(&ws.dir, false)?;
        let work = state.child("work", false)?;
        assert!(store
            .materialize_in(&manifest, &work, "owned", &state)
            .is_err());
        assert!(state.receipt()?.is_none());
        assert_eq!(std::fs::read(dest.join("keep"))?, b"existing");
        std::fs::rename(&dest, root.join("prior"))?;
        store.materialize_in(&manifest, &work, "owned", &state)?;
        state.publish("context-reserved", manifest.bundle_id.as_bytes())?;
        let receipt = state.receipt()?.ok_or("missing persisted receipt")?;
        let mut window = None;
        let change = match case {
            ReleaseCase::AlteredReceipt => {
                let mut altered = receipt.clone();
                altered.created_ctx = !altered.created_ctx;
                state.publish("context-receipt.json", &serde_json::to_vec(&altered)?)?;
                None
            }
            ReleaseCase::Window {
                directory,
                move_aside,
            } => {
                window = Some(context_leaf::Window::arm(
                    dest.clone(),
                    ws.dir.clone(),
                    &receipt,
                    directory,
                    move_aside,
                )?);
                None
            }
            ReleaseCase::StaleAtEntry {
                directory,
                move_aside,
            } => Some(context_leaf::StaleLeaf::prepare(
                &dest, &ws.dir, &receipt, directory, move_aside,
            )?),
            ReleaseCase::StopAfterCheck { directory } => {
                let rel = context_leaf::relative(directory);
                ws.stop_at_leaf = Some(receipt.bundle_dirs[0].leaves[rel].id);
                None
            }
            ReleaseCase::Unowned => {
                std::fs::write(dest.join("stray"), b"outside receipt")?;
                None
            }
        };
        let refs = run(&["show-ref"])?;
        let cached = run(&["diff", "--cached", "--name-only"])?;
        let index = checkout.join(".git/index");
        let before = std::fs::read(&index)?;
        let err = ws
            .capture(None)
            .await
            .err()
            .ok_or("unowned entry was captured")?;
        assert_eq!(err.code, ErrorCode::ContextBundleIncomplete);
        ws.capture_trace
            .check(&format!("Workspace::capture: {case:?}"), (0, 0, 0));
        assert_eq!(std::fs::read(index)?, before);
        assert_eq!(run(&["diff", "--cached", "--name-only"])?, cached);
        assert_eq!(run(&["show-ref"])?, refs);
        assert_eq!(run(&["rev-parse", "HEAD"])?, head);
        assert!(!ws.dir.join("head").exists());
        assert!(!ws.dir.join("output.bundle").exists());
        if matches!(case, ReleaseCase::AlteredReceipt) {
            assert_eq!(std::fs::read(dest.join("nested/input.md"))?, b"evidence");
            return Ok(());
        }
        if let Some(window) = window {
            let ids = window.check(&checkout)?;
            #[cfg(unix)]
            assert!(ws
                .unlinks
                .lock()
                .map_err(|_| "unlink recorder poisoned")?
                .iter()
                .all(|call| call.target.is_some_and(|id| !ids.contains(&id))));
            #[cfg(not(unix))]
            let _ = ids;
            return Ok(());
        }
        if let Some(change) = change {
            change.check(&checkout)?;
            #[cfg(unix)]
            assert!(
                ws.unlinks
                    .lock()
                    .map_err(|_| "unlink recorder poisoned")?
                    .is_empty(),
                "release must reject a stale receipt before any unlink"
            );
            return Ok(());
        }
        if let ReleaseCase::StopAfterCheck { directory } = case {
            context_leaf::check_interrupted(&dest, &receipt, directory)?;
            #[cfg(unix)]
            {
                let calls = ws.unlinks.lock().map_err(|_| "unlink recorder poisoned")?;
                assert!(
                    !calls.is_empty(),
                    "expected the staging directory to be retired"
                );
                assert!(calls
                    .iter()
                    .all(|call| call.target.is_some() && call.target != ws.stop_at_leaf));
            }
            context_leaf::check_no_staging(&checkout)?;
            return Ok(());
        }
        assert_eq!(std::fs::read(dest.join("stray"))?, b"outside receipt");
        std::fs::remove_file(dest.join("stray"))?;
        std::fs::write(checkout.join("result.txt"), b"result")?;
        ws.capture(None).await?;
        ws.capture_trace
            .check("Workspace::capture: owned", (1, 1, 1));
        assert!(!dest.exists() && checkout.join(".kordox/ctx").is_dir());
        assert_eq!(
            run(&["ls-tree", "-r", "--name-only", "HEAD"])?,
            b"result.txt\n"
        );
        Ok(())
    }

    #[tokio::test]
    async fn writable_jobs_cannot_consume_a_context_reserved_workspace(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        let span = "mixed-review";
        let workspace = Workspace::new(&root, "ssh", span)?;
        fs::create_dir_all(workspace.checkout()).await?;
        fs::write(workspace.dir.join("base"), "a".repeat(40)).await?;
        let task = arr_mod_context::secure_fs::Dir::open(&workspace.dir, false)?;
        task.publish("context-reserved", &[b'a'; 64])?;
        let mut run = RunStart {
            span_id: span.into(),
            driver_id: "codex".into(),
            model: "fixture".into(),
            effort: arr_cnp::types::Effort::High,
            prompt: "Review independently".into(),
            workspace_ref: Some(span.into()),
            allowed_paths: None,
            write_scope: WriteScope::WorkspaceWrite,
        };
        let error = workspace
            .begin(&run)
            .await
            .err()
            .ok_or("writable job unexpectedly accepted")?;
        assert!(error.message.contains("requires a read-only job"));
        assert!(!workspace.dir.join("status.json").exists());
        run.write_scope = WriteScope::ReadOnly;
        assert_eq!(workspace.begin(&run).await?, workspace.checkout());
        Ok(())
    }

    #[tokio::test]
    async fn resume_revalidates_stored_chunks_and_refuses_changed_manifest(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let root = tempfile::tempdir()?;
        let span = "resume-fixture";
        let workspace = Workspace::new(root.path(), "controller", span)?;
        let bytes = vec![42; BUNDLE_V2_CHUNK_BYTES];
        let tail = b"tail";
        let manifest = BundleManifest {
            span_id: span.into(),
            base: "a".repeat(40),
            bytes: (bytes.len() + tail.len()) as u64,
            sha256: vec![sha256(&bytes), sha256(tail)],
        };
        workspace
            .put(BundlePut {
                manifest: manifest.clone(),
                chunk: None,
            })
            .await?;
        let first = || BundlePut {
            manifest: manifest.clone(),
            chunk: Some(BundlePart {
                index: 0,
                data: BASE64_STANDARD.encode(&bytes),
            }),
        };
        workspace.put(first()).await?;
        let resumed = Workspace::new(root.path(), "controller", span)?;
        assert_eq!(resumed.ack(&manifest).await?.received, [true, false]);
        let mut changed = manifest.clone();
        changed.base = "b".repeat(40);
        let error = resumed
            .put(BundlePut {
                manifest: changed,
                chunk: None,
            })
            .await
            .err()
            .ok_or_else(|| std::io::Error::other("changed manifest accepted"))?;
        assert_eq!(error.code, ErrorCode::ContextBundleIncomplete);

        fs::write(resumed.dir.join("incoming/0.part"), b"corrupt").await?;
        assert_eq!(resumed.ack(&manifest).await?.received, [false, false]);
        let error = resumed
            .commit(&manifest)
            .await
            .err()
            .ok_or_else(|| std::io::Error::other("corrupt chunk accepted"))?;
        assert_eq!(error.code, ErrorCode::ContextBundleIncomplete);
        assert!(!resumed.checkout().exists());
        resumed.put(first()).await?;
        assert_eq!(resumed.ack(&manifest).await?.received, [true, false]);
        Ok(())
    }
}
