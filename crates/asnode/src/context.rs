use std::{
    collections::{BTreeMap, BTreeSet},
    io::{self, Read, Seek, SeekFrom, Write},
    path::Path,
    sync::Mutex,
    time::{Duration, SystemTime},
};

use arr_cnp::node::{BUNDLE_ACK, BUNDLE_COMMIT, BUNDLE_PUT};
use arr_kernel_api::{
    context::{
        incomplete, ContextAck, ContextManifest, ContextOffer, ContextPart, ContextTransferKey,
        MIN_CHUNK_BYTES, RETENTION_MS,
    },
    AppError,
};
use arr_mod_context::{compressed_limit, secure_fs::Dir, validate_manifest, BundleStore};
use arr_node_wire::{
    io_error,
    wire::{parse, value},
};
use base64::{prelude::BASE64_STANDARD, Engine};
use serde_json::Value;

use crate::workspace::Workspace;

const MAX_PENDING_PER_PEER: usize = 4;
const MAX_MANIFEST: usize = 2 * 1024 * 1024;
const PRUNE_INTERVAL: Duration = Duration::from_secs(60 * 60);

#[derive(Default)]
pub(crate) struct Gc(Mutex<Option<SystemTime>>);

impl Gc {
    pub(crate) fn if_due(&self, root: &Path, now: SystemTime) -> Result<(), AppError> {
        let mut last = self.0.lock().map_err(|_| incomplete())?;
        if last.is_none_or(|last| {
            !now.duration_since(last)
                .is_ok_and(|age| age < PRUNE_INTERVAL)
        }) {
            prune_at(root, now)?;
            *last = Some(now);
        }
        Ok(())
    }
}

fn prune_at(root: &Path, now: SystemTime) -> Result<(), AppError> {
    let root_dir = Dir::open(root, false).map_err(fs_error)?;
    let mut pins = BTreeMap::new();
    let mut unavailable = BTreeSet::new();
    if let Some(tasks) = child(&root_dir, "tasks")? {
        for owner in tasks.names().map_err(fs_error)? {
            if let Ok(dir) = tasks.child(&owner, false) {
                let pinned = pins.entry(owner.clone()).or_insert_with(BTreeSet::new);
                let result = for_stages(&dir, |incoming, id| {
                    let stage = incoming.child(id, false).map_err(fs_error)?;
                    let mut last = None;
                    let mut expired_parts = Vec::new();
                    for name in stage.names().map_err(fs_error)? {
                        let Some(name) = name.to_str().filter(|name| staged_file(name)) else {
                            continue;
                        };
                        let file = stage.open_file(name, false).map_err(fs_error)?;
                        let modified = file
                            .metadata()
                            .and_then(|m| m.modified())
                            .map_err(fs_error)?;
                        drop(file);
                        last = Some(last.map_or(modified, |last: SystemTime| last.max(modified)));
                        if name != "manifest.json" && expired(modified, now) {
                            expired_parts.push(name.to_owned());
                        }
                    }
                    if expired(last.unwrap_or(stage.modified().map_err(fs_error)?), now) {
                        clear_stage(incoming, id, stage)?;
                    } else {
                        let bytes = stage
                            .read("manifest.json", MAX_MANIFEST)
                            .map_err(fs_error)?;
                        let manifest: ContextManifest =
                            serde_json::from_slice(&bytes).map_err(|_| incomplete())?;
                        validate_manifest(&manifest)?;
                        if manifest.bundle_id != id {
                            return Err(incomplete());
                        }
                        pinned.extend(manifest.chunk_sizes()?.into_keys().map(String::from));
                        for name in expired_parts {
                            stage.remove_file(name).map_err(fs_error)?;
                        }
                    }
                    Ok(())
                });
                if let Err(error) = result {
                    unavailable.insert(owner);
                    eprintln!(
                        "asnode: could not prune a peer's context staging ({:?})",
                        error.code
                    );
                }
            } else {
                unavailable.insert(owner);
            }
        }
    }
    if let Some(peers) = child(&root_dir, "context-peers")? {
        for peer in peers.names().map_err(fs_error)? {
            if !unavailable.contains(&peer) && peers.child(&peer, false).is_ok() {
                let pinned = pins.remove(&peer).unwrap_or_default();
                if let Err(error) =
                    BundleStore::new(&root.join("context-peers").join(peer), MIN_CHUNK_BYTES)
                        .prune_except(now, &pinned)
                {
                    eprintln!(
                        "asnode: could not prune a peer's context cache ({:?})",
                        error.code
                    );
                }
            }
        }
    }
    Ok(())
}

