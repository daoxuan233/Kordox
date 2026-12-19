//! Immutable inputs for an AfterHarvest scanner. The kernel obtains these from Git.

pub const GATES_HOOK: &str = "gates.harvest";

pub struct ScanInput {
    pub write_scope: Vec<String>,
    pub changes: Vec<Change>,
    pub patch: Vec<u8>,
}

pub struct Change {
    pub path: String,
    pub symlink: bool,
    pub package_json: Option<PackageJsonChange>,
}

pub struct PackageJsonChange {
    pub before: Option<Vec<u8>>,
    pub after: Option<Vec<u8>>,
}

pub fn scope_key(path: &str) -> String {
    if cfg!(any(windows, target_os = "macos")) {
        path.to_lowercase()
    } else {
        path.to_owned()
    }
}
