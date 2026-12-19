use std::{fs, io, path::Path};

pub(super) fn hydrate(project: &Path, checkout: &Path, ignored: &[u8]) -> io::Result<bool> {
    let mut created = Vec::new();
    let result: io::Result<()> = (|| {
        for name in ["node_modules", "target"] {
            if !ignored
                .split(|b| *b == 0)
                .any(|part| part.strip_suffix(b"/") == Some(name.as_bytes()))
            {
                continue;
            }
            let source = project.join(name);
            if !plain_dir(&fs::symlink_metadata(&source)?) {
                return Err(io::ErrorKind::Unsupported.into());
            }
            let destination = checkout.join(name);
            fs::create_dir(&destination)?;
            created.push(destination.clone());
            clone_dir(&source, &destination)?;
        }
        Ok(())
    })();
    if result.is_err() {
        for path in created {
            fs::remove_dir_all(path)?;
        }
        return Ok(false);
    }
    Ok(true)
}

pub(super) fn plain_dir(meta: &fs::Metadata) -> bool {
    plain(meta) && meta.is_dir()
}

pub(super) fn plain_file(meta: &fs::Metadata) -> bool {
    plain(meta) && meta.is_file()
}

fn plain(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    !meta.is_symlink()
}

fn clone_dir(source: &Path, destination: &Path) -> io::Result<()> {
    let mut pending = vec![(source.to_owned(), destination.to_owned())];
    while let Some((source, destination)) = pending.pop() {
        for entry in fs::read_dir(source)? {
            let entry = entry?;
            let src = entry.path();
            let dst = destination.join(entry.file_name());
            let meta = fs::symlink_metadata(&src)?;
            if plain_dir(&meta) {
                fs::create_dir(&dst)?;
                pending.push((src, dst));
            } else if plain(&meta) && meta.is_file() {
                clone_file(&src, &dst)?;
                #[cfg(unix)]
                fs::set_permissions(dst, meta.permissions())?;
            } else {
                return Err(io::ErrorKind::Unsupported.into());
            }
        }
    }
    Ok(())
}

#[cfg(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
fn clone_file(src: &Path, dst: &Path) -> io::Result<()> {
    use std::{
        ffi::{c_int, c_ulong},
        os::fd::AsRawFd,
    };
    unsafe extern "C" {
        fn ioctl(fd: c_int, request: c_ulong, ...) -> c_int;
    }
    const FICLONE: c_ulong = 0x4004_9409;
    let from = fs::File::open(src)?;
    let to = fs::File::create_new(dst)?;
    // Both descriptors stay open across the synchronous ioctl.
    if unsafe { ioctl(to.as_raw_fd(), FICLONE, from.as_raw_fd()) } == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(target_os = "macos")]
fn clone_file(src: &Path, dst: &Path) -> io::Result<()> {
    use std::{
        ffi::{c_char, c_int, CString},
        os::unix::ffi::OsStrExt,
    };
    unsafe extern "C" {
        fn clonefile(src: *const c_char, dst: *const c_char, flags: u32) -> c_int;
    }
    let src = CString::new(src.as_os_str().as_bytes())?;
    let dst = CString::new(dst.as_os_str().as_bytes())?;
    // Both NUL-terminated paths remain valid across clonefile.
    if unsafe { clonefile(src.as_ptr(), dst.as_ptr(), 0) } == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(windows)]
