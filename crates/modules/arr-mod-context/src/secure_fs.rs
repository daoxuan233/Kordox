//! Context storage walks from the filesystem root using single-component,
//! no-follow operations. Never reopen a checked directory by its path.
use std::{
    ffi::{OsStr, OsString},
    fs::File,
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
};

#[cfg(unix)]
mod unix;
#[cfg(windows)]
#[allow(unsafe_code)]
mod windows;

#[cfg(unix)]
use unix as platform;
#[cfg(windows)]
use windows as platform;

pub struct Dir(File);
use arr_kernel_api::context::{ManagedBundle, ManagedLeaf, MaterializeReceipt, ObjectId};
use std::collections::{BTreeMap, BTreeSet};
pub(crate) const RECEIPT_LIMIT: usize = 8 * 1024 * 1024;
#[cfg(test)]
thread_local! {
    pub(crate) static SYNCED: std::cell::RefCell<Option<Vec<ObjectId>>> = const { std::cell::RefCell::new(None) };
}
type Children<'a> = BTreeMap<&'a str, Vec<(&'a str, &'a str, &'a ManagedLeaf)>>;

fn index(bundle: &ManagedBundle) -> io::Result<Children<'_>> {
    let mut children = Children::new();
    for (rel, leaf) in &bundle.leaves {
        let (parent, name) = rel.rsplit_once('/').unwrap_or(("", rel));
        component(name.as_ref())?;
        if !parent.is_empty() && !bundle.leaves.get(parent).is_some_and(|p| p.directory) {
            return Err(unsafe_entry());
        }
        children.entry(parent).or_default().push((name, rel, leaf));
    }
    Ok(children)
}

pub(crate) fn identity(file: &File) -> io::Result<ObjectId> {
    platform::identity(file)
}

#[derive(Clone, Copy)]
enum Open {
    Existing,
    Create,
    Ensure,
}

impl Dir {
    pub fn receipt(&self) -> io::Result<Option<MaterializeReceipt>> {
        match self.read("context-receipt.json", RECEIPT_LIMIT) {
            Ok(bytes) => Ok(Some(
                serde_json::from_slice(&bytes).map_err(io::Error::other)?,
            )),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }
    pub(crate) fn id(&self) -> io::Result<ObjectId> {
        identity(&self.0)
    }

    pub(crate) fn create_child(&self, name: &str) -> io::Result<Self> {
        platform::open(
            &self.0,
            component(name.as_ref())?,
            Open::Create,
            true,
            false,
            false,
        )
        .map(Self)
    }

    fn install_child(&self, name: &str, private: &Self) -> io::Result<Self> {
        #[cfg(unix)]
        let dir = unix::install(private, self, component(name.as_ref())?)?;
        #[cfg(windows)]
        let dir = {
            let _ = private;
            self.create_child(name)?
        };
        self.sync()?;
        Ok(dir)
    }

    pub(crate) fn ensure_child(&self, name: &str, private: &Self) -> io::Result<(Self, bool)> {
        match self.install_child(name, private) {
            Ok(dir) => Ok((dir, true)),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                // A previous install may have stopped before flushing this name.
                self.sync()?;
                Ok((self.child(name, false)?, false))
            }
            Err(e) => Err(e),
        }
    }

    pub(crate) fn managed_file(
        &self,
        path: &str,
        leaves: &mut BTreeMap<String, ManagedLeaf>,
        private: &Self,
    ) -> io::Result<File> {
        let mut parts = path.split('/').peekable();
        let mut current = Self(self.0.try_clone()?);
        let mut rel = String::new();
        while let Some(part) = parts.next() {
            if !rel.is_empty() {
                rel.push('/');
            }
            rel.push_str(part);
            if parts.peek().is_none() {
                let file = current.new_file(part)?;
                leaves.insert(
                    rel,
                    ManagedLeaf {
                        id: identity(&file)?,
                        directory: false,
                    },
                );
                current.sync()?;
                return Ok(file);
            }
            current = if let Some(entry) = leaves.get(&rel) {
                let dir = current.child(part, false)?;
                if !entry.directory || dir.id()? != entry.id {
                    return Err(unsafe_entry());
                }
                dir
            } else {
                let dir = current.install_child(part, private)?;
                leaves.insert(
                    rel.clone(),
                    ManagedLeaf {
                        id: dir.id()?,
                        directory: true,
                    },
                );
                dir
            };
        }
        Err(unsafe_entry())
    }

