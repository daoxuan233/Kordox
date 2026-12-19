use crate::scope::{local_path, root, Scope};
use arr_mod_context::secure_fs::Dir;
use serde_json::json;
use std::fs::File;
use std::io::{self, Seek, SeekFrom, Write};
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub struct Audit(File);

impl Audit {
    pub(crate) fn open(path: &Path, scope: &Scope) -> io::Result<Self> {
        let path = local_path(path)?;
        if !path.is_absolute() {
            return Err(io::Error::other("absolute audit path required"));
        }
        let path = if Dir::open(&path, false).is_ok() {
            path.join("context-mcp.jsonl")
        } else {
            path
        };
        let (parent, dir) = root(path.parent().ok_or_else(|| io::Error::other("no parent"))?)?;
        if scope.contains(&parent) {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "audit inside readable root",
            ));
        }
        let name = path
            .file_name()
            .ok_or_else(|| io::Error::other("no filename"))?;
        let file = match dir.open_file(name, true) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => match dir.new_file(name) {
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => dir.open_file(name, true),
                r => r,
            },
            r => r,
        }?;
        Ok(Self(file))
    }

    pub(crate) fn record(
        &mut self,
        tool: &str,
        path: Option<&str>,
        bytes: usize,
        duration: Duration,
        status: i64,
    ) -> io::Result<()> {
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        let mut line = serde_json::to_vec(&json!({"ts":ts, "tool":tool, "rel_path":path,
            "bytes":bytes, "duration_ms":duration.as_millis(), "status_code":status,
            "status": if status == 0 { "ok" } else { "error" }}))?;
        line.push(b'\n');
        self.0.lock()?;
        let result = self
            .0
            .seek(SeekFrom::End(0))
            .and_then(|_| self.0.write_all(&line));
        result.and(self.0.unlock())
    }
}
