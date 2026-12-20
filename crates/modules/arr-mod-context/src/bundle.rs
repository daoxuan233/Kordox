use std::{
    collections::BTreeSet,
    fs::File,
    io::{self, Cursor, Read, Seek, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, SystemTime},
};

use crate::secure_fs::{Dir, RECEIPT_LIMIT};

use arr_kernel_api::{
    context::{
        incomplete, BundleInput, ContextBundleProvider, ContextEntry, ContextManifest,
        ContextSource, EntryKind, ManagedBundle, MaterializeReceipt, ObjectId, MAX_CHUNK_BYTES,
        MIN_CHUNK_BYTES, RETENTION_MS,
    },
    AppError, ErrorCode,
};

const LARGE_BINARY: u64 = 128 * 1024 * 1024;
const MAX_BUNDLE_BYTES: u64 = 512 * 1024 * 1024;
const MAX_ENTRIES: usize = 1024;
const MAX_LEAVES: usize = 16 * MAX_ENTRIES;
const JOURNAL_LIMIT: usize = RECEIPT_LIMIT + 1024;
#[cfg(test)]
thread_local! {
    static PUBLICATION_STOP: std::cell::Cell<u8> = const { std::cell::Cell::new(0) };
}
#[cfg(test)]
fn publication_checkpoint(point: u8) -> Result<(), AppError> {
    if PUBLICATION_STOP.get() == point {
        PUBLICATION_STOP.set(0);
        return Err(incomplete());
    }
    Ok(())
}
pub const MAX_COMPRESSED_BYTES: usize = MAX_CHUNK_BYTES + 128 * 1024;

pub fn compressed_limit(size: usize) -> usize {
    zstd::zstd_safe::compress_bound(size).min(MAX_COMPRESSED_BYTES)
}

pub struct BundleStore {
    chunks: PathBuf,
    chunk_size: usize,
    last_prune: Mutex<Option<SystemTime>>,
}

// This journal lives in the creator's private store, never in the task ledger.
// The immutable entry is installed by exclusive rename before the checkout rename.
#[derive(serde::Serialize, serde::Deserialize)]
struct Publication {
    state: ObjectId,
    stage: String,
    receipt: MaterializeReceipt,
}

struct CachedChunk {
    file: File,
    compressed: Vec<u8>,
    plain: Vec<u8>,
}

impl CachedChunk {
    fn touch(&self) -> Result<(), AppError> {
        self.file.set_modified(SystemTime::now()).map_err(io_error)
    }
}

impl BundleStore {
    pub fn new(data_dir: &Path, chunk_size: usize) -> Self {
        Self {
            chunks: data_dir.join("bundles/chunks"),
            chunk_size,
            last_prune: Mutex::new(None),
        }
    }

    fn chunk_path(&self, hash: &str) -> Result<PathBuf, AppError> {
        if !is_hash(hash) {
            return Err(incomplete());
        }
        Ok(self.chunks.join(&hash[..2]).join(format!("{hash}.zst")))
    }

    pub fn has_chunk(&self, hash: &str, size: usize) -> Result<bool, AppError> {
        match self.read_chunk(hash, size)? {
            Some(chunk) => {
                chunk.touch()?;
                Ok(true)
            }
            None => Ok(false),
        }
    }

    fn read_chunk(&self, hash: &str, size: usize) -> Result<Option<CachedChunk>, AppError> {
        let path = self.chunk_path(hash)?;
        let mut file = match open_path(&path, true) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(io_error(error)),
        };
        let mut compressed = Vec::new();
        (&mut file)
            .take(MAX_COMPRESSED_BYTES as u64 + 1)
            .read_to_end(&mut compressed)
            .map_err(io_error)?;
        Ok(decode_chunk(hash, size, &compressed)
            .ok()
            .map(|plain| CachedChunk {
                file,
                compressed,
                plain,
            }))
    }

    pub fn accept_chunk(&self, hash: &str, size: usize, compressed: &[u8]) -> Result<(), AppError> {
        decode_chunk(hash, size, compressed)?;
        self.publish_chunk(hash, compressed)
    }

    fn publish_chunk(&self, hash: &str, compressed: &[u8]) -> Result<(), AppError> {
        let path = self.chunk_path(hash)?;
        let parent = path.parent().ok_or_else(incomplete)?;
        Dir::open(parent, true)
            .and_then(|dir| dir.publish(&format!("{hash}.zst"), compressed))
            .map_err(io_error)
    }

    pub fn prune(&self, now: SystemTime) -> Result<usize, AppError> {
        self.prune_except(now, &BTreeSet::new())
    }

    pub fn prune_except(
        &self,
        now: SystemTime,
        pinned: &BTreeSet<String>,
    ) -> Result<usize, AppError> {
        let buckets = match Dir::open(&self.chunks, false) {
            Ok(buckets) => buckets,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(0),
            Err(error) => return Err(io_error(error)),
        };
        let mut removed = 0;
        for name in buckets.names().map_err(io_error)? {
            if !name
                .to_str()
                .is_some_and(|name| name.len() == 2 && is_hex(name))
            {
                continue;
            }
            let Ok(bucket) = buckets.child(name, false) else {
                continue;
            };
            for name in bucket.names().map_err(io_error)? {
                if name
                    .to_str()
                    .and_then(|n| n.strip_suffix(".zst"))
                    .is_some_and(|h| pinned.contains(h))
                {
                    continue;
                }
                if !name.to_str().is_some_and(|name| {
                    name.strip_suffix(".zst").is_some_and(is_hash) || name.starts_with(".stage-")
                }) {
                    continue;
                }
                let Ok(file) = bucket.open_file(&name, false) else {
                    continue;
                };
                let modified = file
                    .metadata()
                    .and_then(|meta| meta.modified())
                    .map_err(io_error)?;
                drop(file);
                if now
                    .duration_since(modified)
                    .is_ok_and(|age| age >= Duration::from_millis(RETENTION_MS as u64))
                {
                    match bucket.remove_file(name) {
                        Ok(()) => removed += 1,
                        Err(error) if error.kind() == io::ErrorKind::NotFound => (),
                        Err(error) => return Err(io_error(error)),
                    }
                }
            }
        }
        Ok(removed)
    }

    pub(crate) fn prune_if_due(&self) -> Result<(), AppError> {
        let now = SystemTime::now();
        let mut last = self.last_prune.lock().map_err(|_| incomplete())?;
        if last.is_none_or(|time| {
            now.duration_since(time)
                .is_ok_and(|age| age.as_secs() >= 86_400)
        }) {
            self.prune(now)?;
            *last = Some(now);
        }
        Ok(())
    }
}