fn expired(modified: SystemTime, now: SystemTime) -> bool {
    now.duration_since(modified)
        .is_ok_and(|age| age >= Duration::from_millis(RETENTION_MS as u64))
}

fn child(parent: &Dir, name: &str) -> Result<Option<Dir>, AppError> {
    match parent.child(name, false) {
        Ok(dir) => Ok(Some(dir)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(fs_error(error)),
    }
}

fn for_stages(
    owner: &Dir,
    mut visit: impl FnMut(&Dir, &str) -> Result<(), AppError>,
) -> Result<(), AppError> {
    for span in owner.names().map_err(fs_error)? {
        let span = owner.child(span, false).map_err(fs_error)?;
        let Some(incoming) = child(&span, "context-incoming")? else {
            continue;
        };
        for id in incoming.names().map_err(fs_error)? {
            if let Some(id) = id.to_str().filter(|id| is_hash(id)) {
                visit(&incoming, id)?;
            }
        }
    }
    Ok(())
}

fn staged_file(name: &str) -> bool {
    name == "manifest.json"
        || name.starts_with(".stage-")
        || name.strip_suffix(".part").is_some_and(is_hash)
}

fn clear_stage(incoming: &Dir, id: &str, stage: Dir) -> Result<(), AppError> {
    for name in stage.names().map_err(fs_error)? {
        if name.to_str().is_some_and(staged_file) {
            stage.remove_file(name).map_err(fs_error)?;
        }
    }
    drop(stage);
    incoming.remove_dir(id).map_err(fs_error)
}

pub(crate) fn discard_staging(path: &Path) -> Result<(), AppError> {
    let task = match Dir::open(path, false) {
        Ok(task) => task,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(fs_error(error)),
    };
    if let Some(incoming) = child(&task, "context-incoming")? {
        for id in incoming.names().map_err(fs_error)? {
            let id = id
                .to_str()
                .filter(|id| is_hash(id))
                .ok_or_else(incomplete)?;
            let stage = incoming.child(id, false).map_err(fs_error)?;
            clear_stage(&incoming, id, stage)?;
        }
        drop(incoming);
        task.remove_dir("context-incoming").map_err(fs_error)?;
    }
    Ok(())
}

pub(crate) fn clear_reservation(path: &Path) -> Result<(), AppError> {
    let task = match Dir::open(path, false) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        other => other.map_err(fs_error)?,
    };
    for name in ["context-receipt.json", "context-reserved"] {
        match task.remove_file(name) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            other => other.map_err(fs_error)?,
        }
    }
    Ok(())
}

