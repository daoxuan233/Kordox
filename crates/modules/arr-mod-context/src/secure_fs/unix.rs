use std::{ffi::OsStr, fs::File, io, os::unix::ffi::OsStrExt, path::Path};

use rustix::fs::{self, AtFlags, Dir, Mode, OFlags};

use super::{unsafe_entry, Open, OsString};
use super::{Dir as Root, MaterializeReceipt, ObjectId};
use std::io::Read;
use std::os::unix::fs::MetadataExt;

pub(super) fn identity(file: &File) -> io::Result<ObjectId> {
    let meta = file.metadata()?;
    let (birth, generation) = lifetime(file)?;
    Ok(ObjectId {
        volume: meta.dev(),
        file: u128::from(meta.ino()).to_le_bytes(),
        birth,
        generation,
    })
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[allow(unsafe_code)]
fn lifetime(file: &File) -> io::Result<((u64, u32), u32)> {
    use rustix::ioctl::{ioctl, opcode, Opcode, Updater};
    let stat = fs::statx(file, "", AtFlags::EMPTY_PATH, fs::StatxFlags::BTIME)?;
    if stat.stx_mask & fs::StatxFlags::BTIME.bits() == 0 {
        return Err(io::ErrorKind::Unsupported.into());
    }
    // FS_IOC_GETVERSION encodes sizeof(long) but writes an int. Do not
    // fall back to an inode alone on filesystems without generation support.
    const VERSION: Opcode = opcode::read::<std::ffi::c_long>(b'v', 1);
    let mut generation: std::ffi::c_long = 0;
    unsafe { ioctl(file, Updater::<VERSION, _>::new(&mut generation)) }?;
    let bytes = generation.to_ne_bytes();
    checked_lifetime(
        (stat.stx_btime.tv_sec as u64, stat.stx_btime.tv_nsec),
        u32::from_ne_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]),
    )
}

#[cfg(target_vendor = "apple")]
fn lifetime(file: &File) -> io::Result<((u64, u32), u32)> {
    let born = file
        .metadata()?
        .created()?
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| unsafe_entry())?;
    // XNU masks st_gen for unprivileged callers. Keep it when available,
    // but require nonzero birthtime even when a generation was reported.
    checked_lifetime(
        (born.as_secs(), born.subsec_nanos()),
        fs::fstat(file)?.st_gen,
    )
}

#[cfg(any(
    test,
    target_os = "linux",
    target_os = "android",
    target_vendor = "apple"
))]
fn checked_lifetime(birth: (u64, u32), generation: u32) -> io::Result<((u64, u32), u32)> {
    if birth == (0, 0) || (cfg!(any(target_os = "linux", target_os = "android")) && generation == 0)
    {
        return Err(io::ErrorKind::Unsupported.into());
    }
    Ok((birth, generation))
}

#[cfg(not(any(target_os = "linux", target_os = "android", target_vendor = "apple")))]
fn lifetime(_: &File) -> io::Result<((u64, u32), u32)> {
    Err(io::ErrorKind::Unsupported.into())
}

pub(super) struct Removal {
    stage: Root,
    name: String,
    seq: usize,
}

fn move_new(from: &File, name: &OsStr, to: &File, slot: &OsStr) -> io::Result<()> {
    #[cfg(any(
        target_os = "linux",
        target_os = "android",
        target_vendor = "apple",
        target_os = "redox"
    ))]
    return Ok(fs::renameat_with(
        from,
        name,
        to,
        slot,
        fs::RenameFlags::NOREPLACE,
    )?);
    #[cfg(not(any(
        target_os = "linux",
        target_os = "android",
        target_vendor = "apple",
        target_os = "redox"
    )))]
    Err(io::ErrorKind::Unsupported.into())
}

// mkdirat has no fd-returning disposition. Allocate in the same private
// authority domain as the signed journal, never at the contested checkout
// name. EXDEV is an error: copying would lose the held object's identity.
pub(super) fn install(private: &Root, target: &Root, name: &OsStr) -> io::Result<Root> {
    install_with_identity(private, target, name, identity)
}