impl ContextBundleProvider for BundleStore {
    fn open_review_input(&self, path: &Path) -> Result<File, AppError> {
        open_path(path, false).map_err(io_error)
    }

    fn build(
        &self,
        base_sha: Option<String>,
        inputs: Vec<BundleInput>,
    ) -> Result<ContextManifest, AppError> {
        if !(MIN_CHUNK_BYTES..=MAX_CHUNK_BYTES).contains(&self.chunk_size)
            || inputs.len() > MAX_ENTRIES
        {
            return Err(incomplete());
        }
        self.prune_if_due()?;
        let mut manifest = ContextManifest {
            schema: 1,
            bundle_id: String::new(),
            base_sha,
            chunk_size: self.chunk_size,
            entries: Vec::with_capacity(inputs.len()),
        };
        let mut total = 0;
        let mut buffer = vec![0; self.chunk_size];
        for input in inputs {
            let mut path = input.path;
            validate_path(&path, input.kind)?;
            let (mut reader, mut binary, declared_size): (Box<dyn Read>, bool, u64) =
                match input.source {
                    ContextSource::Bytes(bytes) => {
                        let size = bytes.len() as u64;
                        let binary = bytes.contains(&0) || std::str::from_utf8(&bytes).is_err();
                        (Box::new(Cursor::new(bytes)), binary, size)
                    }
                    ContextSource::File {
                        path: source,
                        binary,
                    } => {
                        let mut file = open_path(&source, false).map_err(io_error)?;
                        let size = file.metadata().map_err(io_error)?.len();
                        let binary = binary
                            || (size > LARGE_BINARY
                                && !stream_is_text(&mut file, MAX_BUNDLE_BYTES + 1)?);
                        file.rewind().map_err(io_error)?;
                        (Box::new(file), binary, size)
                    }
                };
            if binary && declared_size > LARGE_BINARY {
                let pointer = format!("External binary: {path}\nSize: {declared_size} bytes\n");
                path.push_str(".kordox-pointer");
                reader = Box::new(Cursor::new(pointer.into_bytes()));
                binary = false;
            } else if declared_size > MAX_BUNDLE_BYTES {
                return Err(incomplete());
            }
            let mut hasher = blake3::Hasher::new();
            let mut probe = TextProbe::default();
            let mut chunks = Vec::new();
            let mut size = 0;
            loop {
                let mut used = 0;
                while used < buffer.len() {
                    let n = reader.read(&mut buffer[used..]).map_err(io_error)?;
                    if n == 0 {
                        break;
                    }
                    used += n;
                }
                if used == 0 {
                    break;
                }
                total += used as u64;
                if total > MAX_BUNDLE_BYTES {
                    return Err(incomplete());
                }
                let bytes = &buffer[..used];
                probe.push(bytes);
                size += used as u64;
                if size > LARGE_BINARY && (binary || probe.invalid) {
                    return Err(incomplete());
                }
                let hash = digest(bytes);
                if !self.has_chunk(&hash, used)? {
                    let compressed = zstd::bulk::compress(bytes, 3).map_err(io_error)?;
                    self.publish_chunk(&hash, &compressed)?;
                }
                hasher.update(bytes);
                chunks.push(hash);
                if used < buffer.len() {
                    break;
                }
            }
            binary |= !probe.is_text();
            if size > LARGE_BINARY && binary {
                return Err(incomplete());
            }
            manifest.entries.push(ContextEntry {
                path,
                kind: input.kind,
                size,
                binary,
                blake3: hasher.finalize().to_hex().to_string(),
                chunks,
            });
        }
        manifest
            .entries
            .sort_unstable_by(|a, b| a.path.cmp(&b.path));
        manifest.bundle_id = manifest_id(&manifest)?;
        validate_manifest(&manifest)?;
        Ok(manifest)
    }

    fn compressed_chunk(&self, hash: &str, size: usize) -> Result<Vec<u8>, AppError> {
        let chunk = self.read_chunk(hash, size)?.ok_or_else(incomplete)?;
        chunk.touch()?;
        Ok(chunk.compressed)
    }

    fn materialize(
        &self,
        manifest: &ContextManifest,
        worktree: &Path,
        attempt: &str,
        state: &Path,
    ) -> Result<MaterializeReceipt, AppError> {
        self.materialize_in(
            manifest,
            &Dir::open(worktree, false).map_err(io_error)?,
            attempt,
            &Dir::open(state, false).map_err(io_error)?,
        )
    }

    fn release(&self, worktree: &Path, receipt: &MaterializeReceipt) -> Result<(), AppError> {
        self.release_in(&Dir::open(worktree, false).map_err(io_error)?, receipt)
    }
}