pub(crate) fn request(
    root: &Path,
    owner: &str,
    method: &str,
    params: Value,
) -> Result<Value, AppError> {
    // Sharing content across spans is useful, but the bitmap must not reveal
    // which hashes are present for a different authenticated controller.
    let store = BundleStore::new(&root.join("context-peers").join(owner), MIN_CHUNK_BYTES);
    match method {
        BUNDLE_PUT if params.get("manifest").is_some() => {
            let offer: ContextOffer = parse(params)?;
            validate_manifest(&offer.manifest)?;
            if offer.key.bundle_id != offer.manifest.bundle_id {
                return Err(incomplete());
            }
            workspace(root, owner, &offer.key)?;
            let owner = owner_dir(root, owner, true)?;
            let id = arr_node_wire::span_id(&offer.key.span_id)?;
            let task = child(&owner, &id)?;
            let existing = if let Some(task) = &task {
                check_unstarted(task)?;
                if let Some(manifest) = committed(task, &offer.key)? {
                    confirm_committed(&store, task, &offer.key.span_id, &manifest)?;
                    retire_committed_stage(task, &offer.key.bundle_id);
                    return value(complete_ack(&manifest)?);
                }
                child(task, "context-incoming")?
                    .as_ref()
                    .map(|dir| child(dir, &offer.key.bundle_id))
                    .transpose()?
                    .flatten()
            } else {
                None
            };
            let stage = match existing {
                Some(stage) => stage,
                None => {
                    let mut count = 0;
                    // An unreadable slot still consumes quota. Admission does
                    // not need its contents; only GC must verify its pins.
                    for_stages(&owner, |_, _| {
                        count += 1;
                        Ok(())
                    })?;
                    if count >= MAX_PENDING_PER_PEER {
                        return Err(incomplete());
                    }
                    owner
                        .child(&id, true)
                        .and_then(|task| task.child("context-incoming", true))
                        .and_then(|incoming| incoming.child(&offer.key.bundle_id, true))
                        .map_err(fs_error)?
                }
            };
            let json = serde_json::to_vec(&offer.manifest).map_err(|_| incomplete())?;
            stage.publish("manifest.json", &json).map_err(fs_error)?;
            value(ack(&store, &offer.manifest)?)
        }
        BUNDLE_PUT => {
            let part: ContextPart = parse(params)?;
            let task = task_dir(root, owner, &part.key)?;
            check_unstarted(&task)?;
            let stage = task
                .descend(Path::new("context-incoming"), false)
                .and_then(|dir| dir.child(&part.key.bundle_id, false))
                .map_err(fs_error)?;
            let manifest = read_manifest(&stage, &part.key, true)?;
            let sizes = manifest.chunk_sizes()?;
            let size = *sizes.get(part.hash.as_str()).ok_or_else(incomplete)?;
            let data = BASE64_STANDARD
                .decode(part.data)
                .map_err(|_| incomplete())?;
            if data.is_empty()
                || part
                    .offset
                    .checked_add(data.len())
                    .is_none_or(|end| end > compressed_limit(size))
            {
                return Err(incomplete());
            }
            let partial = format!("{}.part", part.hash);
            let mut file = match stage.open_file(&partial, true) {
                Ok(file) => Ok(file),
                Err(error) if error.kind() == io::ErrorKind::NotFound && part.offset == 0 => {
                    stage.new_file(&partial)
                }
                Err(error) => Err(error),
            }
            .map_err(fs_error)?;
            if part.offset == 0 {
                file.set_len(0).map_err(fs_error)?;
            }
            if file.metadata().map_err(fs_error)?.len() != part.offset as u64 {
                return Err(incomplete());
            }
            file.seek(SeekFrom::Start(part.offset as u64))
                .map_err(fs_error)?;
            file.write_all(&data).map_err(fs_error)?;
            drop(file);
            if !part.done {
                return value(None::<String>);
            }
            let compressed = stage
                .read(&partial, compressed_limit(size))
                .map_err(fs_error)?;
            let result = store.accept_chunk(&part.hash, size, &compressed);
            stage.remove_file(partial).map_err(fs_error)?;
            result?;
            value(Some(part.hash))
        }
        BUNDLE_ACK | BUNDLE_COMMIT => {
            let key: ContextTransferKey = parse(params)?;
            workspace(root, owner, &key)?;
            let task = task_dir(root, owner, &key)?;
            check_unstarted(&task)?;
            if let Some(manifest) = committed(&task, &key)? {
                confirm_committed(&store, &task, &key.span_id, &manifest)?;
                retire_committed_stage(&task, &key.bundle_id);
                return if method == BUNDLE_ACK {
                    value(complete_ack(&manifest)?)
                } else {
                    value(&manifest.bundle_id)
                };
            }
            let incoming = task.child("context-incoming", false).map_err(fs_error)?;
            let stage = incoming.child(&key.bundle_id, false).map_err(fs_error)?;
            let manifest = read_manifest(&stage, &key, true)?;
            if method == BUNDLE_ACK {
                return value(ack(&store, &manifest)?);
            }
            // Reserve read-only semantics before writing anything into the checkout.
            match reservation(&task)? {
                Some(id) if id != key.bundle_id => return Err(incomplete()),
                Some(_) => (),
                None => task
                    .publish("context-reserved", key.bundle_id.as_bytes())
                    .map_err(fs_error)?,
            }
            let work = task.child("work", true).map_err(fs_error)?;
            store.materialize_in(&manifest, &work, &key.span_id, &task)?;
            drop((incoming, stage));
            retire_committed_stage(&task, &key.bundle_id);
            value(&manifest.bundle_id)
        }
        _ => Err(incomplete()),
    }
}