    fn checked_child(&self, name: &str, id: ObjectId) -> io::Result<Self> {
        self.owned_child(name, id, false)
    }

    fn owned_child(&self, name: &str, id: ObjectId, delete: bool) -> io::Result<Self> {
        let dir = Self(platform::open(
            &self.0,
            component(name.as_ref())?,
            Open::Existing,
            true,
            false,
            delete,
        )?);
        if dir.id()? != id {
            return Err(unsafe_entry());
        }
        Ok(dir)
    }

    fn walk_owned(
        &self,
        ownership: &ManagedBundle,
        children: &Children<'_>,
        prefix: &str,
        mut release: Option<&mut platform::Removal>,
    ) -> io::Result<()> {
        let entries = children.get(prefix).map_or(&[][..], Vec::as_slice);
        let names: BTreeSet<_> = self.names()?.into_iter().collect();
        if names.len() != entries.len()
            || entries
                .iter()
                .any(|(name, _, _)| !names.contains(OsStr::new(name)))
        {
            return Err(unsafe_entry());
        }
        for &(name, rel, entry) in entries {
            let held = platform::open(
                &self.0,
                component(name.as_ref())?,
                Open::Existing,
                entry.directory,
                false,
                release.is_some(),
            )?;
            if identity(&held)? != entry.id {
                return Err(unsafe_entry());
            }
            if entry.directory {
                Self(held.try_clone()?).walk_owned(
                    ownership,
                    children,
                    rel,
                    release.as_deref_mut(),
                )?;
            }
            if let Some(removal) = release.as_deref_mut() {
                let display = format!(".kordox/ctx/{}/{rel}", ownership.bundle_id);
                removal.leaf(self, name, &held, entry.directory, entry.id, &display)?;
                drop(held);
                platform::require_absent(&self.0, name.as_ref(), entry.directory)?;
                self.sync()?;
            }
        }
        Ok(())
    }

    pub fn check_receipt(&self, receipt: &MaterializeReceipt) -> io::Result<()> {
        self.checked_inventory(receipt).map(|_| ())
    }