#[allow(unsafe_code)]
fn install_with_identity(
    private: &Root,
    target: &Root,
    name: &OsStr,
    identity: impl FnOnce(&File) -> io::Result<ObjectId>,
) -> io::Result<Root> {
    unsafe extern "C" {
        fn geteuid() -> u32;
    }
    let parent = private.0.metadata()?;
    if parent.uid() != unsafe { geteuid() } || parent.mode() & 0o077 != 0 {
        return Err(unsafe_entry());
    }
    let (slot, held) = private.staging()?;
    let publish = || -> io::Result<ObjectId> {
        let meta = held.0.metadata()?;
        if meta.uid() != unsafe { geteuid() }
            || meta.mode() & 0o7777 != 0o700
            || !held.names()?.is_empty()
        {
            return Err(unsafe_entry());
        }
        let expected = identity(&held.0)?;
        held.sync()?;
        move_new(&private.0, slot.as_ref(), &target.0, name)?;
        Ok(expected)
    };
    let expected = match publish() {
        Ok(id) => id,
        Err(e) => {
            private.remove_dir(slot)?;
            return Err(e);
        }
    };
    private.sync()?;
    if expected != target.child(name, false)?.id()? {
        return Err(unsafe_entry());
    }
    Ok(held)
}

fn checked(file: &File, id: ObjectId, directory: bool) -> io::Result<()> {
    if identity(file)? != id
        || if directory {
            !names(file)?.is_empty()
        } else {
            file.metadata()?.nlink() != 1
        }
    {
        return Err(unsafe_entry());
    }
    Ok(())
}

impl Removal {
    #[allow(unsafe_code)]
    pub(super) fn new(root: &Root, receipt: &MaterializeReceipt) -> io::Result<Self> {
        unsafe extern "C" {
            fn geteuid() -> u32;
        }
        let mut random = File::open("/dev/urandom")?;
        for _ in 0..16 {
            let mut bytes = [0; 16];
            random.read_exact(&mut bytes)?;
            let name = format!(".stage-{:032x}", u128::from_ne_bytes(bytes));
            let stage = match root.create_child(&name) {
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                other => other?,
            };
            let removal = Self {
                stage,
                name,
                seq: 0,
            };
            let validate = || -> io::Result<()> {
                let meta = removal.stage.0.metadata()?;
                if meta.uid() != unsafe { geteuid() }
                    || meta.mode() & 0o7777 != 0o700
                    || receipt.dir_ids.iter().any(|id| id.volume != meta.dev())
                    || receipt.bundle_dirs.iter().any(|b| {
                        b.id.volume != meta.dev()
                            || b.leaves.values().any(|e| e.id.volume != meta.dev())
                    })
                    || !removal.stage.names()?.is_empty()
                {
                    return Err(unsafe_entry());
                }
                Ok(())
            };
            if let Err(error) = validate() {
                removal.finish(root)?;
                return Err(error);
            }
            return Ok(removal);
        }
        Err(unsafe_entry())
    }

    pub(super) fn leaf(
        &mut self,
        parent: &Root,
        name: &str,
        held: &File,
        directory: bool,
        id: ObjectId,
        rel: &str,
    ) -> io::Result<()> {
        checked(held, id, directory)?;
        self.seq += 1;
        let slot = self.seq.to_string();
        #[cfg(any(test, feature = "test-hooks"))]
        super::release_probe::before_removal(id)?;
        move_new(&parent.0, name.as_ref(), &self.stage.0, slot.as_ref())?;
        self.retire_slot(parent, name, &slot, directory, id, rel)
    }