fn retire_committed_stage(task: &Dir, id: &str) {
    let cleanup = || -> Result<(), AppError> {
        if let Some(incoming) = child(task, "context-incoming")? {
            if let Some(stage) = child(&incoming, id)? {
                clear_stage(&incoming, id, stage)?;
            }
            if incoming.names().map_err(fs_error)?.is_empty() {
                drop(incoming);
                task.remove_dir("context-incoming").map_err(fs_error)?;
            }
        }
        Ok(())
    };
    if let Err(error) = cleanup() {
        eprintln!(
            "asnode: deferring committed stage cleanup ({:?})",
            error.code
        );
    }
}

fn is_hash(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn workspace(root: &Path, owner: &str, key: &ContextTransferKey) -> Result<Workspace, AppError> {
    if !is_hash(&key.bundle_id) {
        return Err(incomplete());
    }
    Workspace::new(root, owner, &key.span_id)
}

fn owner_dir(root: &Path, owner: &str, create: bool) -> Result<Dir, AppError> {
    Dir::open(root, false)
        .and_then(|dir| dir.child("tasks", create))
        .and_then(|dir| dir.child(owner, create))
        .map_err(fs_error)
}

fn task_dir(root: &Path, owner: &str, key: &ContextTransferKey) -> Result<Dir, AppError> {
    if !is_hash(&key.bundle_id) {
        return Err(incomplete());
    }
    let id = arr_node_wire::span_id(&key.span_id)?;
    owner_dir(root, owner, false)?
        .child(id, false)
        .map_err(fs_error)
}

fn check_unstarted(task: &Dir) -> Result<(), AppError> {
    match task.open_file("status.json", false) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        _ => Err(incomplete()),
    }
}

pub(crate) fn reservation(task: &Dir) -> Result<Option<String>, AppError> {
    match task.read("context-reserved", 64) {
        Ok(data) => String::from_utf8(data)
            .ok()
            .filter(|id| is_hash(id))
            .map(Some)
            .ok_or_else(incomplete),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(fs_error(error)),
    }
}

fn committed(task: &Dir, key: &ContextTransferKey) -> Result<Option<ContextManifest>, AppError> {
    match reservation(task)? {
        Some(id) if id != key.bundle_id => return Err(incomplete()),
        Some(_) => (),
        None => return Ok(None),
    }
    let mut current = None;
    for name in ["work", ".kordox", "ctx", &key.bundle_id] {
        current = child(current.as_ref().unwrap_or(task), name)?;
        if current.is_none() {
            return Ok(None);
        }
    }
    current
        .map(|dir| read_manifest(&dir, key, false))
        .transpose()
}