    fn checked_inventory<'a>(
        &self,
        receipt: &'a MaterializeReceipt,
    ) -> io::Result<Vec<Children<'a>>> {
        let [root, k, c] = receipt.dir_ids;
        if self.id()? != root || receipt.attempt.is_empty() || receipt.bundle_dirs.is_empty() {
            return Err(unsafe_entry());
        }
        let ctx = self.checked_child(".kordox", k)?.checked_child("ctx", c)?;
        let mut seen = BTreeSet::new();
        let mut indexes = Vec::with_capacity(receipt.bundle_dirs.len());
        for bundle in &receipt.bundle_dirs {
            if !seen.insert(&bundle.bundle_id) {
                return Err(unsafe_entry());
            }
            let children = index(bundle)?;
            ctx.checked_child(&bundle.bundle_id, bundle.id)?
                .walk_owned(bundle, &children, "", None)?;
            indexes.push(children);
        }
        Ok(indexes)
    }

    pub(crate) fn release(&self, receipt: &MaterializeReceipt, private: &Self) -> io::Result<()> {
        let indexes = self.checked_inventory(receipt)?;
        let [_, k, c] = receipt.dir_ids;
        let kordox = self.owned_child(".kordox", k, receipt.created_kordox)?;
        let ctx = kordox.owned_child("ctx", c, receipt.created_ctx)?;
        let mut removal = platform::Removal::new(private, receipt)?;
        let result = (|| {
            for (bundle, children) in receipt.bundle_dirs.iter().zip(&indexes) {
                let dir = ctx.owned_child(&bundle.bundle_id, bundle.id, true)?;
                dir.walk_owned(bundle, children, "", Some(&mut removal))?;
                ctx.remove_owned_dir(
                    &bundle.bundle_id,
                    dir,
                    bundle.id,
                    &mut removal,
                    &format!(".kordox/ctx/{}", bundle.bundle_id),
                )?;
            }
            if ctx.id()? != kordox.child("ctx", false)?.id()? {
                return Err(unsafe_entry());
            }
            let empty = ctx.names()?.is_empty();
            if empty && receipt.created_ctx {
                kordox.remove_owned_dir("ctx", ctx, c, &mut removal, ".kordox/ctx")?;
            } else {
                drop(ctx);
            }
            if kordox.id()? != self.child(".kordox", false)?.id()? {
                return Err(unsafe_entry());
            }
            let empty = kordox.names()?.is_empty();
            if empty && receipt.created_kordox {
                self.remove_owned_dir(".kordox", kordox, k, &mut removal, ".kordox")?;
            }
            Ok(())
        })();
        match (result, removal.finish(private)) {
            (Err(error), Err(cleanup)) => Err(io::Error::other(format!("{error}; {cleanup}"))),
            (result, cleanup) => result.and(cleanup),
        }
    }

    fn remove_owned_dir(
        &self,
        name: &str,
        held: Dir,
        id: ObjectId,
        removal: &mut platform::Removal,
        display: &str,
    ) -> io::Result<()> {
        removal.leaf(self, name, &held.0, true, id, display)?;
        drop(held);
        platform::require_absent(&self.0, name.as_ref(), true)?;
        self.sync()
    }
    pub fn open(path: &Path, create: bool) -> io::Result<Self> {
        if path.components().any(|part| part == Component::ParentDir) {
            return Err(unsafe_entry());
        }
        let absolute = std::path::absolute(path)?;
        let mut parts = absolute.components().peekable();
        let mut anchor = PathBuf::new();
        if matches!(parts.peek(), Some(Component::Prefix(_))) {
            if let Some(prefix) = parts.next() {
                anchor.push(prefix.as_os_str());
            }
        }
        match parts.next() {
            Some(Component::RootDir) => anchor.push(Component::RootDir.as_os_str()),
            _ => return Err(unsafe_entry()),
        }
        let mut dir = Self(platform::root(&anchor)?);
        for part in parts {
            let Component::Normal(name) = part else {
                return Err(unsafe_entry());
            };
            dir = dir.child(name, create)?;
        }
        Ok(dir)
    }

    pub fn descend(self, path: &Path, create: bool) -> io::Result<Self> {
        let mut dir = self;
        for part in path.components() {
            let Component::Normal(name) = part else {
                return Err(unsafe_entry());
            };
            dir = dir.child(name, create)?;
        }
        Ok(dir)
    }

    pub fn child(&self, name: impl AsRef<OsStr>, create: bool) -> io::Result<Self> {
        let name = component(name.as_ref())?;
        match platform::open(&self.0, name, Open::Existing, true, false, false) {
            Ok(dir) => Ok(Self(dir)),
            Err(error) if create && error.kind() == io::ErrorKind::NotFound => {
                let dir = platform::open(&self.0, name, Open::Ensure, true, false, false)?;
                self.sync()?;
                Ok(Self(dir))
            }
            Err(error) => Err(error),
        }
    }

    pub fn open_file(&self, name: impl AsRef<OsStr>, write: bool) -> io::Result<File> {
        self.file(name.as_ref(), Open::Existing, write)
    }

    pub fn new_file(&self, name: impl AsRef<OsStr>) -> io::Result<File> {
        self.file(name.as_ref(), Open::Create, true)
    }

    fn file(&self, name: &OsStr, mode: Open, write: bool) -> io::Result<File> {
        platform::open(&self.0, component(name)?, mode, false, write, false)
    }

    pub fn read(&self, name: &str, limit: usize) -> io::Result<Vec<u8>> {
        let mut bytes = Vec::new();
        self.open_file(name, false)?
            .take(limit as u64 + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() > limit {
            return Err(unsafe_entry());
        }
        Ok(bytes)
    }

    pub fn names(&self) -> io::Result<Vec<OsString>> {
        platform::names(&self.0)
    }

    pub fn modified(&self) -> io::Result<std::time::SystemTime> {
        self.0.metadata()?.modified()
    }

    pub fn remove_file(&self, name: impl AsRef<OsStr>) -> io::Result<()> {
        platform::remove(&self.0, component(name.as_ref())?, false)
    }

    pub fn remove_dir(&self, name: impl AsRef<OsStr>) -> io::Result<()> {
        platform::remove(&self.0, component(name.as_ref())?, true)
    }

    pub fn publish(&self, name: &str, data: &[u8]) -> io::Result<()> {
        match self.open_file(name, false) {
            Ok(_) => (),
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Err(error) => return Err(error),
        }
        let (temp, mut file) = (0..16)
            .find_map(|_| {
                let temp = temp_name();
                match self.new_file(&temp) {
                    Err(error) if error.kind() == io::ErrorKind::AlreadyExists => None,
                    result => Some(result.map(|file| (temp, file))),
                }
            })
            .ok_or_else(unsafe_entry)??;
        let result = (|| {
            file.write_all(data)?;
            file.sync_all()?;
            drop(file);
            self.rename(&temp, name, false)?;
            self.sync()
        })();
        if result.is_err() {
            let _ = self.remove_file(&temp);
        }
        result
    }

    pub fn sync(&self) -> io::Result<()> {
        #[cfg(any(test, feature = "test-hooks"))]
        sync_probe::before(self)?;
        #[cfg(unix)]
        self.0.sync_all()?;
        #[cfg(windows)]
        platform::sync(&self.0)?;
        #[cfg(test)]
        SYNCED.with_borrow_mut(|trace| -> io::Result<()> {
            if let Some(ids) = trace {
                ids.push(self.id()?);
            }
            Ok(())
        })?;
        Ok(())
    }

    pub(crate) fn staging(&self) -> io::Result<(String, Self)> {
        for _ in 0..16 {
            let name = temp_name();
            match platform::open(&self.0, OsStr::new(&name), Open::Create, true, false, false) {
                Ok(dir) => return Ok((name, Self(dir))),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(error),
            }
        }
        Err(unsafe_entry())
    }

    pub(crate) fn staging_owned(&self, private: &Self) -> io::Result<(String, Self)> {
        for _ in 0..16 {
            let name = temp_name();
            match self.install_child(&name, private) {
                Ok(dir) => return Ok((name, dir)),
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(e),
            }
        }
        Err(unsafe_entry())
    }

    /// Publish a new tree with one relative rename. Existing verified bundles
    /// are handled by the caller; directory publication never replaces them.
    pub(crate) fn publish_dir(&self, from: &str, to: &str) -> io::Result<()> {
        self.rename(from, to, true)
    }

    fn rename(&self, from: &str, to: &str, directory: bool) -> io::Result<()> {
        platform::rename(
            &self.0,
            component(OsStr::new(from))?,
            component(OsStr::new(to))?,
            directory,
        )
    }

    #[cfg(test)]
    pub(crate) fn remove_tree(&self, name: &str) -> io::Result<()> {
        let child = self.child(name, false)?;
        for entry in child.names()? {
            match child.remove_file(&entry) {
                Ok(()) => (),
                Err(_) => match entry.to_str() {
                    Some(entry) => child.remove_tree(entry)?,
                    None => return Err(unsafe_entry()),
                },
            }
        }
        drop(child);
        self.remove_dir(name)
    }
}

