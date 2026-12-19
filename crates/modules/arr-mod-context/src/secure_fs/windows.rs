use std::{
    ffi::{OsStr, OsString},
    fs::{File, OpenOptions},
    io,
    mem::{offset_of, size_of},
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        fs::{MetadataExt, OpenOptionsExt},
        io::{AsRawHandle, FromRawHandle},
    },
    path::Path,
    ptr::{null, null_mut},
};

use windows_sys::{
    Wdk::{
        Foundation::OBJECT_ATTRIBUTES,
        Storage::FileSystem::{
            FileRenameInformation, NtCreateFile, NtSetInformationFile, FILE_CREATE,
            FILE_DIRECTORY_FILE, FILE_NON_DIRECTORY_FILE, FILE_OPEN, FILE_OPEN_IF,
            FILE_OPEN_REPARSE_POINT, FILE_RENAME_INFORMATION, FILE_SYNCHRONOUS_IO_NONALERT,
        },
    },
    Win32::{
        Foundation::{
            RtlNtStatusToDosError, ERROR_NO_MORE_FILES, HANDLE, NTSTATUS, UNICODE_STRING,
        },
        Storage::FileSystem::*,
        System::IO::IO_STATUS_BLOCK,
    },
};

use super::{unsafe_entry, Open};
use super::{Dir, MaterializeReceipt, ObjectId};

pub(super) fn identity(file: &File) -> io::Result<ObjectId> {
    let mut info = FILE_ID_INFO::default();
    win_result(unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FileIdInfo,
            (&raw mut info).cast(),
            size_of_val(&info) as u32,
        )
    })?;
    let created = file.metadata()?.creation_time();
    object_id(info, created)
}

fn object_id(info: FILE_ID_INFO, created: u64) -> io::Result<ObjectId> {
    if created == 0 {
        return Err(io::ErrorKind::Unsupported.into());
    }
    Ok(ObjectId {
        volume: info.VolumeSerialNumber,
        file: info.FileId.Identifier,
        birth: (created, 0),
        // On NTFS the returned file reference already includes its sequence.
        generation: 0,
    })
}

#[cfg(test)]
#[test]
fn file_id_without_creation_time_is_not_identity() -> io::Result<()> {
    assert!(
        matches!(object_id(FILE_ID_INFO::default(), 0), Err(e) if e.kind() == io::ErrorKind::Unsupported)
    );
    assert_eq!(object_id(FILE_ID_INFO::default(), 1)?.birth, (1, 0));
    Ok(())
}

pub(super) fn sync(dir: &File) -> io::Result<()> {
    // Traversing drive roots must not require write access. Upgrade only the
    // specific directory whose namespace we changed, without resolving a name.
    let writable = open(dir, OsStr::new(""), Open::Existing, true, true, false)
        .map_err(|e| io::Error::other(format!("Open directory for flush: {e}")))?;
    writable
        .sync_all()
        .map_err(|e| io::Error::other(format!("Flush directory: {e}")))
}

pub(super) struct Removal;
pub(super) fn require_absent(parent: &File, name: &OsStr, directory: bool) -> io::Result<()> {
    match open(parent, name, Open::Existing, directory, false, false) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
        Ok(_) => Err(unsafe_entry()),
    }
}
impl Removal {
    pub(super) fn new(_: &Dir, _: &MaterializeReceipt) -> io::Result<Self> {
        Ok(Self)
    }
    pub(super) fn leaf(
        &mut self,
        parent: &Dir,
        name: &str,
        held: &File,
        directory: bool,
        id: ObjectId,
        _: &str,
    ) -> io::Result<()> {
        check(held, directory, !directory)?;
        if identity(held)? != id || (directory && !names(held)?.is_empty()) {
            return Err(unsafe_entry());
        }
        #[cfg(any(test, feature = "test-hooks"))]
        super::release_probe::before_removal(id)?;
        let named = open(
            &parent.0,
            name.as_ref(),
            Open::Existing,
            directory,
            false,
            false,
        )?;
        if identity(&named)? != id {
            return Err(unsafe_entry());
        }
        dispose(held)
    }
    pub(super) fn finish(self, _: &Dir) -> io::Result<()> {
        Ok(())
    }
}