    // Re-open the slot, not the original name. A failed identification never
    // authorizes an unlink, including when the original name is occupied again.
    fn retire_slot(
        &self,
        parent: &Root,
        name: &str,
        slot: &str,
        directory: bool,
        id: ObjectId,
        rel: &str,
    ) -> io::Result<()> {
        let mut observed = None;
        let result = (|| {
            let staged = open(
                &self.stage.0,
                slot.as_ref(),
                Open::Existing,
                directory,
                false,
                false,
            )?;
            observed = Some(identity(&staged)?);
            checked(&staged, id, directory)?;
            remove(&self.stage.0, slot.as_ref(), directory)
        })();
        if let Err(e) = result {
            if move_new(&self.stage.0, slot.as_ref(), &parent.0, name.as_ref()).is_err() {
                return Err(io::Error::other(format!("Could not restore {rel}; retained at {}/{slot}; expected {id:?}, found {observed:?}", self.name)));
            }
            return Err(e);
        }
        Ok(())
    }

    pub(super) fn finish(self, root: &Root) -> io::Result<()> {
        // rmdir itself requires emptiness; an enumeration error must not
        // prevent cleanup of a directory that we can still identify.
        if self.stage.names().is_ok_and(|names| !names.is_empty()) {
            return Err(io::Error::other(format!(
                "Retaining nonempty staging directory {}",
                self.name
            )));
        }
        let result = (|| {
            let stat = fs::statat(&root.0, self.name.as_str(), AtFlags::SYMLINK_NOFOLLOW)?;
            let held = fs::fstat(&self.stage.0)?;
            if stat.st_dev != held.st_dev || stat.st_ino != held.st_ino {
                return Err(unsafe_entry());
            }
            remove(&root.0, self.name.as_ref(), true)?;
            require_absent(&root.0, self.name.as_ref(), true)
        })();
        result.map_err(|e| io::Error::other(format!("Could not retire {}: {e}", self.name)))
    }
}

const DIRECTORY: OFlags = OFlags::DIRECTORY
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC);
const PRIVATE_DIR: Mode = Mode::RWXU;

pub(super) fn require_absent(parent: &File, name: &OsStr, _: bool) -> io::Result<()> {
    match fs::statat(parent, name, AtFlags::SYMLINK_NOFOLLOW) {
        Err(rustix::io::Errno::NOENT) => Ok(()),
        Err(e) => Err(e.into()),
        Ok(_) => Err(unsafe_entry()),
    }
}

pub(super) fn root(path: &Path) -> io::Result<File> {
    Ok(fs::open(path, DIRECTORY | OFlags::RDONLY, Mode::empty())?.into())
}

pub(super) fn open(
    parent: &File,
    name: &OsStr,
    mode: Open,
    directory: bool,
    write: bool,
    _delete: bool,
) -> io::Result<File> {
    if directory {
        if !matches!(mode, Open::Existing) {
            match fs::mkdirat(parent, name, PRIVATE_DIR) {
                Err(rustix::io::Errno::EXIST) if matches!(mode, Open::Ensure) => (),
                result => result?,
            }
        }
        return match fs::openat(parent, name, DIRECTORY | OFlags::RDONLY, Mode::empty()) {
            Ok(fd) => Ok(fd.into()),
            Err(e) if matches!(mode, Open::Create) => {
                // Exclusive directory allocation is only used in private
                // storage. A failed open must not strand the empty slot.
                fs::unlinkat(parent, name, AtFlags::REMOVEDIR)?;
                Err(e.into())
            }
            Err(e) => Err(e.into()),
        };
    }
    // NONBLOCK avoids hanging on a FIFO before we can check the opened type.
    let mut flags = OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK;
    flags |= if write { OFlags::RDWR } else { OFlags::RDONLY };
    if matches!(mode, Open::Create) {
        flags |= OFlags::CREATE | OFlags::EXCL;
    }
    let file = fs::openat(parent, name, flags, Mode::RUSR | Mode::WUSR)?;
    let stat = fs::fstat(&file)?;
    if fs::FileType::from_raw_mode(stat.st_mode) != fs::FileType::RegularFile
        || (write && stat.st_nlink != 1)
    {
        return Err(unsafe_entry());
    }
    Ok(file.into())
}