fn read_manifest(
    stage: &Dir,
    key: &ContextTransferKey,
    touch: bool,
) -> Result<ContextManifest, AppError> {
    let mut file = stage.open_file("manifest.json", touch).map_err(fs_error)?;
    let mut data = Vec::new();
    (&mut file)
        .take(MAX_MANIFEST as u64 + 1)
        .read_to_end(&mut data)
        .map_err(fs_error)?;
    if data.len() > MAX_MANIFEST {
        return Err(incomplete());
    }
    let result = serde_json::from_slice::<ContextManifest>(&data).map_err(|_| incomplete())?;
    validate_manifest(&result)?;
    if result.bundle_id != key.bundle_id {
        return Err(incomplete());
    }
    if touch {
        file.set_modified(SystemTime::now()).map_err(fs_error)?;
    }
    Ok(result)
}

fn complete_ack(manifest: &ContextManifest) -> Result<ContextAck, AppError> {
    Ok(ContextAck {
        received: vec![true; manifest.chunk_sizes()?.len()],
    })
}

fn confirm_committed(
    store: &BundleStore,
    task: &Dir,
    attempt: &str,
    manifest: &ContextManifest,
) -> Result<(), AppError> {
    let work = task.child("work", false).map_err(fs_error)?;
    store.materialize_in(manifest, &work, attempt, task)?;
    Ok(())
}
fn ack(store: &BundleStore, manifest: &ContextManifest) -> Result<ContextAck, AppError> {
    let received = manifest
        .chunk_sizes()?
        .into_iter()
        .map(|(hash, size)| store.has_chunk(hash, size))
        .collect::<Result<_, _>>()?;
    Ok(ContextAck { received })
}

fn fs_error(err: io::Error) -> AppError {
    io_error("Could not stage context bundle")(err)
}

#[cfg(test)]
mod tests {
    use super::*;
    use arr_kernel_api::context::{BundleInput, ContextBundleProvider, ContextSource, EntryKind};
    use std::{fs, path::PathBuf};

    type TestResult = Result<(), Box<dyn std::error::Error>>;

    fn offer(root: &Path, span: &str) -> Result<(ContextOffer, BundleStore), AppError> {
        let store = BundleStore::new(&root.join("source"), MIN_CHUNK_BYTES);
        let manifest = store.build(
            None,
            vec![BundleInput {
                path: "input.txt".into(),
                kind: EntryKind::Doc,
                source: ContextSource::Bytes(b"payload".to_vec()),
            }],
        )?;
        Ok((
            ContextOffer {
                key: ContextTransferKey {
                    span_id: span.into(),
                    bundle_id: manifest.bundle_id.clone(),
                },
                manifest,
            },
            store,
        ))
    }

    fn task(root: &Path, owner: &str, span: &str) -> PathBuf {
        root.join("tasks").join(owner).join(span)
    }

    #[test]
    fn unreadable_manifest_keeps_stage_peer_cache_and_quota_slot() -> TestResult {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().canonicalize()?;
        let (offer_one, _) = offer(&root, "damaged")?;
        let stage = task(&root, "ssh", "damaged")
            .join("context-incoming")
            .join(&offer_one.key.bundle_id);
        fs::create_dir_all(&stage)?;
        let manifest = stage.join("manifest.json");
        #[cfg(unix)]
        std::os::unix::fs::symlink("missing", &manifest)?;
        // No symlink privilege required to exercise a failed file open on Windows.
        #[cfg(windows)]
        fs::create_dir(&manifest)?;
        let part = stage.join(format!("{}.part", offer_one.manifest.entries[0].chunks[0]));
        fs::write(&part, b"partial")?;
        let cache = root.join("context-peers/ssh");
        let store = BundleStore::new(&cache, MIN_CHUNK_BYTES);
        let unused = store.build(
            None,
            vec![BundleInput {
                path: "unused".into(),
                kind: EntryKind::Doc,
                source: ContextSource::Bytes(b"unused".to_vec()),
            }],
        )?;
        let hash = &unused.entries[0].chunks[0];
        let chunk = cache
            .join("bundles/chunks")
            .join(&hash[..2])
            .join(format!("{hash}.zst"));
        let later = SystemTime::now() + Duration::from_millis(RETENTION_MS as u64 + 1000);
        prune_at(&root, later)?;
        fs::symlink_metadata(&manifest)?;
        assert_eq!(fs::read(&part)?, b"partial");
        assert!(chunk.is_file());
        for span in ["one", "two", "three", "overflow"] {
            let (req, _) = offer(&root, span)?;
            assert_eq!(
                request(&root, "ssh", BUNDLE_PUT, value(req)?).is_ok(),
                span != "overflow"
            );
        }
        // With the unreadable slot gone, the same GC cutoff must reclaim this chunk.
        fs::remove_dir_all(stage)?;
        prune_at(&root, later)?;
        assert!(!chunk.exists());
        Ok(())
    }