impl BundleStore {
    fn ledger_dir(&self, name: &str, create: bool) -> io::Result<Dir> {
        let data_path = self
            .chunks
            .parent()
            .and_then(Path::parent)
            .ok_or_else(crate::secure_fs::unsafe_entry)?;
        let data = Dir::open(data_path, create)?;
        let bundles = data.child("bundles", create)?;
        let dir = bundles.child(name, create)?;
        if create {
            // A concurrent creator may have installed either name but not
            // yet reached its parent flush. Complete both barriers ourselves.
            bundles.sync()?;
            data.sync()?;
        }
        Ok(dir)
    }

    fn publication_key(work: &Dir, attempt: &str) -> Result<String, AppError> {
        Ok(digest(
            &serde_json::to_vec(&(work.id().map_err(io_error)?, attempt))
                .map_err(|_| incomplete())?,
        ))
    }

    fn publication_slot(
        &self,
        work: &Dir,
        attempt: &str,
        create: bool,
    ) -> Result<(Dir, String), AppError> {
        Ok((
            self.ledger_dir("creations", create).map_err(io_error)?,
            Self::publication_key(work, attempt)?,
        ))
    }

    // Creator-owned 0700 directory / 0600 file on Unix; on Windows the node
    // data directory's private ACL is inherited. Never accept a key from task state.
    fn signing_key(&self, create: bool) -> Result<[u8; 32], AppError> {
        let parent = self.ledger_dir("authority", create).map_err(io_error)?;
        let dir = match parent.child("v1", false) {
            Ok(dir) => dir,
            Err(e) if create && e.kind() == io::ErrorKind::NotFound => {
                let mut key = [0; 32];
                getrandom::fill(&mut key).map_err(|_| incomplete())?;
                let (name, tmp) = parent.staging().map_err(io_error)?;
                tmp.publish("material", &key).map_err(io_error)?;
                drop(tmp);
                if let Err(error) = parent.publish_dir(&name, "v1") {
                    parent
                        .child(&name, false)
                        .and_then(|d| d.remove_file("material"))
                        .and_then(|()| parent.remove_dir(name))
                        .map_err(io_error)?;
                    if parent.child("v1", false).is_err() {
                        return Err(io_error(error));
                    }
                }
                parent.child("v1", false).map_err(io_error)?
            }
            Err(e) => return Err(io_error(e)),
        };
        if create {
            parent.sync().map_err(io_error)?;
        }
        dir.read("material", 32)
            .map_err(io_error)?
            .try_into()
            .map_err(|_| incomplete())
    }

    fn publication(&self, dir: &Dir) -> Result<Publication, AppError> {
        let bytes = dir.read("publication", JOURNAL_LIMIT).map_err(io_error)?;
        let (tag, data) = bytes.split_at_checked(32).ok_or_else(incomplete)?;
        if blake3::keyed_hash(&self.signing_key(false)?, data)
            != blake3::Hash::from_bytes(tag.try_into().map_err(|_| incomplete())?)
        {
            return Err(incomplete());
        }
        serde_json::from_slice(data).map_err(|_| incomplete())
    }

    pub fn release_in(&self, work: &Dir, receipt: &MaterializeReceipt) -> Result<(), AppError> {
        let (records, key) = self.publication_slot(work, &receipt.attempt, false)?;
        let record = records.child(&key, false).map_err(io_error)?;
        let created = self.publication(&record)?;
        if &created.receipt != receipt {
            return Err(incomplete());
        }
        work.release(&created.receipt, &records).map_err(io_error)?;
        Self::retire_record(&records, &key, record).map_err(io_error)
    }

