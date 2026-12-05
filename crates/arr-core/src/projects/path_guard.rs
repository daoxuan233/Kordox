use std::{
    fs, io,
    path::{Path, PathBuf},
};

use crate::error::{AppError, ErrorCode};

use super::registry::same_root;

/// Resolve an IPC path against a registered root, returning the disk path and normalized relative path.
pub fn resolve(root: &Path, rel_path: &str) -> Result<(PathBuf, String), AppError> {
    if rel_path.starts_with(['/', '\\']) {
        return Err(outside());
    }
    let mut relative = PathBuf::new();
    let mut components = Vec::new();
    for component in rel_path
        .split(['/', '\\'])
        .filter(|part| !matches!(*part, "" | "."))
    {
        if !safe_component(component) {
            return Err(outside());
        }
        relative.push(component);
        components.push(component);
    }
    if components.is_empty() {
        return Err(outside());
    }

    let root = canonical_root(root)?;
    let resolved = fs::canonicalize(root.join(relative)).map_err(file_error)?;
    // Keep both Windows paths in the same verbatim form for component-wise comparison.
    if !resolved.starts_with(&root) {
        return Err(outside());
    }
    Ok((resolved, components.join("/")))
}

pub(crate) fn canonical_root(registered: &Path) -> Result<PathBuf, AppError> {
    let invalid = || {
        AppError::new(
            ErrorCode::ProjectPathInvalid,
            "Project directory is unavailable",
        )
    };
    let root = fs::canonicalize(registered).map_err(|_| invalid())?;
    if !root.is_dir() {
        return Err(invalid());
    }
    if !dunce::simplified(&root)
        .to_str()
        .zip(registered.to_str())
        .is_some_and(|(root, registered)| same_root(root, registered))
    {
        return Err(outside());
    }
    Ok(root)
}

pub(super) fn safe_component(name: &str) -> bool {
    !name.is_empty()
        && !name.ends_with([' ', '.'])
        && !name
            .bytes()
            .any(|byte| byte < 32 || b"<>:\"/\\|?*".contains(&byte))
        && !reserved_device(name)
}

fn reserved_device(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or(name).trim_end_matches(' ');
    let upper = stem.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || upper
        .strip_prefix("COM")
        .or_else(|| upper.strip_prefix("LPT"))
        .is_some_and(|suffix| {
            matches!(
                suffix,
                "1" | "2"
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
}

fn outside() -> AppError {
    AppError::new(
        ErrorCode::PathOutsideProject,
        "Path is not contained in the project",
    )
}

pub(super) fn file_error(error: io::Error) -> AppError {
    if error.kind() == io::ErrorKind::NotFound {
        AppError::new(ErrorCode::NotFound, "Project file was not found")
    } else {
        AppError::new(
            ErrorCode::InvalidArgument,
            format!("Could not access project file: {error}"),
        )
    }
}