    #[test]
    fn unreadable_stage_consumes_one_slot_without_blocking_other_spans() -> TestResult {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().canonicalize()?;
        let (old, _) = offer(&root, "old")?;
        let incoming = task(&root, "ssh", "old").join("context-incoming");
        fs::create_dir_all(&incoming)?;
        fs::write(incoming.join(old.key.bundle_id), b"not a directory")?;
        prune_at(&root, SystemTime::now())?;
        for span in ["one", "two", "three"] {
            let (req, _) = offer(&root, span)?;
            request(&root, "ssh", BUNDLE_PUT, value(req)?)?;
        }
        let (req, _) = offer(&root, "overflow")?;
        assert!(request(&root, "ssh", BUNDLE_PUT, value(req)?).is_err());
        Ok(())
    }

    #[test]
    fn runtime_gc_keeps_active_transfers_and_enforces_peer_quota() -> TestResult {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?;
        let now = SystemTime::now();
        let gc = Gc::default();
        gc.if_due(&root, now)?;
        let expired_at = now - Duration::from_millis(RETENTION_MS as u64);
        let age = |path: &Path| {
            fs::File::options()
                .write(true)
                .open(path)?
                .set_modified(expired_at)
        };
        let (live, source) = offer(&root, "live")?;
        let hash = &live.manifest.entries[0].chunks[0];
        let path = |span: &str| {
            task(&root, "ssh", span)
                .join("context-incoming")
                .join(&live.key.bundle_id)
        };

        for span in ["live", "old", "spare-1", "spare-2"] {
            let (req, _) = offer(&root, span)?;
            request(&root, "ssh", BUNDLE_PUT, value(req)?)?;
        }
        age(&path("old").join("manifest.json"))?;
        let part_name = format!("{hash}.part");
        fs::write(path("old").join(&part_name), b"old")?;
        age(&path("old").join(&part_name))?;
        // An old part in an otherwise active transfer may be restarted.
        fs::write(path("spare-1").join(&part_name), b"expired")?;
        age(&path("spare-1").join(&part_name))?;
        let bytes = source.compressed_chunk(hash, 7)?;
        let put = |offset, done, data| {
            value(ContextPart {
                key: live.key.clone(),
                hash: hash.clone(),
                offset,
                done,
                data: BASE64_STANDARD.encode(data),
            })
        };
        request(&root, "ssh", BUNDLE_PUT, put(0, false, &bytes[..3])?)?;
        request(&root, "ssh", BUNDLE_PUT, value(&live)?)?;
        let (extra, _) = offer(&root, "overflow")?;
        assert!(request(&root, "ssh", BUNDLE_PUT, value(&extra)?).is_err());
        assert!(!task(&root, "ssh", "overflow").exists());
        request(&root, "other", BUNDLE_PUT, value(&extra)?)?;

        let peer = root.join("context-peers/ssh");
        let store = BundleStore::new(&peer, MIN_CHUNK_BYTES);
        store.accept_chunk(hash, 7, &bytes)?;
        let chunk = peer
            .join("bundles/chunks")
            .join(&hash[..2])
            .join(format!("{hash}.zst"));
        let extra_bundle = store.build(
            None,
            vec![BundleInput {
                path: "unused".into(),
                kind: EntryKind::Doc,
                source: ContextSource::Bytes(b"unused".to_vec()),
            }],
        )?;
        let unreferenced = &extra_bundle.entries[0].chunks[0];
        let unused = peer
            .join("bundles/chunks")
            .join(&unreferenced[..2])
            .join(format!("{unreferenced}.zst"));
        age(&chunk)?;
        age(&unused)?;
        gc.if_due(&root, now + PRUNE_INTERVAL)?;
        assert!(!path("old").exists() && chunk.exists() && !unused.exists());
        assert!(path("spare-1").join("manifest.json").exists());
        assert!(!path("spare-1").join(&part_name).exists());
        assert_eq!(fs::read(path("live").join(&part_name))?, &bytes[..3]);
        request(&root, "ssh", BUNDLE_PUT, value(extra)?)?;
        let ack: ContextAck = parse(request(&root, "ssh", BUNDLE_ACK, value(&live.key)?)?)?;
        assert_eq!(ack.received, [true]);
        assert_eq!(
            request(&root, "ssh", BUNDLE_COMMIT, value(&live.key)?)?,
            live.key.bundle_id
        );
        assert!(!path("live").exists());
        Ok(())
    }