fn clone_file(src: &Path, dst: &Path) -> io::Result<()> {
    use std::{
        ffi::c_void,
        os::windows::{
            ffi::OsStrExt,
            io::{AsRawHandle, RawHandle},
        },
        ptr::null_mut,
    };
    #[repr(C)]
    struct Extents {
        source: RawHandle,
        source_offset: i64,
        target_offset: i64,
        length: i64,
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetVolumePathNameW(path: *const u16, volume: *mut u16, capacity: u32) -> i32;
        fn GetDiskFreeSpaceW(
            volume: *const u16,
            sectors: *mut u32,
            bytes: *mut u32,
            free: *mut u32,
            total: *mut u32,
        ) -> i32;
        fn DeviceIoControl(
            device: RawHandle,
            code: u32,
            input: *mut Extents,
            input_size: u32,
            output: *mut c_void,
            output_size: u32,
            written: *mut u32,
            overlapped: *mut c_void,
        ) -> i32;
    }
    const FSCTL_DUPLICATE_EXTENTS_TO_FILE: u32 = 0x0009_8344;
    let source = fs::File::open(src)?;
    let target = fs::File::create_new(dst)?;
    let len = source.metadata()?.len();
    if len == 0 {
        return Ok(());
    }
    let path: Vec<_> = fs::canonicalize(src)?
        .as_os_str()
        .encode_wide()
        .chain([0])
        .collect();
    let mut volume = vec![0; 32_768];
    let (mut sectors, mut bytes, mut free, mut total) = (0, 0, 0, 0);
    // Both calls use live NUL-terminated buffers and writable out parameters.
    if unsafe { GetVolumePathNameW(path.as_ptr(), volume.as_mut_ptr(), volume.len() as u32) } == 0
        || unsafe {
            GetDiskFreeSpaceW(
                volume.as_ptr(),
                &mut sectors,
                &mut bytes,
                &mut free,
                &mut total,
            )
        } == 0
    {
        return Err(io::Error::last_os_error());
    }
    clone_aligned(
        &source,
        &target,
        len,
        u64::from(sectors) * u64::from(bytes),
        |offset, length| {
            let offset = i64::try_from(offset).map_err(|_| io::ErrorKind::Unsupported)?;
            let mut extents = Extents {
                source: source.as_raw_handle(),
                source_offset: offset,
                target_offset: offset,
                length: i64::try_from(length).map_err(|_| io::ErrorKind::Unsupported)?,
            };
            let mut written = 0;
            // Synchronous block cloning borrows two live handles and a C-layout input.
            let result = unsafe {
                DeviceIoControl(
                    target.as_raw_handle(),
                    FSCTL_DUPLICATE_EXTENTS_TO_FILE,
                    &mut extents,
                    size_of::<Extents>() as u32,
                    null_mut(),
                    0,
                    &mut written,
                    null_mut(),
                )
            };
            if result == 0 {
                Err(io::Error::last_os_error())
            } else {
                Ok(())
            }
        },
    )
}

#[cfg(any(windows, test))]
fn clone_aligned(
    mut source: &fs::File,
    mut target: &fs::File,
    len: u64,
    cluster: u64,
    mut clone_extent: impl FnMut(u64, u64) -> io::Result<()>,
) -> io::Result<()> {
    use io::{Read, Seek, SeekFrom};
    const MAX_EXTENT: u64 = (1 << 32) - 1;
    if cluster == 0 || cluster > MAX_EXTENT {
        return Err(io::ErrorKind::Unsupported.into());
    }
    let aligned = len / cluster * cluster;
    let limit = MAX_EXTENT / cluster * cluster;
    target.set_len(len)?;
    let mut offset = 0;
    while offset < aligned {
        let length = (aligned - offset).min(limit);
        clone_extent(offset, length)?;
        offset += length;
    }
    let tail = len - aligned;
    if tail != 0 {
        source.seek(SeekFrom::Start(aligned))?;
        target.seek(SeekFrom::Start(aligned))?;
        if io::copy(&mut source.take(tail), &mut target)? != tail {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refs_clone_handles_unaligned_small_and_empty_files() -> io::Result<()> {
        use std::io::{Seek, SeekFrom, Write};

        let dir = tempfile::tempdir()?;
        for size in [0, 7, 4096, 4099, 8195] {
            let bytes: Vec<_> = (0..size).map(|i| (i % 251) as u8).collect();
            let src = dir.path().join(format!("source-{size}"));
            let dst = dir.path().join(format!("target-{size}"));
            fs::write(&src, &bytes)?;
            let source = fs::File::open(&src)?;
            let mut target = fs::File::create_new(&dst)?;
            let mut extents = Vec::new();
            clone_aligned(
                &source,
                &target.try_clone()?,
                size as u64,
                4096,
                |offset, count| {
                    assert_eq!(offset % 4096, 0);
                    assert_eq!(count % 4096, 0);
                    assert!(offset + count <= size as u64);
                    extents.push((offset, count));
                    target.seek(SeekFrom::Start(offset))?;
                    target.write_all(&bytes[offset as usize..(offset + count) as usize])
                },
            )?;
            let expected: Vec<_> = (size >= 4096)
                .then_some((0, (size / 4096 * 4096) as u64))
                .into_iter()
                .collect();
            assert_eq!(extents, expected);
            assert_eq!(fs::metadata(&dst)?.len(), size as u64);
            assert_eq!(fs::read(dst)?, bytes);
            assert_eq!(fs::read(src)?, bytes);
        }
        Ok(())
    }
}

#[cfg(not(any(
    windows,
    target_os = "macos",
    all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    )
)))]
fn clone_file(_: &Path, _: &Path) -> io::Result<()> {
    Err(io::ErrorKind::Unsupported.into())
}