const SHARE: u32 = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
const DIRECTORY_ACCESS: u32 = FILE_TRAVERSE | FILE_READ_ATTRIBUTES | FILE_LIST_DIRECTORY;
const OBJ_CASE_INSENSITIVE: u32 = 0x40;
const OBJ_DONT_REPARSE: u32 = 0x1000;

pub(super) fn root(path: &Path) -> io::Result<File> {
    let file = OpenOptions::new()
        .access_mode(DIRECTORY_ACCESS | SYNCHRONIZE)
        .share_mode(SHARE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    check(&file, true, false)?;
    Ok(file)
}

pub(super) fn open(
    parent: &File,
    name: &OsStr,
    mode: Open,
    directory: bool,
    write: bool,
    delete: bool,
) -> io::Result<File> {
    check(parent, true, false)?;
    let mut utf16: Vec<_> = name.encode_wide().collect();
    let length = u16::try_from(utf16.len() * 2).map_err(|_| unsafe_entry())?;
    let mut name = UNICODE_STRING {
        Length: length,
        MaximumLength: length,
        Buffer: utf16.as_mut_ptr(),
    };
    let attributes = OBJECT_ATTRIBUTES {
        Length: size_of::<OBJECT_ATTRIBUTES>() as u32,
        RootDirectory: parent.as_raw_handle(),
        ObjectName: &mut name,
        Attributes: OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE,
        SecurityDescriptor: null_mut(),
        SecurityQualityOfService: null_mut(),
    };
    let access = SYNCHRONIZE
        | if directory {
            DIRECTORY_ACCESS
        } else {
            FILE_READ_DATA | FILE_READ_ATTRIBUTES
        }
        | if write {
            FILE_WRITE_DATA | FILE_WRITE_ATTRIBUTES
        } else {
            0
        }
        | if delete { DELETE } else { 0 };
    let options = FILE_OPEN_REPARSE_POINT
        | FILE_SYNCHRONOUS_IO_NONALERT
        | if directory {
            FILE_DIRECTORY_FILE
        } else {
            FILE_NON_DIRECTORY_FILE
        };
    let mut handle = null_mut();
    let mut iosb = IO_STATUS_BLOCK::default();
    // A single component is resolved relative to the held directory. No open
    // disposition overwrites an existing object before checking its attributes.
    let status = unsafe {
        NtCreateFile(
            &mut handle,
            access,
            &attributes,
            &mut iosb,
            null(),
            FILE_ATTRIBUTE_NORMAL,
            SHARE,
            match mode {
                Open::Existing => FILE_OPEN,
                Open::Create => FILE_CREATE,
                Open::Ensure => FILE_OPEN_IF,
            },
            options,
            null(),
            0,
        )
    };
    nt_result(status)?;
    // On success this is an owned, synchronous file handle.
    let file = unsafe { File::from_raw_handle(handle) };
    check(&file, directory, write)?;
    Ok(file)
}

fn check(file: &File, directory: bool, write: bool) -> io::Result<()> {
    let meta = file.metadata()?;
    if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || meta.is_dir() != directory
        || (!directory && !meta.is_file())
    {
        return Err(unsafe_entry());
    }
    if write && !directory {
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // The output buffer is a correctly sized Win32 structure.
        win_result(unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) })?;
        if info.nNumberOfLinks != 1 {
            return Err(unsafe_entry());
        }
    }
    Ok(())
}