    fn retire_record(records: &Dir, key: &str, record: Dir) -> io::Result<()> {
        match record.remove_file("publication") {
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            result => result?,
        }
        record.sync()?;
        drop(record);
        match records.remove_dir(key) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            result => result?,
        }
        records.sync()
    }

    /// The node holds the span lock and is discarding the whole checkout.
    /// Revoke the private record before losing the root handle needed to find it.
    pub fn retire_checkout(&self, task_path: &Path, attempt: &str) -> Result<(), AppError> {
        let lookup = || -> io::Result<_> {
            let records = self.ledger_dir("creations", false)?;
            let task = Dir::open(task_path, false)?;
            let work = task.child("work", false)?;
            Ok((records, task, work))
        };
        let (records, task, work) = match lookup() {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            other => other.map_err(io_error)?,
        };
        let key = Self::publication_key(&work, attempt)?;
        let record = match records.child(&key, false) {
            // The unlink can be visible before its directory barrier succeeds.
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                return records.sync().map_err(io_error)
            }
            other => other.map_err(io_error)?,
        };
        // An empty slot is an interrupted retirement. No task-controlled
        // receipt or directory name ever selects another checkout's record.
        if !record.names().map_err(io_error)?.is_empty() {
            let p = self.publication(&record)?;
            if p.state != task.id().map_err(io_error)?
                || p.receipt.attempt != attempt
                || p.receipt.dir_ids[0] != work.id().map_err(io_error)?
            {
                return Err(incomplete());
            }
        }
        Self::retire_record(&records, &key, record).map_err(io_error)
    }

    /// A standalone extraction can be verified again, but grants no deletion receipt.
    pub fn materialize(
        &self,
        manifest: &ContextManifest,
        worktree: &Path,
    ) -> Result<PathBuf, AppError> {
        let dir = Dir::open(worktree, false).map_err(io_error)?;
        let root_id = dir.id().map_err(io_error)?;
        let key =
            digest(&serde_json::to_vec(&(root_id, &manifest.bundle_id)).map_err(|_| incomplete())?);
        let records = self.chunks.with_file_name("receipts").join(&key);
        let state = Dir::open(&records, true).map_err(io_error)?;
        self.materialize_in(manifest, &dir, &key, &state)?;
        Ok(worktree.join(".kordox/ctx").join(&manifest.bundle_id))
    }

    pub fn materialize_in(
        &self,
        manifest: &ContextManifest,
        work: &Dir,
        attempt: &str,
        state: &Dir,
    ) -> Result<MaterializeReceipt, AppError> {
        validate_manifest(manifest)?;
        if attempt.is_empty() || attempt.len() > 1024 {
            return Err(incomplete());
        }
        let (records, key) = self.publication_slot(work, attempt, true)?;
        let prior = match records.child(&key, false) {
            Ok(record) => Some(self.publication(&record)?),
            Err(e) if e.kind() == io::ErrorKind::NotFound => None,
            Err(e) => return Err(io_error(e)),
        };
        let saved = state.receipt().map_err(io_error)?;
        if saved
            .as_ref()
            .is_some_and(|r| prior.as_ref().is_none_or(|p| &p.receipt != r))
        {
            return Err(incomplete());
        }
        let signing_key = self.signing_key(prior.is_none())?;
        #[cfg(test)]
        publication_checkpoint(3)?;
        let parents = if let Some(publication) = &prior {
            records.sync().map_err(io_error)?;
            let r = &publication.receipt;
            if publication.state != state.id().map_err(io_error)?
                || r.attempt != attempt
                || r.bundle_dirs.len() != 1
                || r.bundle_dirs[0].bundle_id != manifest.bundle_id
            {
                return Err(incomplete());
            }
            let kordox = work.child(".kordox", false).map_err(io_error)?;
            let root = kordox.child("ctx", false).map_err(io_error)?;
            if [
                work.id().map_err(io_error)?,
                kordox.id().map_err(io_error)?,
                root.id().map_err(io_error)?,
            ] != r.dir_ids
            {
                return Err(incomplete());
            }
            // A crash may have left either name. Never adopt by name or content.
            if let Err(e) = root.child(&manifest.bundle_id, false) {
                if e.kind() != io::ErrorKind::NotFound {
                    return Err(io_error(e));
                }
                let mut staged = r.clone();
                staged.bundle_dirs[0]
                    .bundle_id
                    .clone_from(&publication.stage);
                work.check_receipt(&staged).map_err(io_error)?;
                state
                    .publish("context-receipt.json", &receipt_bytes(r)?)
                    .map_err(io_error)?;
                root.publish_dir(&publication.stage, &manifest.bundle_id)
                    .and_then(|()| root.sync())
                    .map_err(io_error)?;
            }
            (kordox, false, root, false)
        } else {
            let (kordox, k) = work.ensure_child(".kordox", &records).map_err(io_error)?;
            let (root, c) = kordox.ensure_child("ctx", &records).map_err(io_error)?;
            (kordox, k, root, c)
        };
        let (kordox, created_kordox, root, created_ctx) = parents;
        let mut doc = format!("# Context bundle\n\nID: `{}`\n\n", manifest.bundle_id);
        for entry in &manifest.entries {
            doc.push_str(&format!(
                "- `{}` ({:?}, {} bytes)\n",
                entry.path, entry.kind, entry.size
            ));
        }
        let json = serde_json::to_vec_pretty(manifest).map_err(|_| incomplete())?;
        let has_task = manifest.entries.iter().any(|entry| entry.path == "TASK.md");
        let default_task = b"# Task\n\nSee MANIFEST.md for the supplied context.\n";
        match root.child(&manifest.bundle_id, false) {
            Ok(dest_dir) => {
                let receipt = prior.ok_or_else(incomplete)?.receipt;
                if dest_dir.id().map_err(io_error)? != receipt.bundle_dirs[0].id {
                    return Err(incomplete());
                }
                verify_file(
                    &dest_dir,
                    "manifest.json",
                    json.len() as u64,
                    &digest(&json),
                )?;
                verify_file(
                    &dest_dir,
                    "MANIFEST.md",
                    doc.len() as u64,
                    &digest(doc.as_bytes()),
                )?;
                if !has_task {
                    verify_file(
                        &dest_dir,
                        "TASK.md",
                        default_task.len() as u64,
                        &digest(default_task),
                    )?;
                }
                for entry in &manifest.entries {
                    verify_file(&dest_dir, &entry.path, entry.size, &entry.blake3)?;
                }
                work.check_receipt(&receipt).map_err(io_error)?;
                if saved.is_none() {
                    state
                        .publish("context-receipt.json", &receipt_bytes(&receipt)?)
                        .map_err(io_error)?;
                }
                state.sync().and_then(|()| root.sync()).map_err(io_error)?;
                return Ok(receipt);
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound && prior.is_none() => (),
            Err(error) => return Err(io_error(error)),
        }
        let state_id = state.id().map_err(io_error)?;
        let dir_ids = [
            work.id().map_err(io_error)?,
            kordox.id().map_err(io_error)?,
            root.id().map_err(io_error)?,
        ];
        let (staging_name, staging) = root.staging_owned(&records).map_err(io_error)?;
        let mut managed = ManagedBundle {
            bundle_id: staging_name.clone(),
            id: staging.id().map_err(io_error)?,
            leaves: Default::default(),
        };
        let result = (|| {
            self.write_entries(&staging, manifest, &mut managed, &records)?;
            staging
                .managed_file("manifest.json", &mut managed.leaves, &records)
                .and_then(|mut f| {
                    f.write_all(&json)?;
                    f.sync_all()
                })
                .map_err(io_error)?;
            staging
                .managed_file("MANIFEST.md", &mut managed.leaves, &records)
                .and_then(|mut f| {
                    f.write_all(doc.as_bytes())?;
                    f.sync_all()
                })
                .map_err(io_error)?;
            if !has_task {
                staging
                    .managed_file("TASK.md", &mut managed.leaves, &records)
                    .and_then(|mut f| {
                        f.write_all(default_task)?;
                        f.sync_all()
                    })
                    .map_err(io_error)?;
            }
            staging.sync().and_then(|()| root.sync()).map_err(io_error)
        })();
        drop(staging);
        let mut receipt = MaterializeReceipt {
            attempt: attempt.into(),
            dir_ids,
            created_ctx,
            created_kordox,
            bundle_dirs: vec![managed],
        };
        if let Err(error) = result {
            receipt.created_kordox = false;
            receipt.created_ctx = false;
            work.release(&receipt, &records).map_err(io_error)?;
            return Err(error);
        }
        receipt.bundle_dirs[0]
            .bundle_id
            .clone_from(&manifest.bundle_id);
        let bytes = receipt_bytes(&receipt)?;
        let journal = Publication {
            state: state_id,
            stage: staging_name.clone(),
            receipt,
        };
        let data = serde_json::to_vec(&journal).map_err(|_| incomplete())?;
        let signed = [
            blake3::keyed_hash(&signing_key, &data)
                .as_bytes()
                .as_slice(),
            &data,
        ]
        .concat();
        let prepare = || -> io::Result<()> {
            let (tmp, record) = records.staging()?;
            let prepared = record.publish("publication", &signed);
            drop(record);
            let result = prepared.and_then(|()| records.publish_dir(&tmp, &key));
            if result.is_err() {
                if let Ok(dir) = records.child(&tmp, false) {
                    let _ = dir.remove_file("publication");
                }
                let _ = records.remove_dir(&tmp);
            }
            result
        };
        if let Err(e) = prepare() {
            let mut staged = journal.receipt;
            staged.bundle_dirs[0].bundle_id = staging_name;
            work.release(&staged, &records).map_err(io_error)?;
            return Err(io_error(e));
        }
        records.sync().map_err(io_error)?;
        #[cfg(test)]
        publication_checkpoint(1)?;
        let receipt = journal.receipt;
        state
            .publish("context-receipt.json", &bytes)
            .map_err(io_error)?;
        #[cfg(test)]
        publication_checkpoint(2)?;
        root.publish_dir(&staging_name, &manifest.bundle_id)
            .and_then(|()| root.sync())
            .map_err(io_error)?;
        #[cfg(test)]
        publication_checkpoint(4)?;
        work.check_receipt(&receipt).map_err(io_error)?;
        Ok(receipt)
    }
    fn write_entries(
        &self,
        staging: &Dir,
        manifest: &ContextManifest,
        managed: &mut ManagedBundle,
        records: &Dir,
    ) -> Result<(), AppError> {
        for entry in &manifest.entries {
            let mut output = staging
                .managed_file(&entry.path, &mut managed.leaves, records)
                .map_err(io_error)?;
            let mut hasher = blake3::Hasher::new();
            let mut probe = TextProbe::default();
            let mut remaining = entry.size;
            for hash in &entry.chunks {
                let size = remaining.min(manifest.chunk_size as u64) as usize;
                let chunk = self.read_chunk(hash, size)?.ok_or_else(incomplete)?;
                if entry.size > LARGE_BINARY {
                    probe.push(&chunk.plain);
                    if probe.invalid {
                        return Err(incomplete());
                    }
                }
                chunk.touch()?;
                output.write_all(&chunk.plain).map_err(io_error)?;
                hasher.update(&chunk.plain);
                remaining -= size as u64;
            }
            if !probe.is_text() || hasher.finalize().to_hex().as_str() != entry.blake3 {
                return Err(incomplete());
            }
            output.sync_all().map_err(io_error)?;
        }
        Ok(())
    }
}

