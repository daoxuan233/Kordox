use super::{fit_prefix, Reply};
use crate::scope::Scope;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::json;
use std::io::{self, Read, Seek, SeekFrom};
use std::path::Path;

pub(super) fn read(
    scope: &Scope,
    path: &Path,
    start: u64,
    end: Option<u64>,
    limit: usize,
) -> io::Result<Reply> {
    let (label, mut file) = scope.open(path)?;
    let end = end.unwrap_or(u64::MAX).min(file.metadata()?.len());
    let length = end.saturating_sub(start).min(limit as u64);
    file.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::new();
    file.take(length).read_to_end(&mut bytes)?;
    let text = match std::str::from_utf8(&bytes) {
        Ok(s) => Some(s),
        Err(e) if e.error_len().is_none() && e.valid_up_to() > 0 && start + length < end => {
            Some(std::str::from_utf8(&bytes[..e.valid_up_to()]).map_err(io::Error::other)?)
        }
        Err(_) => None,
    };
    let mut reply = fit_prefix(text.map_or(bytes.len(), str::len), limit, |n| {
        let (content, encoding, used) = match text {
            Some(s) => {
                let n = s.floor_char_boundary(n);
                (s[..n].to_owned(), "utf-8", n)
            }
            None => (STANDARD.encode(&bytes[..n]), "base64", n),
        };
        let offset = start + used as u64;
        let next = (offset < end && !bytes.is_empty()).then_some(offset);
        let mut r = Reply::object(json!({"content":content,"encoding":encoding,"nextOffset":next}));
        r.result["_meta"] = json!({"encoding":encoding,"nextOffset":next});
        r.bytes = used;
        r
    })
    .filter(|r| r.bytes != 0 || bytes.is_empty())
    .ok_or_else(|| io::Error::other("page does not fit response budget"))?;
    reply.path = Some(label);
    Ok(reply)
}