pub(super) fn names(parent: &File) -> io::Result<Vec<OsString>> {
    Dir::read_from(parent)?
        .filter_map(|entry| match entry {
            Ok(entry) => match entry.file_name().to_bytes() {
                b"." | b".." => None,
                name => Some(Ok(OsStr::from_bytes(name).to_owned())),
            },
            Err(error) => Some(Err(error.into())),
        })
        .collect()
}

pub(super) fn remove(parent: &File, name: &OsStr, directory: bool) -> io::Result<()> {
    let flags = if directory {
        AtFlags::REMOVEDIR
    } else {
        AtFlags::empty()
    };
    #[cfg(any(test, feature = "test-hooks"))]
    unlink_probe::record_unlink(parent, name, flags);
    Ok(fs::unlinkat(parent, name, flags)?)
}

pub(super) fn rename(parent: &File, from: &OsStr, to: &OsStr, directory: bool) -> io::Result<()> {
    if directory {
        #[cfg(any(
            target_os = "linux",
            target_os = "android",
            target_os = "redox",
            target_vendor = "apple"
        ))]
        return Ok(fs::renameat_with(
            parent,
            from,
            parent,
            to,
            fs::RenameFlags::NOREPLACE,
        )?);
        #[cfg(not(any(
            target_os = "linux",
            target_os = "android",
            target_os = "redox",
            target_vendor = "apple"
        )))]
        return Err(io::ErrorKind::Unsupported.into());
    }
    Ok(fs::renameat(parent, from, parent, to)?)
}

#[cfg(any(test, feature = "test-hooks"))]
pub(super) mod unlink_probe {
    use super::*;
    use std::cell::RefCell;

    #[derive(Debug, PartialEq)]
    pub struct Unlink {
        pub parent: Option<ObjectId>,
        pub name: OsString,
        pub target: Option<ObjectId>,
        pub flags: AtFlags,
    }

    thread_local! {
        static UNLINKS: RefCell<Option<Vec<Unlink>>> = const { RefCell::new(None) };
    }

    pub(super) fn record_unlink(parent: &File, name: &OsStr, flags: AtFlags) {
        UNLINKS.with_borrow_mut(|trace| {
            if let Some(trace) = trace {
                let target = open(
                    parent,
                    name,
                    Open::Existing,
                    flags.contains(AtFlags::REMOVEDIR),
                    false,
                    false,
                )
                .and_then(|file| identity(&file))
                .ok();
                trace.push(Unlink {
                    parent: identity(parent).ok(),
                    name: name.into(),
                    target,
                    flags,
                });
            }
        });
    }

    pub fn trace_unlinks<R>(f: impl FnOnce() -> R) -> (R, Vec<Unlink>) {
        struct Reset;
        impl Drop for Reset {
            fn drop(&mut self) {
                UNLINKS.with_borrow_mut(|log| *log = None);
            }
        }
        assert!(UNLINKS.replace(Some(Vec::new())).is_none());
        let _reset = Reset;
        let result = f();
        (result, UNLINKS.take().unwrap_or_default())
    }
}

#[cfg(test)]
mod tests {
    use super::unlink_probe::{trace_unlinks, Unlink};
    use super::*;
    use std::io::Write;

    #[test]
    fn missing_lifetime_is_rejected_before_install() -> io::Result<()> {
        let tmp = tempfile::tempdir()?;
        let parent = Root::open(&tmp.path().canonicalize()?, false)?;
        let private = parent.create_child("private")?;
        let work = parent.create_child("work")?;
        let result = install_with_identity(&private, &work, "new".as_ref(), |file| {
            checked_lifetime((0, 0), 7)?;
            identity(file)
        });
        assert!(matches!(result, Err(e) if e.kind() == io::ErrorKind::Unsupported));
        assert!(private.names()?.is_empty());
        assert!(work.names()?.is_empty());
        #[cfg(any(target_os = "linux", target_os = "android"))]
        assert!(
            matches!(checked_lifetime((0, 1), 0), Err(e) if e.kind() == io::ErrorKind::Unsupported)
        );
        #[cfg(target_vendor = "apple")]
        assert_eq!(checked_lifetime((0, 1), 0)?, ((0, 1), 0));
        assert_eq!(checked_lifetime((0, 1), 7)?, ((0, 1), 7));
        Ok(())
    }