    #[test]
    fn incoming_and_checkout_ancestors_must_not_be_links() -> TestResult {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?;
        let outside = root.join("outside");
        fs::create_dir(&outside)?;
        let (req, _) = offer(&root, "linked")?;
        let task = task(&root, "ssh", "linked");
        fs::create_dir_all(&task)?;
        let redirect = |path: &Path| -> TestResult {
            #[cfg(unix)]
            std::os::unix::fs::symlink(&outside, path)?;
            #[cfg(windows)]
            assert!(std::process::Command::new("cmd.exe")
                .args(["/D", "/C", "mklink", "/J"])
                .arg(path)
                .arg(&outside)
                .status()?
                .success());
            Ok(())
        };
        let incoming = task.join("context-incoming");
        redirect(&incoming)?;
        assert!(request(&root, "ssh", BUNDLE_PUT, value(&req)?).is_err());
        #[cfg(unix)]
        fs::remove_file(&incoming)?;
        #[cfg(windows)]
        fs::remove_dir(&incoming)?;
        fs::create_dir(&incoming)?;
        redirect(&incoming.join(&req.key.bundle_id))?;
        assert!(request(&root, "ssh", BUNDLE_PUT, value(&req)?).is_err());
        assert!(outside.read_dir()?.next().is_none());
        Ok(())
    }

