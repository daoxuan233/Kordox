use std::{io, path::PathBuf};

pub fn directory() -> io::Result<PathBuf> {
    let exe = std::env::current_exe()?;
    let profile = exe.ancestors().nth(2).ok_or(io::ErrorKind::NotFound)?;
    Ok(profile.join("test-nested"))
}