    #[test]
    fn occupied_install_name_never_grants_a_creation() -> io::Result<()> {
        let tmp = tempfile::tempdir()?;
        let parent = Root::open(&tmp.path().canonicalize()?, false)?;
        let private = parent.create_child("private")?;
        let work = parent.create_child("work")?;
        let other = work.create_child("occupied")?;
        assert!(install(&private, &work, "occupied".as_ref()).is_err());
        assert_eq!(work.child("occupied", false)?.id()?, other.id()?);
        assert!(private.names()?.is_empty());
        Ok(())
    }

    #[test]
    fn unverified_slot_is_restored_or_retained_without_overwrite() -> io::Result<()> {
        for directory in [true, false] {
            for occupied in [true, false] {
                let tmp = tempfile::tempdir()?;
                let root = Root::open(&tmp.path().canonicalize()?, false)?;
                let expected = root.new_file("expected")?;
                let stage = root.create_child("holding")?;
                let staged = if directory {
                    let dir = stage.create_child("slot")?;
                    dir.new_file("data")?.write_all(b"preserved")?;
                    dir.0
                } else {
                    let mut file = stage.new_file("slot")?;
                    file.write_all(b"preserved")?;
                    file
                };
                if occupied {
                    root.new_file("entry")?.write_all(b"not ours")?;
                }
                let removal = Removal {
                    stage,
                    name: "holding".into(),
                    seq: 1,
                };
                let (result, calls) = trace_unlinks(|| {
                    removal.retire_slot(
                        &root,
                        "entry",
                        "slot",
                        directory,
                        identity(&expected)?,
                        "entry",
                    )
                });
                assert!(result.is_err());
                assert!(calls.is_empty(), "unverified slot: {calls:?}");
                let (parent, name) = if occupied {
                    assert_eq!(root.read("entry", 16)?, b"not ours");
                    (&removal.stage, "slot")
                } else {
                    assert!(removal.stage.names()?.is_empty());
                    (&root, "entry")
                };
                let actual = open(
                    &parent.0,
                    name.as_ref(),
                    Open::Existing,
                    directory,
                    false,
                    false,
                )?;
                assert_eq!(identity(&actual)?, identity(&staged)?);
                let data = if directory {
                    Root(actual).read("data", 16)?
                } else {
                    parent.read(name, 16)?
                };
                assert_eq!(data, b"preserved");
                let stage_id = removal.stage.id()?;
                // The same recorder must see a permitted slot unlink, not just an empty log.
                let owned = if directory {
                    removal.stage.create_child("owned")?.0
                } else {
                    removal.stage.new_file("owned")?
                };
                let owned_id = identity(&owned)?;
                let (retired, calls) = trace_unlinks(|| {
                    removal.retire_slot(&root, "owned", "owned", directory, owned_id, "owned")
                });
                retired?;
                assert_eq!(
                    calls,
                    [Unlink {
                        parent: Some(stage_id),
                        name: "owned".into(),
                        target: Some(owned_id),
                        flags: if directory {
                            AtFlags::REMOVEDIR
                        } else {
                            AtFlags::empty()
                        },
                    }]
                );
                let (finished, calls) = trace_unlinks(|| removal.finish(&root));
                assert_eq!(finished.is_err(), occupied);
                if occupied {
                    assert!(calls.is_empty(), "nonempty staging directory: {calls:?}");
                } else {
                    assert_eq!(
                        calls,
                        [Unlink {
                            parent: Some(root.id()?),
                            name: "holding".into(),
                            target: Some(stage_id),
                            flags: AtFlags::REMOVEDIR,
                        }]
                    );
                }
            }
        }
        Ok(())
    }
}