fn receipt_bytes(receipt: &MaterializeReceipt) -> Result<Vec<u8>, AppError> {
    let bytes = serde_json::to_vec(receipt).map_err(|_| incomplete())?;
    if bytes.len() > RECEIPT_LIMIT {
        return Err(incomplete());
    }
    Ok(bytes)
}

pub fn validate_manifest(manifest: &ContextManifest) -> Result<(), AppError> {
    if manifest.schema != 1
        || manifest.entries.len() > MAX_ENTRIES
        || manifest
            .base_sha
            .as_ref()
            .is_some_and(|sha| !matches!(sha.len(), 40 | 64) || !is_hex(sha))
        || !is_hash(&manifest.bundle_id)
    {
        return Err(incomplete());
    }
    let mut total = 0u64;
    let mut paths = BTreeSet::new();
    let mut expanded = BTreeSet::new();
    // Worst-case compact JSON for fixed IDs/flags, generated leaves and attempt.
    let mut budget = 16 * 1024;
    for entry in &manifest.entries {
        validate_path(&entry.path, entry.kind)?;
        for end in entry
            .path
            .match_indices('/')
            .map(|(i, _)| i)
            .chain(std::iter::once(entry.path.len()))
        {
            let rel = &entry.path[..end];
            if expanded.insert(rel) {
                budget += rel.len() + 224;
                if expanded.len() + 3 > MAX_LEAVES || budget > RECEIPT_LIMIT {
                    return Err(incomplete());
                }
            }
        }
        total = total.checked_add(entry.size).ok_or_else(incomplete)?;
        if total > MAX_BUNDLE_BYTES
            || (entry.size > LARGE_BINARY && entry.binary)
            || !is_hash(&entry.blake3)
            || entry.chunks.iter().any(|hash| !is_hash(hash))
            || !paths.insert(entry.path.to_lowercase())
        {
            return Err(incomplete());
        }
    }
    for path in &paths {
        if path
            .match_indices('/')
            .any(|(i, _)| paths.contains(&path[..i]))
        {
            return Err(incomplete());
        }
    }
    manifest.chunk_sizes()?;
    if manifest
        .entries
        .windows(2)
        .any(|pair| pair[0].path >= pair[1].path)
        || manifest_id(manifest)? != manifest.bundle_id
    {
        return Err(incomplete());
    }
    Ok(())
}