    #[test]
    fn linked_partial_is_never_opened_for_writing() -> TestResult {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?;
        let outside = root.join("outside.txt");
        fs::write(&outside, b"untouched")?;
        let (req, store) = offer(&root, "partial")?;
        request(&root, "ssh", BUNDLE_PUT, value(&req)?)?;
        let hash = &req.manifest.entries[0].chunks[0];
        let path = task(&root, "ssh", "partial")
            .join("context-incoming")
            .join(&req.key.bundle_id)
            .join(format!("{hash}.part"));
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, &path)?;
        #[cfg(windows)]
        if let Err(error) = std::os::windows::fs::symlink_file(&outside, &path) {
            if error.raw_os_error() == Some(1314) {
                // Symlink privilege is optional. The junction regression above is mandatory.
                return Ok(());
            }
            return Err(error.into());
        }
        assert!(request(
            &root,
            "ssh",
            BUNDLE_PUT,
            value(ContextPart {
                key: req.key,
                hash: hash.clone(),
                offset: 0,
                done: true,
                data: BASE64_STANDARD.encode(store.compressed_chunk(hash, 7)?),
            })?
        )
        .is_err());
        assert_eq!(fs::read(outside)?, b"untouched");
        Ok(())
    }

    #[test]
    fn ack_only_after_verified_final_part_and_commit_is_idempotent(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let root = &dir.path().canonicalize()?;
        let source = BundleStore::new(&root.join("source"), MIN_CHUNK_BYTES);
        let manifest = source.build(
            None,
            vec![BundleInput {
                path: "input.txt".into(),
                kind: EntryKind::Doc,
                source: ContextSource::Bytes(b"payload".to_vec()),
            }],
        )?;
        let key = ContextTransferKey {
            span_id: "subframes".into(),
            bundle_id: manifest.bundle_id.clone(),
        };
        let (hash, size) = manifest
            .chunk_sizes()?
            .into_iter()
            .next()
            .ok_or_else(incomplete)?;
        let compressed = source.compressed_chunk(hash, size)?;
        let offer = || {
            value(ContextOffer {
                key: key.clone(),
                manifest: manifest.clone(),
            })
        };
        let bitmap = || -> Result<Vec<bool>, AppError> {
            let ack: ContextAck = parse(request(root, "ssh", BUNDLE_ACK, value(&key)?)?)?;
            Ok(ack.received)
        };
        assert_eq!(
            parse::<ContextAck>(request(root, "ssh", BUNDLE_PUT, offer()?)?)?.received,
            [false]
        );
        assert!(request(root, "ssh", BUNDLE_COMMIT, value(&key)?).is_err());
        let part = |offset, done, bytes| {
            value(ContextPart {
                key: key.clone(),
                hash: hash.into(),
                offset,
                done,
                data: BASE64_STANDARD.encode(bytes),
            })
        };
        let cut = compressed.len() / 2;
        assert!(request(root, "ssh", BUNDLE_PUT, part(0, false, &compressed[..cut])?)?.is_null());
        assert_eq!(bitmap()?, [false]);
        assert!(request(
            root,
            "ssh",
            BUNDLE_PUT,
            part(cut + 1, true, &compressed[cut..])?
        )
        .is_err());
        assert_eq!(
            request(
                root,
                "ssh",
                BUNDLE_PUT,
                part(cut, true, &compressed[cut..])?
            )?,
            hash
        );
        assert_eq!(bitmap()?, [true]);
        for _ in 0..2 {
            assert_eq!(
                request(root, "ssh", BUNDLE_COMMIT, value(&key)?)?,
                key.bundle_id
            );
        }
        let leftover = task(root, "ssh", &key.span_id)
            .join("context-incoming")
            .join(&key.bundle_id);
        fs::create_dir_all(&leftover)?;
        fs::write(leftover.join(".stage-leftover"), b"partial cleanup")?;
        assert_eq!(bitmap()?, [true]);
        assert!(!leftover.exists());
        fs::create_dir_all(&leftover)?;
        assert_eq!(
            request(root, "ssh", BUNDLE_COMMIT, value(&key)?)?,
            key.bundle_id
        );
        assert!(!task(root, "ssh", &key.span_id)
            .join("context-incoming")
            .join(&key.bundle_id)
            .exists());
        assert_eq!(
            parse::<ContextAck>(request(root, "other", BUNDLE_PUT, offer()?)?)?.received,
            [false]
        );
        let records = root.join("context-peers/ssh/bundles/creations");
        assert_eq!(records.read_dir()?.count(), 1);
        let ws = Workspace::new(root, "ssh", &key.span_id)?;
        ws.discard()?;
        ws.discard()?;
        assert!(!ws.checkout().exists());
        assert_eq!(records.read_dir()?.count(), 0);
        assert!(!task(root, "ssh", &key.span_id)
            .join("context-receipt.json")
            .exists());
        // A discarded, never-started transfer may be offered again; the
        // independently retained run status still protects executed spans.
        request(root, "ssh", BUNDLE_PUT, offer()?)?;
        request(root, "ssh", BUNDLE_COMMIT, value(&key)?)?;
        assert_eq!(records.read_dir()?.count(), 1);
        Ok(())
    }
}