#[cfg(any(test, feature = "test-hooks"))]
pub mod sync_probe {
    use super::*;
    thread_local! {
        static FAIL: std::cell::Cell<Option<ObjectId>> = const { std::cell::Cell::new(None) };
    }

    /// Interrupt the next flush of this directory on the calling thread.
    pub fn with_failure<T>(dir: &Dir, op: impl FnOnce() -> T) -> io::Result<T> {
        let id = dir.id()?;
        assert!(FAIL.replace(Some(id)).is_none());
        let result = op();
        assert!(
            FAIL.take().is_none(),
            "did not reach the selected directory flush"
        );
        Ok(result)
    }

    pub(super) fn before(dir: &Dir) -> io::Result<()> {
        if let Some(id) = FAIL.get() {
            if dir.id()? == id {
                FAIL.set(None);
                return Err(io::ErrorKind::Interrupted.into());
            }
        }
        Ok(())
    }
}

fn temp_name() -> String {
    use std::hash::{BuildHasher, RandomState};
    format!(".stage-{:016x}", RandomState::new().hash_one(0u8))
}

fn component(name: &OsStr) -> io::Result<&OsStr> {
    if matches!(Path::new(name).components().next(), Some(Component::Normal(part)) if part == name)
        && !name
            .as_encoded_bytes()
            .iter()
            .any(|b| matches!(b, 0 | b':' | b'\\' | b'/'))
    {
        Ok(name)
    } else {
        Err(unsafe_entry())
    }
}