fn manifest_id(manifest: &ContextManifest) -> Result<String, AppError> {
    // Canonical schema 1 is compact UTF-8 JSON in this field order, without bundle_id.
    #[derive(serde::Serialize)]
    struct Canonical<'a> {
        schema: u32,
        #[serde(skip_serializing_if = "Option::is_none")]
        base_sha: Option<&'a str>,
        chunk_size: usize,
        entries: &'a [ContextEntry],
    }
    let bytes = serde_json::to_vec(&Canonical {
        schema: manifest.schema,
        base_sha: manifest.base_sha.as_deref(),
        chunk_size: manifest.chunk_size,
        entries: &manifest.entries,
    })
    .map_err(|_| incomplete())?;
    Ok(digest(&bytes))
}

fn decode_chunk(hash: &str, size: usize, compressed: &[u8]) -> Result<Vec<u8>, AppError> {
    let bytes = decompress_chunk(size, compressed)?;
    if bytes.len() != size || digest(&bytes) != hash {
        return Err(incomplete());
    }
    Ok(bytes)
}

fn decompress_chunk(size: usize, compressed: &[u8]) -> Result<Vec<u8>, AppError> {
    if !(1..=MAX_CHUNK_BYTES).contains(&size) || compressed.len() > MAX_COMPRESSED_BYTES {
        return Err(incomplete());
    }
    zstd::bulk::decompress(compressed, size).map_err(|_| incomplete())
}

fn digest(bytes: &[u8]) -> String {
    blake3::hash(bytes).to_hex().to_string()
}

fn is_hex(text: &str) -> bool {
    text.bytes()
        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn is_hash(text: &str) -> bool {
    text.len() == 64 && is_hex(text)
}

fn validate_path(path: &str, kind: EntryKind) -> Result<(), AppError> {
    let top = path.split('/').next().unwrap_or_default();
    if path.len() > 1024
        || path.split('/').any(|part| {
            let stem = part
                .split('.')
                .next()
                .unwrap_or_default()
                .trim_end_matches(' ')
                .to_ascii_uppercase();
            part.is_empty()
                || part.ends_with(['.', ' '])
                || part
                    .chars()
                    .any(|c| c.is_control() || "\\:*?\"<>|`".contains(c))
                || part.eq_ignore_ascii_case(".git")
                || matches!(
                    stem.as_str(),
                    "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
                )
                || ["COM", "LPT"].iter().any(|prefix| {
                    stem.strip_prefix(prefix).is_some_and(|n| {
                        matches!(
                            n,
                            "0" | "1"
                                | "2"
                                | "3"
                                | "4"
                                | "5"
                                | "6"
                                | "7"
                                | "8"
                                | "9"
                                | "\u{b9}"
                                | "\u{b2}"
                                | "\u{b3}"
                        )
                    })
                })
        })
        || top.eq_ignore_ascii_case("manifest.json")
        || top.eq_ignore_ascii_case("MANIFEST.md")
        || (top.eq_ignore_ascii_case("TASK.md")
            && !(path == "TASK.md" && kind == EntryKind::Prompt))
    {
        return Err(incomplete());
    }
    Ok(())
}

fn open_path(path: &Path, write: bool) -> io::Result<File> {
    let parent = path.parent().ok_or_else(crate::secure_fs::unsafe_entry)?;
    let name = path
        .file_name()
        .ok_or_else(crate::secure_fs::unsafe_entry)?;
    let parent = if parent.as_os_str().is_empty() {
        Path::new(".")
    } else {
        parent
    };
    Dir::open(parent, false)?.open_file(name, write)
}

fn relative_parent<'a>(
    root: &Dir,
    path: &'a str,
    create: bool,
) -> Result<(Option<Dir>, &'a str), AppError> {
    if let Some((parent, name)) = path.rsplit_once('/') {
        let mut dir = None;
        for part in parent.split('/') {
            dir = Some(
                dir.as_ref()
                    .unwrap_or(root)
                    .child(part, create)
                    .map_err(io_error)?,
            );
        }
        Ok((dir, name))
    } else {
        Ok((None, path))
    }
}

fn verify_file(root: &Dir, name: &str, size: u64, hash: &str) -> Result<(), AppError> {
    let (dir, name) = relative_parent(root, name, false)?;
    let mut file = dir
        .as_ref()
        .unwrap_or(root)
        .open_file(name, false)
        .map_err(io_error)?;
    if file.metadata().map_err(io_error)?.len() != size {
        return Err(incomplete());
    }
    let mut hasher = blake3::Hasher::new();
    let read = io::copy(&mut (&mut file).take(size + 1), &mut hasher).map_err(io_error)?;
    if read != size || hasher.finalize().to_hex().as_str() != hash {
        return Err(incomplete());
    }
    if size > LARGE_BINARY {
        file.rewind().map_err(io_error)?;
        if !stream_is_text(&mut file, size + 1)? {
            return Err(incomplete());
        }
    }
    Ok(())
}

