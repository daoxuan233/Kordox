//! Observe fixture identities and bytes at the actual verify-to-retire boundary.
use arr_kernel_api::context::{MaterializeReceipt, ObjectId};
use arr_mod_context::secure_fs::{release_probe::entry_id, Dir};
use std::{
    fs, io,
    path::{Path, PathBuf},
};

pub struct StaleLeaf {
    path: PathBuf,
    directory: bool,
    replacement: (ObjectId, ObjectId, Vec<u8>),
    moved: Option<(PathBuf, ObjectId)>,
}

pub struct Window {
    _guard: arr_mod_context::secure_fs::release_probe::Registration,
    observed: std::sync::Arc<std::sync::Mutex<Option<StaleLeaf>>>,
}

impl Window {
    pub fn arm(
        dest: PathBuf,
        scratch: PathBuf,
        receipt: &MaterializeReceipt,
        directory: bool,
        move_aside: bool,
    ) -> io::Result<Self> {
        let id = receipt.bundle_dirs[0].leaves[relative(directory)].id;
        let receipt = receipt.clone();
        let observed = std::sync::Arc::new(std::sync::Mutex::new(None));
        let slot = observed.clone();
        let guard = arr_mod_context::secure_fs::release_probe::on_leaf(id, move || {
            let change =
                StaleLeaf::replace(&dest, &scratch, &receipt, directory, move_aside, true)?;
            *slot
                .lock()
                .map_err(|_| io::Error::other("fixture poisoned"))? = Some(change);
            Ok(())
        });
        Ok(Self {
            _guard: guard,
            observed,
        })
    }

    pub fn check(&self, work: &Path) -> io::Result<[ObjectId; 2]> {
        let observed = self
            .observed
            .lock()
            .map_err(|_| io::Error::other("fixture poisoned"))?;
        let change = observed
            .as_ref()
            .ok_or_else(|| io::Error::other("window replacement did not complete"))?;
        change.check(work)
    }
}

fn id(path: &Path, directory: bool) -> io::Result<ObjectId> {
    let parent = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    let name = path.file_name().ok_or(io::ErrorKind::InvalidInput)?;
    entry_id(&Dir::open(parent, false)?, name, directory)
}

fn contents(path: &Path, directory: bool) -> io::Result<(ObjectId, ObjectId, Vec<u8>)> {
    let data = if directory {
        path.join("keep")
    } else {
        path.into()
    };
    Ok((id(path, directory)?, id(&data, false)?, fs::read(data)?))
}

pub fn relative(directory: bool) -> &'static str {
    if directory {
        "nested"
    } else {
        "nested/input.md"
    }
}

pub fn check_interrupted(
    dest: &Path,
    receipt: &MaterializeReceipt,
    directory: bool,
) -> io::Result<()> {
    let rel = relative(directory);
    let target = dest.join(rel);
    assert_eq!(
        id(&target, directory)?,
        receipt.bundle_dirs[0].leaves[rel].id
    );
    if directory {
        assert!(fs::read_dir(target)?.next().is_none());
    } else {
        assert_eq!(fs::read(target)?, b"evidence");
    }
    Ok(())
}

impl StaleLeaf {
    pub fn prepare(
        dest: &Path,
        scratch: &Path,
        receipt: &MaterializeReceipt,
        directory: bool,
        move_aside: bool,
    ) -> io::Result<Self> {
        Self::replace(dest, scratch, receipt, directory, move_aside, false)
    }

    fn replace(
        dest: &Path,
        scratch: &Path,
        receipt: &MaterializeReceipt,
        directory: bool,
        move_aside: bool,
        in_window: bool,
    ) -> io::Result<Self> {
        let rel = relative(directory);
        let path = dest.join(rel);
        let original = receipt.bundle_dirs[0].leaves[rel].id;
        assert_eq!(id(&path, directory)?, original);
        let create = |at: &Path| {
            if directory {
                fs::create_dir(at)?;
                fs::write(at.join("keep"), b"unowned directory contents")
            } else {
                fs::write(at, b"unowned file contents")
            }
        };
        if !in_window {
            if directory {
                fs::remove_file(path.join("input.md"))?;
            }
        } else if directory {
            assert!(fs::read_dir(&path)?.next().is_none());
        }
        let moved = if move_aside {
            let saved = scratch.join("original");
            fs::rename(&path, &saved)?;
            Some((saved, original))
        } else {
            if directory {
                fs::remove_dir(&path)?
            } else {
                fs::remove_file(&path)?
            }
            None
        };
        create(&path)?;
        let replacement = contents(&path, directory)?;
        assert_ne!(original, replacement.0);
        Ok(Self {
            path,
            directory,
            replacement,
            moved,
        })
    }

    pub fn check(&self, work: &Path) -> io::Result<[ObjectId; 2]> {
        assert_eq!(contents(&self.path, self.directory)?, self.replacement);
        if let Some((saved, original)) = &self.moved {
            assert_eq!(id(saved, self.directory)?, *original);
            if self.directory {
                assert!(fs::read_dir(saved)?.next().is_none());
            } else {
                assert_eq!(fs::read(saved)?, b"evidence");
            }
        }
        check_no_staging(work)?;
        Ok([self.replacement.0, self.replacement.1])
    }
}

pub fn check_no_staging(work: &Path) -> io::Result<()> {
    for entry in fs::read_dir(work)? {
        assert!(!entry?.file_name().to_string_lossy().starts_with(".stage-"));
    }
    Ok(())
}