// Register by live filesystem identity so a probe follows a release onto its blocking worker.
#[cfg(any(test, feature = "test-hooks"))]
pub mod release_probe {
    use super::*;
    use std::sync::Mutex;
    type Callback = Box<dyn FnOnce() -> io::Result<()> + Send>;
    static CALLBACKS: Mutex<Vec<(ObjectId, Callback)>> = Mutex::new(Vec::new());

    pub struct Registration(ObjectId);
    impl Drop for Registration {
        fn drop(&mut self) {
            CALLBACKS
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .retain(|(id, _)| *id != self.0);
        }
    }
    pub fn on_leaf(
        id: ObjectId,
        callback: impl FnOnce() -> io::Result<()> + Send + 'static,
    ) -> Registration {
        let mut hooks = CALLBACKS.lock().unwrap_or_else(|e| e.into_inner());
        assert!(!hooks.iter().any(|(target, _)| *target == id));
        hooks.push((id, Box::new(callback)));
        Registration(id)
    }

    pub fn with_stop<T>(id: ObjectId, release: impl FnOnce() -> T) -> T {
        let _guard = on_leaf(id, || Err(io::ErrorKind::Interrupted.into()));
        let result = release();
        assert!(
            !CALLBACKS
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .iter()
                .any(|(target, _)| *target == id),
            "release did not reach the selected leaf"
        );
        result
    }

    pub fn entry_id(parent: &Dir, name: &OsStr, directory: bool) -> io::Result<ObjectId> {
        identity(&platform::open(
            &parent.0,
            component(name)?,
            Open::Existing,
            directory,
            false,
            false,
        )?)
    }

    #[cfg(unix)]
    pub use super::unix::unlink_probe::{trace_unlinks, Unlink};

    pub(super) fn before_removal(id: ObjectId) -> io::Result<()> {
        let mut hooks = CALLBACKS.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(i) = hooks.iter().position(|(target, _)| *target == id) {
            let (_, action) = hooks.swap_remove(i);
            drop(hooks);
            action()
        } else {
            Ok(())
        }
    }
}