#[derive(Default)]
struct TextProbe {
    incomplete_utf8: Vec<u8>,
    invalid: bool,
}

impl TextProbe {
    fn push(&mut self, bytes: &[u8]) {
        if self.invalid || bytes.contains(&0) {
            self.invalid = true;
            return;
        }
        let mut prefix = std::mem::take(&mut self.incomplete_utf8);
        let bytes = if prefix.is_empty() {
            bytes
        } else {
            prefix.extend_from_slice(bytes);
            &prefix
        };
        if let Err(error) = std::str::from_utf8(bytes) {
            if error.error_len().is_some() {
                self.invalid = true;
            } else {
                self.incomplete_utf8
                    .extend_from_slice(&bytes[error.valid_up_to()..]);
            }
        }
    }

    fn is_text(&self) -> bool {
        !self.invalid && self.incomplete_utf8.is_empty()
    }
}

fn stream_is_text(file: &mut File, limit: u64) -> Result<bool, AppError> {
    let mut reader = file.take(limit);
    let mut buffer = [0u8; 64 * 1024];
    let mut probe = TextProbe::default();
    while reader.limit() != 0 {
        let size = reader.read(&mut buffer).map_err(io_error)?;
        if size == 0 {
            return Ok(probe.is_text());
        }
        probe.push(&buffer[..size]);
        if probe.invalid {
            return Ok(false);
        }
    }
    Ok(!probe.invalid)
}