pub(super) fn names(parent: &File) -> io::Result<Vec<OsString>> {
    check(parent, true, false)?;
    let mut names = Vec::new();
    let mut info_class = FileIdBothDirectoryRestartInfo;
    let mut buf = [0u64; 1024];
    loop {
        // Win32 requires this buffer to be 8-byte aligned.
        let ok = unsafe {
            GetFileInformationByHandleEx(
                parent.as_raw_handle(),
                info_class,
                buf.as_mut_ptr().cast(),
                size_of_val(&buf) as u32,
            )
        };
        if ok == 0 {
            let err = io::Error::last_os_error();
            return if err.raw_os_error() == Some(ERROR_NO_MORE_FILES as i32) {
                Ok(names)
            } else {
                Err(err)
            };
        }
        // Interpret initialized storage as bytes, then bounds-check each record.
        let mut record =
            unsafe { std::slice::from_raw_parts(buf.as_ptr().cast::<u8>(), size_of_val(&buf)) };
        loop {
            let number = |offset| -> io::Result<usize> {
                let value = record.get(offset..offset + 4).ok_or_else(unsafe_entry)?;
                Ok(u32::from_ne_bytes(value.try_into().map_err(|_| unsafe_entry())?) as usize)
            };
            let next = number(0)?;
            let length = number(offset_of!(FILE_ID_BOTH_DIR_INFO, FileNameLength))?;
            let start = offset_of!(FILE_ID_BOTH_DIR_INFO, FileName);
            if !length.is_multiple_of(2) || (next != 0 && next < start + length) {
                return Err(unsafe_entry());
            }
            let wide: Vec<_> = record
                .get(start..start + length)
                .ok_or_else(unsafe_entry)?
                .chunks_exact(2)
                .map(|ch| u16::from_ne_bytes([ch[0], ch[1]]))
                .collect();
            let name = OsString::from_wide(&wide);
            if name != "." && name != ".." {
                names.push(name);
            }
            if next == 0 {
                break;
            }
            record = record.get(next..).ok_or_else(unsafe_entry)?;
        }
        info_class = FileIdBothDirectoryInfo;
    }
}

pub(super) fn remove(parent: &File, name: &OsStr, directory: bool) -> io::Result<()> {
    let file = open(parent, name, Open::Existing, directory, false, true)?;
    dispose(&file)
}

fn dispose(file: &File) -> io::Result<()> {
    let info = FILE_DISPOSITION_INFO { DeleteFile: true };
    // Mark the verified object for deletion on close, not a path.
    win_result(unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileDispositionInfo,
            (&raw const info).cast(),
            size_of_val(&info) as u32,
        )
    })
}

pub(super) fn rename(parent: &File, from: &OsStr, to: &OsStr, directory: bool) -> io::Result<()> {
    let file = open(parent, from, Open::Existing, directory, false, true)?;
    #[repr(C)]
    struct Rename {
        flags: u32,
        root: HANDLE,
        len: u32,
        name: [u16; 256],
    }
    const START: usize = offset_of!(Rename, name);
    const _: () = assert!(START == offset_of!(FILE_RENAME_INFORMATION, FileName));
    let mut info = Rename {
        flags: u32::from(!directory),
        root: parent.as_raw_handle(),
        len: 0,
        name: [0; 256],
    };
    for (i, ch) in to.encode_wide().enumerate() {
        *info.name.get_mut(i).ok_or_else(unsafe_entry)? = ch;
        info.len += 2;
    }
    let mut iosb = IO_STATUS_BLOCK::default();
    // Both endpoints are bound to handles. The destination is one component.
    nt_result(unsafe {
        NtSetInformationFile(
            file.as_raw_handle(),
            &mut iosb,
            (&raw const info).cast(),
            START as u32 + info.len,
            FileRenameInformation,
        )
    })
}

fn nt_result(status: NTSTATUS) -> io::Result<()> {
    if status >= 0 {
        Ok(())
    } else {
        // NTSTATUS is a value, not a pointer.
        Err(io::Error::from_raw_os_error(
            unsafe { RtlNtStatusToDosError(status) } as i32,
        ))
    }
}

fn win_result(ok: i32) -> io::Result<()> {
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}