pub(crate) fn unsafe_entry() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "Unsafe context storage entry")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn existing_child_retries_failed_parent_flush() -> io::Result<()> {
        let tmp = tempfile::tempdir()?;
        let parent = Dir::open(&tmp.path().canonicalize()?, false)?;
        let private = parent.create_child("private")?;
        let work = parent.create_child("work")?;
        let ensure = || work.ensure_child(".kordox", &private);
        let first = sync_probe::with_failure(&work, ensure)?;
        assert!(matches!(first, Err(e) if e.kind() == io::ErrorKind::Interrupted));
        let id = work.child(".kordox", false)?.id()?;
        let retry = sync_probe::with_failure(&work, ensure)?;
        assert!(matches!(retry, Err(e) if e.kind() == io::ErrorKind::Interrupted));
        let (dir, created) = ensure()?;
        assert!(!created);
        assert_eq!(dir.id()?, id);
        Ok(())
    }

    #[test]
    fn interruption_after_leaf_check_preserves_the_verified_name() -> io::Result<()> {
        for directory in [false, true] {
            let tmp = tempfile::tempdir()?;
            let parent = Dir::open(&tmp.path().canonicalize()?, false)?;
            let root = parent.create_child("work")?;
            let private = parent.create_child("private")?;
            let k = root.create_child(".kordox")?;
            let ctx = k.create_child("ctx")?;
            let bundle = ctx.create_child("bundle")?;
            let mut leaves = BTreeMap::new();
            bundle
                .managed_file("dir/file", &mut leaves, &private)?
                .write_all(b"owned")?;
            let rel = if directory { "dir" } else { "dir/file" };
            let target = leaves[rel].id;
            let receipt = MaterializeReceipt {
                attempt: "probe".into(),
                dir_ids: [root.id()?, k.id()?, ctx.id()?],
                created_ctx: false,
                created_kordox: false,
                bundle_dirs: vec![ManagedBundle {
                    bundle_id: "bundle".into(),
                    id: bundle.id()?,
                    leaves,
                }],
            };
            let err = release_probe::with_stop(target, || root.release(&receipt, &private))
                .err()
                .ok_or_else(|| io::Error::other("release passed the requested stop"))?;
            assert_eq!(err.kind(), io::ErrorKind::Interrupted);
            let dir = bundle.child("dir", false)?;
            if directory {
                assert_eq!(dir.id()?, target);
                assert!(
                    dir.names()?.is_empty(),
                    "registered child was already retired"
                );
            } else {
                assert_eq!(identity(&dir.open_file("file", false)?)?, target);
                assert_eq!(dir.read("file", 16)?, b"owned");
            }
            assert_eq!(root.names()?, [OsString::from(".kordox")]);
        }
        Ok(())
    }

    #[test]
    fn reused_numeric_id_without_its_birth_is_not_owned() -> io::Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = Dir::open(&tmp.path().canonicalize()?, false)?;
        let k = root.create_child(".kordox")?;
        let ctx = k.create_child("ctx")?;
        let bundle = ctx.create_child("bundle")?;
        let mut leaves = BTreeMap::new();
        bundle
            .managed_file("file", &mut leaves, &root)?
            .write_all(b"keep")?;
        // Model the kernel returning exactly the recorded volume/file number
        // for a new lifetime. The only distinction is the birth evidence.
        let leaf = leaves.get_mut("file").ok_or_else(unsafe_entry)?;
        leaf.id.birth.0 ^= 1;
        let receipt = MaterializeReceipt {
            attempt: "reused".into(),
            dir_ids: [root.id()?, k.id()?, ctx.id()?],
            created_ctx: true,
            created_kordox: true,
            bundle_dirs: vec![ManagedBundle {
                bundle_id: "bundle".into(),
                id: bundle.id()?,
                leaves,
            }],
        };
        assert!(root.release(&receipt, &root).is_err());
        assert_eq!(bundle.read("file", 4)?, b"keep");
        Ok(())
    }

    #[test]
    fn round_trip_relative_operations() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().canonicalize()?;
        let root =
            Dir::open(&path, false).map_err(|e| io::Error::other(format!("open root: {e}")))?;
        let child = root
            .child("child", true)
            .map_err(|e| io::Error::other(format!("create dir: {e}")))?;
        child
            .publish("file", b"payload")
            .map_err(|e| io::Error::other(format!("publish file: {e}")))?;
        assert_eq!(
            child
                .names()
                .map_err(|e| io::Error::other(format!("list: {e}")))?,
            [OsString::from("file")]
        );
        assert_eq!(
            child
                .read("file", 7)
                .map_err(|e| io::Error::other(format!("read: {e}")))?,
            b"payload"
        );
        let (name, stage) = child
            .staging()
            .map_err(|e| io::Error::other(format!("stage: {e}")))?;
        stage.new_file("entry")?.write_all(b"verified")?;
        drop(stage);
        child
            .publish_dir(&name, "published")
            .map_err(|e| io::Error::other(format!("publish dir: {e}")))?;
        assert_eq!(
            child.child("published", false)?.read("entry", 8)?,
            b"verified"
        );
        child
            .remove_tree("published")
            .map_err(|e| io::Error::other(format!("remove tree: {e}")))?;
        child
            .remove_file("file")
            .map_err(|e| io::Error::other(format!("remove file: {e}")))?;
        assert!(child.names()?.is_empty());
        Ok(())
    }
}