pub(crate) fn io_error(error: io::Error) -> AppError {
    AppError::new(
        ErrorCode::ContextBundleIncomplete,
        format!("Context bundle filesystem operation failed: {error}"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interrupted_retirement_retries_both_directory_flushes(
    ) -> Result<(), Box<dyn std::error::Error>> {
        use crate::secure_fs::sync_probe::with_failure;
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().canonicalize()?;
        let path = root.join("task");
        let task = Dir::open(&path, true)?;
        let work = task.child("work", true)?;
        let store = BundleStore::new(&root.join("cache"), MIN_CHUNK_BYTES);
        store.materialize_in(&store.build(None, vec![])?, &work, "one", &task)?;
        let retire = || store.retire_checkout(&path, "one");
        let (records, key) = store.publication_slot(&work, "one", false)?;
        let record = records.child(&key, false)?;
        assert!(with_failure(&record, retire)?.is_err());
        assert!(record.names()?.is_empty());
        assert!(with_failure(&record, retire)?.is_err());
        drop(record);
        assert!(with_failure(&records, retire)?.is_err());
        assert!(records.names()?.is_empty());
        assert!(with_failure(&records, retire)?.is_err());
        retire()?;
        Ok(())
    }

    #[test]
    fn zstd_input_and_output_limits_are_independent() -> Result<(), Box<dyn std::error::Error>> {
        let plain = b"valid";
        let hash = digest(plain);
        let good = zstd::bulk::compress(plain, 3)?;
        assert_eq!(decode_chunk(&hash, plain.len(), &good)?, plain);
        let mut too_much_input = good;
        too_much_input.resize(MAX_COMPRESSED_BYTES + 1, 0);
        assert!(decompress_chunk(plain.len(), &too_much_input).is_err());
        let oversized = vec![b'x'; MAX_CHUNK_BYTES + 1];
        let compressed = zstd::bulk::compress(&oversized, 3)?;
        assert!(compressed.len() < MAX_COMPRESSED_BYTES);
        assert!(decompress_chunk(MAX_CHUNK_BYTES, &compressed).is_err());
        Ok(())
    }

    #[test]
    fn receiving_rejects_declared_and_disguised_large_binary(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        let store = BundleStore::new(&root, MIN_CHUNK_BYTES);
        let body = vec![b'x'; MIN_CHUNK_BYTES];
        let hash = digest(&body);
        store.accept_chunk(&hash, body.len(), &zstd::bulk::compress(&body, 3)?)?;
        let tail = digest(&[0]);
        store.accept_chunk(&tail, 1, &zstd::bulk::compress(&[0], 3)?)?;
        let mut whole = blake3::Hasher::new();
        let mut chunks = Vec::new();
        for _ in 0..LARGE_BINARY as usize / MIN_CHUNK_BYTES {
            whole.update(&body);
            chunks.push(hash.clone());
        }
        whole.update(&[0]);
        chunks.push(tail);
        let mut manifest = ContextManifest {
            schema: 1,
            bundle_id: String::new(),
            base_sha: None,
            chunk_size: MIN_CHUNK_BYTES,
            entries: vec![ContextEntry {
                path: "disguised.kordox-pointer".into(),
                kind: EntryKind::Doc,
                size: LARGE_BINARY + 1,
                binary: true,
                blake3: whole.finalize().to_hex().to_string(),
                chunks,
            }],
        };
        manifest.bundle_id = manifest_id(&manifest)?;
        assert!(validate_manifest(&manifest).is_err());
        manifest.entries[0].binary = false;
        manifest.bundle_id = manifest_id(&manifest)?;
        validate_manifest(&manifest)?;
        assert!(store.materialize(&manifest, &root).is_err());
        assert!(root.join(".kordox/ctx").read_dir()?.next().is_none());
        Ok(())
    }

    #[test]
    fn publication_flushes_authority_inventory_receipt_then_checkout(
    ) -> Result<(), Box<dyn std::error::Error>> {
        use crate::secure_fs::SYNCED;
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().canonicalize()?;
        let cache = root.join("cache");
        let work = Dir::open(&root.join("work"), true)?;
        let state = Dir::open(&root.join("state"), true)?;
        let store = BundleStore::new(&cache, MIN_CHUNK_BYTES);
        let manifest = store.build(None, vec![])?;
        SYNCED.set(Some(Vec::new()));
        let receipt = store.materialize_in(&manifest, &work, "attempt", &state);
        let trace = SYNCED.take().ok_or("missing flush trace")?;
        let receipt = receipt?;
        let (records, key) = store.publication_slot(&work, "attempt", false)?;
        let bundles = Dir::open(&cache.join("bundles"), false)?;
        let auth = bundles.child("authority", false)?;
        let mut ordered = trace.iter();
        for id in [
            Dir::open(&cache, false)?.id()?,
            bundles.id()?,
            auth.child("v1", false)?.id()?,
            auth.id()?,
            records.child(key, false)?.id()?,
            records.id()?,
            state.id()?,
            receipt.dir_ids[2],
        ] {
            assert!(
                ordered.any(|seen| *seen == id),
                "missing or out-of-order directory barrier: {id:?}"
            );
        }
        Ok(())
    }

    #[test]
    fn publication_replays_only_the_created_tree() -> Result<(), Box<dyn std::error::Error>> {
        for point in [3, 1, 2, 4] {
            let temp = tempfile::tempdir()?;
            let root = temp.path().canonicalize()?;
            let work = Dir::open(&root.join("work"), true)?;
            let state = Dir::open(&root.join("task"), true)?;
            let cache = root.join("cache");
            let store = BundleStore::new(&cache, MIN_CHUNK_BYTES);
            let manifest = store.build(None, vec![])?;
            PUBLICATION_STOP.set(point);
            assert!(store
                .materialize_in(&manifest, &work, "one", &state)
                .is_err());
            assert_eq!(PUBLICATION_STOP.get(), 0);
            if point == 3 {
                assert!(work.names()?.is_empty() && state.receipt()?.is_none());
                assert!(store.ledger_dir("creations", false)?.names()?.is_empty());
                let restarted = BundleStore::new(&cache, MIN_CHUNK_BYTES);
                let receipt = restarted.materialize_in(&manifest, &work, "one", &state)?;
                restarted.release_in(&work, &receipt)?;
                continue;
            }
            if point == 4 {
                let receipt = state.receipt()?.ok_or("missing durable receipt")?;
                let restarted = BundleStore::new(&cache, MIN_CHUNK_BYTES);
                assert_eq!(
                    restarted.materialize_in(&manifest, &work, "one", &state)?,
                    receipt
                );
                restarted.release_in(&work, &receipt)?;
                continue;
            }
            let ctx = work.child(".kordox", false)?.child("ctx", false)?;
            assert!(ctx.child(&manifest.bundle_id, false).is_err());
            assert_eq!(state.receipt()?.is_some(), point == 2);
            let store = BundleStore::new(&cache, MIN_CHUNK_BYTES);
            ctx.create_child(&manifest.bundle_id)?
                .publish("keep", b"pre-existing")?;
            assert!(store
                .materialize_in(&manifest, &work, "one", &state)
                .is_err());
            assert_eq!(
                ctx.child(&manifest.bundle_id, false)?.read("keep", 16)?,
                b"pre-existing"
            );
            ctx.publish_dir(&manifest.bundle_id, "retained")?;
            let receipt = store.materialize_in(&manifest, &work, "one", &state)?;
            assert_eq!(state.receipt()?.as_ref(), Some(&receipt));
            assert!(ctx
                .names()?
                .iter()
                .all(|n| !n.to_string_lossy().starts_with(".stage-")));
            let mut altered = receipt.clone();
            altered.created_ctx = !altered.created_ctx;
            state.publish("context-receipt.json", &receipt_bytes(&altered)?)?;
            assert!(store.release_in(&work, &altered).is_err());
            assert!(store
                .materialize_in(&manifest, &work, "one", &state)
                .is_err());
            let (records, key) = store.publication_slot(&work, "one", false)?;
            let record = records.child(key, false)?;
            let signed = record.read("publication", JOURNAL_LIMIT)?;
            let mut damaged = signed.clone();
            damaged[0] ^= 1;
            record.publish("publication", &damaged)?;
            assert!(store.release_in(&work, &receipt).is_err());
            assert!(ctx
                .child(&manifest.bundle_id, false)?
                .open_file("TASK.md", false)
                .is_ok());
            record.publish("publication", &signed)?;
            store.release_in(&work, &receipt)?;
            assert_eq!(
                ctx.child("retained", false)?.read("keep", 16)?,
                b"pre-existing"
            );
        }
        Ok(())
    }

    #[test]
    fn expanded_inventory_is_bounded_before_creating_the_checkout_tree(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        let store = BundleStore::new(&root.join("cache"), MIN_CHUNK_BYTES);
        let work = Dir::open(&root.join("work"), true)?;
        let state = Dir::open(&root.join("task"), true)?;
        let mut manifest = store.build(None, vec![])?;
        for i in 0..MAX_ENTRIES {
            manifest.entries.push(ContextEntry {
                path: format!("{i:04}/{}file", "directory/".repeat(32)),
                kind: EntryKind::Doc,
                binary: false,
                size: 0,
                blake3: digest(b""),
                chunks: vec![],
            });
        }
        manifest.bundle_id = manifest_id(&manifest)?;
        assert!(store
            .materialize_in(&manifest, &work, "attempt", &state)
            .is_err());
        assert!(work.names()?.is_empty());
        assert!(state.names()?.is_empty());
        Ok(())
    }
}
